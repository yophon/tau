import { AbortHandle } from "./abort.ts";
import type { AgentEvent } from "./agent.ts";
import { TauError, toError } from "./errors.ts";
import type { ExtensionContext, ExtensionRegistry, ExtensionToolContext, ToolCallEvent } from "./extensions.ts";
import type { ToolCall, ToolResultMessage } from "./messages.ts";
import type { Platform, TauAbortSignal } from "./platform.ts";
import {
	errorResult,
	hasToolSchema,
	type Tool,
	type ToolResult,
	type ToolUpdateStream,
	validateToolArgs,
} from "./tools.ts";

/**
 * Tool batch execution, split out of the agent loop (P23b). Structure mirrors
 * pi agent-loop.ts executeToolCalls: a serial preflight per call (tool_call
 * hook, argument validation, before_tool_execution hook, tool_execution_start), then
 * sequential or concurrent execution, then tool_result hooks; the agent commits
 * each result through `host.commit` in source order.
 *
 * P84 adds host scheduling (ToolScheduling) on top of that structure without moving
 * any hook: a concurrency cap and resource keys gate when a prepared call of a parallel
 * batch starts executing (pi starts them all at once), a cooperative timeout aborts a
 * call's own signal through Platform.sleep, and a cap bounds the unread tool_update
 * backlog. Nothing here can stop arbitrary JavaScript: a timed-out or aborted call
 * keeps its slot and key until its execute settles.
 */

/**
 * Host limits on tool execution (P84, AgentOptions.toolScheduling). Every field is
 * optional; leaving one out keeps the pre-P84 behavior for it.
 */
export interface ToolScheduling {
	/**
	 * Most top-level calls of one parallel batch executing at once (a positive integer).
	 * Calls past the cap wait in source order. Nested calls (ctx.executeTool) are not
	 * scheduled: they run under the slot their parent holds and never wait for one.
	 */
	maxConcurrency?: number;
	/**
	 * Mutual-exclusion key of a call of a parallel batch, from the tool name and the final
	 * arguments (after tool_call rewrites and validation). Calls sharing a key run one at a
	 * time in source order; calls with different keys, or none (`undefined`), run in parallel.
	 * Throwing or returning a non-string fails that call before tool_execution_start.
	 */
	resourceKey?: (toolName: string, args: Readonly<Record<string, unknown>>) => string | undefined;
	/**
	 * Cooperative timeout of each tool execution, nested calls included, in milliseconds
	 * (positive, finite). When it elapses the call's own signal aborts with a
	 * TauError("timeout") — the run's signal is untouched — and, once the tool exits, its
	 * result becomes an error. Needs Platform.sleep.
	 */
	timeoutMs?: number;
	/**
	 * Most tool_update events one batch keeps while its consumer has not read them (a
	 * positive integer); the oldest unread are dropped first. Tool results and
	 * tool_execution_update hooks are never dropped.
	 */
	maxPendingUpdates?: number;
}

function invalidScheduling(message: string): TauError {
	return new TauError("invalid_options", `toolScheduling: ${message}`);
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** Check a host's ToolScheduling (JS callers get past the types) and snapshot it. */
function validateScheduling(scheduling: unknown, platform: Platform | undefined): ToolScheduling | undefined {
	if (scheduling === undefined) return undefined;
	if (scheduling === null || typeof scheduling !== "object") throw invalidScheduling("expected an object");
	const { maxConcurrency, resourceKey, timeoutMs, maxPendingUpdates } = scheduling as Record<string, unknown>;
	if (maxConcurrency !== undefined && !isPositiveInteger(maxConcurrency)) {
		throw invalidScheduling(`maxConcurrency must be a positive integer, got ${String(maxConcurrency)}`);
	}
	if (resourceKey !== undefined && typeof resourceKey !== "function") {
		throw invalidScheduling("resourceKey must be a function");
	}
	if (timeoutMs !== undefined) {
		if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			throw invalidScheduling(`timeoutMs must be a positive finite number, got ${String(timeoutMs)}`);
		}
		if (typeof platform?.sleep !== "function") {
			throw invalidScheduling("timeoutMs needs Platform.sleep, which this platform does not provide");
		}
	}
	if (maxPendingUpdates !== undefined && !isPositiveInteger(maxPendingUpdates)) {
		throw invalidScheduling(`maxPendingUpdates must be a positive integer, got ${String(maxPendingUpdates)}`);
	}
	return {
		...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
		...(resourceKey !== undefined ? { resourceKey: resourceKey as ToolScheduling["resourceKey"] } : {}),
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
		...(maxPendingUpdates !== undefined ? { maxPendingUpdates } : {}),
	};
}

/** Queue an update, dropping the oldest unread ones beyond `max` (P84 maxPendingUpdates). */
function pushBounded<T>(queue: T[], item: T, max: number | undefined): void {
	if (max !== undefined) while (queue.length >= max) queue.shift();
	queue.push(item);
}

interface SlotWaiter {
	key: string | undefined;
	/** Start executing; call `release` once the execution settled. */
	start(release: () => void): void;
	/** The run aborted while this call waited: settle it without a slot. */
	cancel(): void;
}

/**
 * Execution slots of one parallel batch (P84): at most `max` running, one holder per
 * resource key. A freed slot goes to the earliest waiter that can run, so a call blocked
 * on its key does not hold back calls with other keys, while calls sharing a key keep
 * their source order. Aborting the run settles every waiter at once.
 */
class ToolSlots {
	private readonly max: number;
	private readonly signal: TauAbortSignal | undefined;
	private running = 0;
	private readonly held = new Set<string>();
	private readonly waiting: SlotWaiter[] = [];
	private readonly onAbort = (): void => {
		for (const waiter of this.waiting.splice(0)) waiter.cancel();
	};

	constructor(max: number, signal: TauAbortSignal | undefined) {
		this.max = max;
		this.signal = signal;
		signal?.addEventListener("abort", this.onAbort, { once: true });
	}

	enqueue(waiter: SlotWaiter): void {
		if (this.signal?.aborted) {
			waiter.cancel();
			return;
		}
		this.waiting.push(waiter);
		this.pump();
	}

	/** Drop the run-signal listener once nothing runs or waits any more. */
	dispose(): void {
		this.signal?.removeEventListener("abort", this.onAbort);
	}

	private pump(): void {
		let index = 0;
		while (index < this.waiting.length && this.running < this.max) {
			const waiter = this.waiting[index];
			if (waiter.key !== undefined && this.held.has(waiter.key)) {
				index++;
				continue;
			}
			this.waiting.splice(index, 1);
			this.running++;
			if (waiter.key !== undefined) this.held.add(waiter.key);
			let released = false;
			waiter.start(() => {
				if (released) return;
				released = true;
				this.running--;
				if (waiter.key !== undefined) this.held.delete(waiter.key);
				this.pump();
			});
		}
	}
}

/**
 * Cooperative timeout of one execution (P84): the call runs on its own signal, which
 * follows the run's signal and also aborts when Platform.sleep elapses. `finish()`
 * cancels the timer and removes the run-signal listener.
 */
class CallTimeout {
	readonly signal: TauAbortSignal;
	private readonly call = new AbortHandle();
	private readonly timer = new AbortHandle();
	private readonly upstream: TauAbortSignal | undefined;
	private timedOut = false;
	private finished = false;
	private readonly onUpstreamAbort = (): void => {
		this.call.abort(this.upstream?.reason);
	};

	constructor(ms: number, message: string, upstream: TauAbortSignal | undefined, platform: Platform) {
		this.signal = this.call.signal;
		this.upstream = upstream;
		if (upstream?.aborted) {
			this.call.abort(upstream.reason);
			return;
		}
		upstream?.addEventListener("abort", this.onUpstreamAbort, { once: true });
		let elapsed: Promise<void>;
		try {
			elapsed = platform.sleep?.(ms, this.timer.signal) ?? Promise.reject(new Error("Platform.sleep is missing"));
		} catch (cause) {
			elapsed = Promise.reject(cause);
		}
		elapsed.then(
			() => {
				if (this.finished || this.call.isAborted) return;
				this.timedOut = true;
				this.call.abort(new TauError("timeout", message));
			},
			() => {
				// Cancelled by finish(), or a platform whose sleep failed: no timeout.
			},
		);
	}

	/** The execution settled: release the timer and listener; true when it had timed out. */
	finish(): boolean {
		this.finished = true;
		this.timer.abort();
		this.upstream?.removeEventListener("abort", this.onUpstreamAbort);
		return this.timedOut;
	}
}

/**
 * FIFO lock held for a tool call's whole preflight — tool_call hooks, validation,
 * before_tool_execution hooks, tool_execution_start — never across execution. The hooks of
 * nested calls from a script's Promise.all never run at once (one that asks the user never
 * opens two prompts), nor do those of agents a host gives the same lock
 * (AgentOptions.preflightLock; D22-2, P75: the hooks run one call at a time).
 */
export class PreflightLock {
	private tail: Promise<void> = Promise.resolve();

	async run<T>(work: () => Promise<T>): Promise<T> {
		const previous = this.tail;
		let release: () => void = () => {};
		this.tail = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			return await work();
		} finally {
			release();
		}
	}
}

/** What the runner needs from its agent. */
export interface ToolBatchHost {
	readonly extensions: ExtensionRegistry | undefined;
	readonly preflightLock: PreflightLock;
	/** Host limits on execution (P84); validated when the runner is built. */
	readonly scheduling?: ToolScheduling;
	/** Platform.sleep backs scheduling.timeoutMs. */
	readonly platform: Platform;
	/** The context a tool's execute receives: `ctx` plus executeTool/tools bound to this call. */
	toolContext(ctx: ExtensionContext, toolCallId: string, signal: TauAbortSignal | undefined): ExtensionToolContext;
	/** Log one tool result and return its AgentEvent. */
	commit(toolCall: ToolCall, outcome: ToolOutcome, ctx: ExtensionContext, batch: ToolBatch): Promise<AgentEvent>;
}

interface ToolUpdate {
	partialOutput: string;
	stream?: ToolUpdateStream;
}

/** Outcome of the serial preflight stage (P18, mirrors pi's prepareToolCall shapes). */
type PreparedToolCall = {
	kind: "prepared";
	toolCall: ToolCall;
	tool: Tool;
	args: Record<string, unknown>;
	parentToolCallId?: string;
	/** P84: the call's scheduling.resourceKey, computed for parallel batches only. */
	resourceKey?: string;
};
type ToolCallPreparation = PreparedToolCall | { kind: "immediate"; toolCall: ToolCall; result: ToolResult };
/** A tool result plus how long tool.execute took (absent when it never ran). */
export type ToolOutcome = ToolResult & { durationMs?: number };

/** What a tool batch committed: result messages, their entry ids, and each result's terminate hint. */
export interface ToolBatch {
	messages: ToolResultMessage[];
	entryIds: string[];
	terminate: boolean[];
}

export class ToolBatchRunner {
	private readonly host: ToolBatchHost;
	private readonly scheduling: ToolScheduling | undefined;

	constructor(host: ToolBatchHost) {
		this.host = host;
		this.scheduling = validateScheduling(host.scheduling, host.platform);
	}

	/** Sequential batch: the pre-P18 behavior — full hook chain, execute, result, one tool at a time. */
	async *runSequential(
		toolCalls: ToolCall[],
		tools: ReadonlyMap<string, Tool>,
		ctx: ExtensionContext,
		signal: TauAbortSignal | undefined,
		batch: ToolBatch,
	): AsyncGenerator<AgentEvent> {
		for (const toolCall of toolCalls) {
			yield { type: "tool_start", toolCall };
			const updates: ToolUpdate[] = [];
			let wakeUpdate: (() => void) | undefined;
			let executionDone = false;
			const execution = this.executeToolCall(toolCall, tools, ctx, signal, (update) => {
				pushBounded(updates, update, this.scheduling?.maxPendingUpdates);
				wakeUpdate?.();
				wakeUpdate = undefined;
			});
			execution.then(
				() => {
					executionDone = true;
					wakeUpdate?.();
					wakeUpdate = undefined;
				},
				() => {
					executionDone = true;
					wakeUpdate?.();
					wakeUpdate = undefined;
				},
			);
			while (!executionDone || updates.length > 0) {
				const update = updates.shift();
				if (update) {
					yield { type: "tool_update", toolCall, partialOutput: update.partialOutput, stream: update.stream };
					continue;
				}
				await new Promise<void>((resolve) => {
					wakeUpdate = resolve;
				});
			}
			const { result } = await execution;
			yield await this.host.commit(toolCall, result, ctx, batch);
		}
	}

	/**
	 * Parallel batch (P18, structure mirrors pi executeToolCallsParallel):
	 * phase 1 — preflight serially in source order (tool_call hook, validation,
	 * before_tool_execution, tool_execution_start; immediate outcomes settle here);
	 * phase 2 — execute prepared tools concurrently, tool_execution_end and
	 * tool_update stream in completion/arrival order; phase 3 — tool results
	 * commit to messages/session in assistant source order (stable wire order).
	 * Deviation from pi: no break on abort mid-preflight — every tool call gets
	 * a result (existing tau sequential semantics; tools observe the signal and
	 * settle fast), keeping the wire's call/result pairing always complete.
	 * P84: with maxConcurrency or resourceKey, prepared calls start through ToolSlots;
	 * calls still waiting when the run aborts settle as aborted without executing.
	 */
	async *runParallel(
		toolCalls: ToolCall[],
		tools: ReadonlyMap<string, Tool>,
		ctx: ExtensionContext,
		signal: TauAbortSignal | undefined,
		batch: ToolBatch,
	): AsyncGenerator<AgentEvent> {
		const preps: ToolCallPreparation[] = [];
		for (const toolCall of toolCalls) {
			yield { type: "tool_start", toolCall };
			preps.push(await this.preflightToolCall(toolCall, tools, ctx, signal, undefined, true));
		}

		const pending: { toolCall: ToolCall; update: ToolUpdate }[] = [];
		const maxPendingUpdates = this.scheduling?.maxPendingUpdates;
		let wake: (() => void) | undefined;
		const wakeUp = (): void => {
			wake?.();
			wake = undefined;
		};
		const outcomes: ToolOutcome[] = new Array(preps.length);
		let running = 0;
		const scheduled = this.scheduling?.maxConcurrency !== undefined || this.scheduling?.resourceKey !== undefined;
		const slots = scheduled
			? new ToolSlots(this.scheduling?.maxConcurrency ?? Number.POSITIVE_INFINITY, signal)
			: undefined;
		preps.forEach((prep, index) => {
			if (prep.kind === "immediate") {
				outcomes[index] = prep.result;
				return;
			}
			running++;
			const execute = (release?: () => void): void => {
				const finish = (outcome: ToolOutcome): void => {
					outcomes[index] = outcome;
					// Released only after execute settled: a timed-out call keeps its slot and key until it exits.
					release?.();
					running--;
					// Not tied to the generator: an early-exited consumer still gets the listener released.
					if (running === 0) slots?.dispose();
					wakeUp();
				};
				this.executePreparedToolCall(prep, ctx, signal, (update) => {
					pushBounded(pending, { toolCall: prep.toolCall, update }, maxPendingUpdates);
					wakeUp();
				}).then(finish, (cause) => finish(errorResult(toError(cause).message)));
			};
			if (slots) slots.enqueue({ key: prep.resourceKey, start: execute, cancel: () => execute() });
			else execute();
		});
		if (running === 0) slots?.dispose();
		while (running > 0 || pending.length > 0) {
			const item = pending.shift();
			if (item) {
				yield {
					type: "tool_update",
					toolCall: item.toolCall,
					partialOutput: item.update.partialOutput,
					stream: item.update.stream,
				};
				continue;
			}
			await new Promise<void>((resolve) => {
				wake = resolve;
			});
		}

		for (let index = 0; index < preps.length; index++) {
			yield await this.host.commit(preps[index].toolCall, outcomes[index], ctx, batch);
		}
	}

	private async executeToolCall(
		toolCall: ToolCall,
		tools: ReadonlyMap<string, Tool>,
		ctx: ExtensionContext,
		signal?: TauAbortSignal,
		onUpdate?: (update: ToolUpdate) => void,
	): Promise<{ result: ToolOutcome }> {
		const prep = await this.preflightToolCall(toolCall, tools, ctx, signal);
		if (prep.kind === "immediate") return { result: prep.result };
		return { result: await this.executePreparedToolCall(prep, ctx, signal, onUpdate) };
	}

	/**
	 * A call another tool made (ctx.executeTool): the same preflight and execution as
	 * a model-issued call, with `parentToolCallId` on its events.
	 */
	async runNested(
		toolCall: ToolCall,
		tools: ReadonlyMap<string, Tool>,
		ctx: ExtensionContext,
		parentToolCallId: string,
		signal: TauAbortSignal | undefined,
		onUpdate: ((partialOutput: string, stream?: ToolUpdateStream) => void) | undefined,
	): Promise<ToolOutcome> {
		const prep = await this.preflightToolCall(toolCall, tools, ctx, signal, parentToolCallId);
		if (prep.kind === "immediate") return prep.result;
		return this.executePreparedToolCall(
			prep,
			ctx,
			signal,
			onUpdate ? (update) => onUpdate(update.partialOutput, update.stream) : undefined,
		);
	}

	/**
	 * Serial preflight of one tool call: tool_call hook (block/rewrite),
	 * argument validation, before_tool_execution hook (block), and — for calls
	 * that will execute — the tool_execution_start notification. Immediate outcomes
	 * (unknown tool, block, invalid args) never see execution hooks.
	 */
	private preflightToolCall(
		toolCall: ToolCall,
		tools: ReadonlyMap<string, Tool>,
		ctx: ExtensionContext,
		signal?: TauAbortSignal,
		parentToolCallId?: string,
		keyed = false,
	): Promise<ToolCallPreparation> {
		return this.host.preflightLock.run(() =>
			this.preflightLocked(toolCall, tools, ctx, signal, parentToolCallId, keyed),
		);
	}

	private async preflightLocked(
		toolCall: ToolCall,
		tools: ReadonlyMap<string, Tool>,
		ctx: ExtensionContext,
		signal: TauAbortSignal | undefined,
		parentToolCallId: string | undefined,
		keyed: boolean,
	): Promise<ToolCallPreparation> {
		const parent = parentToolCallId !== undefined ? { parentToolCallId } : {};
		const tool = tools.get(toolCall.name);
		if (!tool) {
			return { kind: "immediate", toolCall, result: errorResult(`Unknown tool: ${toolCall.name}`) };
		}
		// Arguments that did not parse fail before hooks see `{}` (pi 1.3 validateToolArguments).
		if (toolCall.argumentsError) {
			return {
				kind: "immediate",
				toolCall,
				result: errorResult(`Invalid arguments for tool "${toolCall.name}": ${toolCall.argumentsError}`),
			};
		}
		// Execution works on a copy so tool_call handlers can rewrite arguments
		// without mutating the stored assistant message.
		// Deep copy: a handler rewriting nested arguments in place must not reach the
		// logged assistant message (P22: the log is what the model saw).
		let args: Record<string, unknown> = JSON.parse(JSON.stringify(toolCall.arguments)) as Record<string, unknown>;
		let call: ToolCallEvent | undefined;
		if (this.host.extensions) {
			call = {
				type: "tool_call",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				input: args,
				...parent,
			};
			const decision = await this.host.extensions.runToolCall(call, ctx);
			if (decision.blocked) {
				const blocked = errorResult(`Tool call blocked: ${decision.reason ?? "blocked by extension"}`);
				return { kind: "immediate", toolCall, result: decision.terminate ? { ...blocked, terminate: true } : blocked };
			}
			args = call.input;
		}

		// Abort check (pi v0.80.3 prepareToolCall): once the run is aborted, no further
		// call is validated or started. The call still gets a result so the
		// wire's call/result pairing stays complete.
		if (signal?.aborted) return { kind: "immediate", toolCall, result: abortedResult() };

		// Argument validation before before_tool_execution (P15): malformed calls fail fast
		// so the model can self-correct, and those hooks never see junk.
		// Preflight guard for schemaless tools that slipped past registration (a host
		// mutating extensions.tools directly): an error result keeps call/result paired.
		if (!hasToolSchema(tool)) {
			return {
				kind: "immediate",
				toolCall,
				result: errorResult(`Tool ${toolCall.name} has no parameters schema and cannot be called`),
			};
		}
		const problems = validateToolArgs(tool.parameters, args);
		if (problems.length > 0) {
			return {
				kind: "immediate",
				toolCall,
				result: errorResult(`Invalid arguments for ${toolCall.name}: ${problems.join("; ")}`),
			};
		}

		// P75 (D75): the last word before a call runs, on its final, valid arguments — what a
		// permission package decides on (pi's beforeToolCall). A block is a normal error tool
		// result: the loop continues and the model can change course; tool_execution_start never
		// fires for it, and it never carries terminate (D20).
		if (this.host.extensions && call) {
			const reason = await this.host.extensions.runBeforeToolExecution(
				{
					type: "before_tool_execution",
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					input: args,
					tool,
					call,
					...parent,
					...(signal ? { signal } : {}),
				},
				ctx,
			);
			if (reason !== undefined) return { kind: "immediate", toolCall, result: errorResult(reason) };
		}

		// P84: the resource key comes from the final arguments; a failing key function fails
		// this call like any other preflight rejection, before tool_execution_start.
		let resourceKey: string | undefined;
		const keyOf = keyed ? this.scheduling?.resourceKey : undefined;
		if (keyOf) {
			let key: unknown;
			try {
				key = keyOf(toolCall.name, args);
			} catch (cause) {
				return {
					kind: "immediate",
					toolCall,
					result: errorResult(`resourceKey failed for ${toolCall.name}: ${toError(cause).message}`),
				};
			}
			if (key !== undefined && key !== null && typeof key !== "string") {
				return {
					kind: "immediate",
					toolCall,
					result: errorResult(
						`resourceKey for ${toolCall.name} returned ${typeof key}; expected a string or undefined`,
					),
				};
			}
			resourceKey = key ?? undefined;
		}

		await this.host.extensions?.notifyToolExecutionStart(
			{ toolCallId: toolCall.id, toolName: toolCall.name, args, ...parent },
			ctx,
		);
		return { kind: "prepared", toolCall, tool, args, ...parent, ...(resourceKey !== undefined ? { resourceKey } : {}) };
	}

	/** Execute a prepared tool call: updates stream, tool_execution_end, tool_result hook. */
	private async executePreparedToolCall(
		prep: PreparedToolCall,
		ctx: ExtensionContext,
		signal?: TauAbortSignal,
		onUpdate?: (update: ToolUpdate) => void,
	): Promise<ToolOutcome> {
		const { toolCall, tool, args } = prep;
		const parent = prep.parentToolCallId !== undefined ? { parentToolCallId: prep.parentToolCallId } : {};
		const updateNotifications: Promise<void>[] = [];
		// Updates after execute settled are dropped, so none lands after tool_execution_end (pi acceptingUpdates).
		let acceptingUpdates = true;
		const emitUpdate = (partialOutput: string, stream?: ToolUpdateStream): void => {
			if (!acceptingUpdates) return;
			if (this.host.extensions) {
				const notification = this.host.extensions
					.notifyToolExecutionUpdate(
						{ toolCallId: toolCall.id, toolName: toolCall.name, args, partialOutput, stream, ...parent },
						ctx,
					)
					.then(() => {
						onUpdate?.({ partialOutput, stream });
					});
				updateNotifications.push(notification);
			} else {
				onUpdate?.({ partialOutput, stream });
			}
		};

		let result: ToolResult;
		let durationMs: number | undefined;
		if (signal?.aborted) {
			// Prepared before the abort (e.g. while a later call of the parallel batch was
			// waiting in a hook): never start it, report it like any aborted call.
			result = abortedResult();
		} else {
			// P84: with a timeout the tool runs on its own signal, which follows the run's.
			const timeoutMs = this.scheduling?.timeoutMs;
			const timeoutMessage = `Tool ${toolCall.name} timed out after ${timeoutMs} ms`;
			const timeout =
				timeoutMs !== undefined && typeof this.host.platform?.sleep === "function"
					? new CallTimeout(timeoutMs, timeoutMessage, signal, this.host.platform)
					: undefined;
			const callSignal = timeout ? timeout.signal : signal;
			// durationMs covers tool.execute only: the preflight ran before (pi 1.1.0).
			const startedAt = Date.now();
			try {
				result = await tool.execute(args, callSignal, emitUpdate, this.host.toolContext(ctx, toolCall.id, callSignal));
			} catch (cause) {
				result = errorResult(cause instanceof Error ? cause.message : String(cause));
			}
			durationMs = Math.max(0, Date.now() - startedAt);
			// The tool exited; a timed-out call reports the timeout, whatever it returned afterwards.
			if (timeout?.finish()) result = errorResult(timeoutMessage);
		}
		acceptingUpdates = false;
		await Promise.all(updateNotifications);
		await this.host.extensions?.notifyToolExecutionEnd(
			{
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				result,
				...(durationMs !== undefined ? { durationMs } : {}),
				...parent,
			},
			ctx,
		);

		if (this.host.extensions) {
			result = normalizeToolOutcome(toolCall.name, result);
			const finalResult = await this.host.extensions.runToolResult(
				{
					type: "tool_result",
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					...parent,
					input: args,
					content: result.content,
					...(result.details !== undefined ? { details: result.details } : {}),
					isError: result.isError === true,
					...(result.usage ? { usage: result.usage } : {}),
					...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
				},
				ctx,
			);
			// terminate rides through the tool_result chain untouched (pi AfterToolCallResult keeps it).
			result = {
				content: finalResult.content,
				...(finalResult.details !== undefined ? { details: finalResult.details } : {}),
				isError: finalResult.isError,
				...(finalResult.usage ? { usage: finalResult.usage } : {}),
				...(finalResult.structuredContent !== undefined ? { structuredContent: finalResult.structuredContent } : {}),
				...(result.terminate ? { terminate: true } : {}),
			};
		}
		return durationMs !== undefined ? { ...result, durationMs } : result;
	}
}

/** Result for a tool call that was never started because its run was aborted. */
function abortedResult(): ToolResult {
	return errorResult("Operation aborted");
}

/**
 * Validate what a tool (or a tool_result handler) returned. A result without a
 * `content` array — e.g. an extension still returning the pre-P23 `{ output }`
 * — becomes an error result the model can see, instead of an empty success.
 */
export function normalizeToolOutcome(toolName: string, outcome: ToolOutcome): ToolOutcome {
	if (Array.isArray(outcome?.content)) return outcome;
	const legacy = typeof (outcome as { output?: unknown } | undefined)?.output === "string";
	return {
		...errorResult(
			legacy
				? `Tool ${toolName} returned { output } — tools return { content: [{ type: "text", text }] } since P23`
				: `Tool ${toolName} returned an invalid result (expected { content })`,
		),
		...(outcome?.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
	};
}
