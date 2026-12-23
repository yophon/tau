import type { AgentEvent } from "./agent-core.ts";
import { toError } from "./errors.ts";
import type { ExtensionContext, ExtensionRegistry, ExtensionToolContext, ToolCallEvent } from "./extensions.ts";
import { deepFreeze } from "./message-copy.ts";
import type { ToolCall } from "./messages.ts";
import type { Platform, TauAbortSignal } from "./platform.ts";
import { normalizeToolOutcome, type ToolBatch, type ToolOutcome } from "./tool-outcome.ts";
import {
	CallTimeout,
	ProgressRelay,
	pushBounded,
	type ToolScheduling,
	ToolSlots,
	type ToolUpdate,
	validateScheduling,
} from "./tool-scheduling.ts";
import {
	errorResult,
	hasToolSchema,
	type Tool,
	type ToolResult,
	type ToolUpdateStream,
	validateToolArgs,
} from "./tools.ts";

// P97: outcome and batch shapes live in tool-outcome.ts (the committer and tool-free compositions use them).
export type { ToolBatch, ToolOutcome } from "./tool-outcome.ts";
export type { ToolScheduling } from "./tool-scheduling.ts";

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
 * call's own signal through Platform.sleep, and a cap bounds the unread progress backlog
 * (P85a: the progress hooks too). Nothing here can stop arbitrary JavaScript: a timed-out
 * or aborted call keeps its slot and key until its execute settles. The primitives live
 * in tool-scheduling.ts (P88).
 *
 * P98 (docs/archive/2026-12-15/microkernel.md §5; DSH dsh-tools pipeline.ts runs policy, then guards, then re-checks):
 * rewrite → validate and fix (a frozen JSON copy) → guards and the permission step → re-check
 * the abort → execute a copy → tool_result → commit in source order. A rewrite or guard that throws,
 * rejects or returns something invalid fails only its own call, as an error result it never ran
 * past; the execution notifications stay observational (reported, with or without an error sink).
 */

/**
 * FIFO lock held while the hooks of a tool call's preflight run — tool_call and validation, then
 * before_tool_execution and tool_execution_start — never across execution, and (P122) not while the
 * host reads the call's tool_start in between. The hooks of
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
	/** Platform.sleep backs scheduling.timeoutMs; the runner reads nothing else of the platform (P114). */
	readonly platform: Pick<Platform, "sleep">;
	/** The context a tool's execute receives: `ctx` plus executeTool/tools bound to this call (P121: and `tool`'s owner). */
	toolContext(
		ctx: ExtensionContext,
		toolCallId: string,
		signal: TauAbortSignal | undefined,
		tool?: Tool,
	): ExtensionToolContext;
	/** Log one tool result and return its AgentEvent. */
	commit(toolCall: ToolCall, outcome: ToolOutcome, ctx: ExtensionContext, batch: ToolBatch): Promise<AgentEvent>;
}

/** Outcome of the serial preflight stage (P18, mirrors pi's prepareToolCall shapes). */
type PreparedToolCall = {
	kind: "prepared";
	toolCall: ToolCall;
	tool: Tool;
	args: Record<string, unknown>;
	ids: CallIds;
	/** P84: the call's scheduling.resourceKey, computed for parallel batches only. */
	resourceKey?: string;
};
type ImmediateResult = {
	kind: "immediate";
	toolCall: ToolCall;
	result: ToolOutcome;
	/** What its trace span says: an extension blocked the call, or what failed. */
	trace?: { blocked?: boolean; error?: unknown };
};
type ToolCallPreparation = PreparedToolCall | ImmediateResult;
/** Arguments final and valid (P122: what tool_start shows); the guards have not ruled yet. */
type CheckedToolCall = {
	kind: "checked";
	toolCall: ToolCall;
	tool: Tool;
	args: Record<string, unknown>;
	call: ToolCallEvent | undefined;
};

/** The progress of a batch's running calls, on its way to the host in arrival order. */
class UpdateStream {
	private readonly items: AgentEvent[] = [];
	private readonly max: number | undefined;
	private resolve: (() => void) | undefined;

	constructor(max: number | undefined) {
		this.max = max;
	}

	push(toolCall: ToolCall, { partialOutput, stream }: ToolUpdate): void {
		pushBounded(this.items, { type: "tool_update", toolCall, partialOutput, stream }, this.max);
		this.wake();
	}

	/** Look again: something arrived, or a call settled. */
	wake(): void {
		this.resolve?.();
		this.resolve = undefined;
	}

	/** Everything pushed, until nothing is left and `running` says so too. */
	async *drain(running: () => boolean): AsyncGenerator<AgentEvent> {
		while (true) {
			const event = this.items.shift();
			if (event) {
				yield event;
				continue;
			}
			if (!running()) return;
			await new Promise<void>((resolve) => {
				this.resolve = resolve;
			});
		}
	}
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
			const checked = await this.checkToolCall(toolCall, tools, ctx, signal);
			yield toolStart(checked);
			const updates = new UpdateStream(this.scheduling?.maxPendingUpdates);
			let running = true;
			const execution = this.executeToolCall(checked, ctx, signal, (update) => updates.push(toolCall, update));
			const done = (): void => {
				running = false;
				updates.wake();
			};
			execution.then(done, done);
			yield* updates.drain(() => running);
			yield await this.host.commit(toolCall, withInput(await execution, checked), ctx, batch);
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
		const checks: (CheckedToolCall | ImmediateResult)[] = [];
		const preps: ToolCallPreparation[] = [];
		for (const toolCall of toolCalls) {
			const checked = await this.checkToolCall(toolCall, tools, ctx, signal);
			checks.push(checked);
			yield toolStart(checked);
			preps.push(await this.guardToolCall(checked, ctx, signal, true));
		}

		const updates = new UpdateStream(this.scheduling?.maxPendingUpdates);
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
					updates.wake();
				};
				this.executePreparedToolCall(prep, ctx, signal, (update) => updates.push(prep.toolCall, update)).then(
					finish,
					(cause) => finish(errorResult(toError(cause).message)),
				);
			};
			if (slots) slots.enqueue({ key: prep.resourceKey, start: execute, cancel: () => execute() });
			else execute();
		});
		if (running === 0) slots?.dispose();
		yield* updates.drain(() => running > 0);

		for (let index = 0; index < preps.length; index++) {
			yield await this.host.commit(preps[index].toolCall, withInput(outcomes[index], checks[index]), ctx, batch);
		}
	}

	private async executeToolCall(
		checked: CheckedToolCall | ImmediateResult,
		ctx: ExtensionContext,
		signal?: TauAbortSignal,
		onUpdate?: (update: ToolUpdate) => void,
	): Promise<ToolOutcome> {
		const prep = await this.guardToolCall(checked, ctx, signal);
		return prep.kind === "immediate" ? prep.result : this.executePreparedToolCall(prep, ctx, signal, onUpdate);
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
		const prep = await this.preflight(toolCall, async () => {
			const checked = await this.checkArguments(toolCall, tools, ctx, signal, parentToolCallId);
			return checked.kind === "immediate" ? checked : this.guard(checked, ctx, signal, parentToolCallId, false);
		});
		if (prep.kind === "immediate") return prep.result;
		return this.executePreparedToolCall(
			prep,
			ctx,
			signal,
			onUpdate ? (update) => onUpdate(update.partialOutput, update.stream) : undefined,
		);
	}

	/**
	 * Serial preflight of one tool call, in two steps: checkArguments — the tool_call hook
	 * (block/rewrite) and argument validation — and guard — the before_tool_execution hook (block) and,
	 * for calls that will execute, the tool_execution_start notification. P122: a model-issued call's
	 * tool_start goes out between them, so it carries the final arguments and still comes before an
	 * approval step asks. Immediate outcomes (unknown tool, block, invalid args) never see execution hooks.
	 */
	private checkToolCall(
		toolCall: ToolCall,
		tools: ReadonlyMap<string, Tool>,
		ctx: ExtensionContext,
		signal: TauAbortSignal | undefined,
	): Promise<CheckedToolCall | ImmediateResult> {
		return this.preflight(toolCall, () => this.checkArguments(toolCall, tools, ctx, signal, undefined));
	}

	private async guardToolCall(
		checked: CheckedToolCall | ImmediateResult,
		ctx: ExtensionContext,
		signal: TauAbortSignal | undefined,
		keyed = false,
	): Promise<ToolCallPreparation> {
		if (checked.kind === "immediate") return checked;
		return this.preflight(checked.toolCall, () => this.guard(checked, ctx, signal, undefined, keyed));
	}

	/** Run one preflight step under the lock; a step that throws refuses its call. */
	private preflight<T>(toolCall: ToolCall, step: () => Promise<T>): Promise<T | ImmediateResult> {
		return this.host.preflightLock.run(async () => {
			let settled: T | ImmediateResult;
			try {
				settled = await step();
			} catch (cause) {
				// P98: a preflight that fails fails its call, never the batch or the run, and never lets it run.
				this.host.extensions?.reportError("tool_preflight", cause);
				settled = refuse(toolCall, `Tool call failed before it ran: ${toError(cause).message}`, { error: cause });
			}
			const refused = settled as ImmediateResult;
			if (refused.kind === "immediate")
				this.host.extensions?.trace((tracer) => tracer.toolEnd(toolCall.id, "error", refused.trace));
			return settled;
		});
	}

	private async checkArguments(
		toolCall: ToolCall,
		tools: ReadonlyMap<string, Tool>,
		ctx: ExtensionContext,
		signal: TauAbortSignal | undefined,
		parentToolCallId: string | undefined,
	): Promise<CheckedToolCall | ImmediateResult> {
		const ids = callIds(toolCall, parentToolCallId);
		this.host.extensions?.trace((tracer) => tracer.toolStart(ids));
		const tool = tools.get(toolCall.name);
		if (!tool) {
			return refuse(toolCall, `Unknown tool: ${toolCall.name}`);
		}
		// Arguments that did not parse fail before hooks see `{}` (pi 1.3 validateToolArguments).
		if (toolCall.argumentsError) {
			return refuse(toolCall, `Invalid arguments for tool "${toolCall.name}": ${toolCall.argumentsError}`);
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
				...ids,
				input: args,
				...(tool.effects ? { effects: tool.effects } : {}),
			};
			let decision: Awaited<ReturnType<ExtensionRegistry["runToolCall"]>>;
			try {
				decision = await this.host.extensions.runToolCall(call, ctx);
			} catch (cause) {
				// P98: a rewrite or guard that throws, rejects or returns something invalid blocks its call.
				this.host.extensions.reportError("tool_call", cause);
				return refuse(toolCall, `Tool call blocked: a tool_call handler failed (${toError(cause).message})`, {
					error: cause,
				});
			}
			if (decision.blocked) {
				const blocked = errorResult(decision.reason);
				return {
					kind: "immediate",
					toolCall,
					result: decision.terminate ? { ...blocked, terminate: true } : blocked,
					trace: { blocked: true },
				};
			}
			// P98: the rewritten arguments are fixed here — a plain JSON object, copied away from anything a
			// handler still holds, so what the guards approve is what validation saw and the tool gets.
			const rewritten = fixedArguments(call.input);
			if (typeof rewritten === "string") {
				this.host.extensions.reportError("tool_call", rewritten);
				return refuse(toolCall, `Tool call blocked: ${rewritten}`);
			}
			args = rewritten;
		}

		// Abort check (pi v0.80.3 prepareToolCall): once the run is aborted, no further
		// call is validated or started. The call still gets a result so the
		// wire's call/result pairing stays complete.
		if (signal?.aborted) return refuse(toolCall, ABORTED);

		// Argument validation before before_tool_execution (P15): malformed calls fail fast
		// so the model can self-correct, and those hooks never see junk.
		// Preflight guard for schemaless tools that slipped past registration (a host
		// mutating extensions.tools directly): an error result keeps call/result paired.
		if (!hasToolSchema(tool)) {
			return refuse(toolCall, `Tool ${toolCall.name} has no parameters schema and cannot be called`);
		}
		const problems = validateToolArgs(tool.parameters, args);
		if (problems.length > 0) {
			return refuse(toolCall, `Invalid arguments for ${toolCall.name}: ${problems.join("; ")}`);
		}

		// P98: frozen from here on — guards, approval, the execution events, the resource key and the
		// tool_result handlers all read this one value; the tool gets a copy of it (executePreparedToolCall).
		return { kind: "checked", toolCall, tool, args: deepFreeze(args), call };
	}

	private async guard(
		{ toolCall, tool, args, call }: CheckedToolCall,
		ctx: ExtensionContext,
		signal: TauAbortSignal | undefined,
		parentToolCallId: string | undefined,
		keyed: boolean,
	): Promise<ToolCallPreparation> {
		const ids = callIds(toolCall, parentToolCallId);
		// The run may have been aborted while the host read tool_start.
		if (signal?.aborted) return refuse(toolCall, ABORTED);
		// P75 (D75): the last word before a call runs, on its final, valid arguments — what a
		// permission package decides on (pi's beforeToolCall). A block is a normal error tool
		// result: the loop continues and the model can change course; tool_execution_start never
		// fires for it, and it never carries terminate (D20).
		if (this.host.extensions && call) {
			let reason: string | undefined;
			let trace: ImmediateResult["trace"] = { blocked: true };
			try {
				reason = await this.host.extensions.runBeforeToolExecution(
					{
						type: "before_tool_execution",
						...ids,
						input: args,
						tool,
						call,
						...(signal ? { signal } : {}),
					},
					ctx,
				);
			} catch (cause) {
				// P98: guards and the permission step only ever restrict: a failing one denies its call.
				this.host.extensions.reportError("before_tool_execution", cause);
				reason = `Tool call blocked: a before_tool_execution handler failed (${toError(cause).message})`;
				trace = { error: cause };
			}
			if (reason !== undefined) return refuse(toolCall, reason, trace);
			// P98: re-checked after the guards — an approval that resolved after the run was aborted does not start it.
			if (signal?.aborted) return refuse(toolCall, ABORTED);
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
				return refuse(toolCall, `resourceKey failed for ${toolCall.name}: ${toError(cause).message}`);
			}
			if (key !== undefined && key !== null && typeof key !== "string") {
				return refuse(
					toolCall,
					`resourceKey for ${toolCall.name} returned ${typeof key}; expected a string or undefined`,
				);
			}
			resourceKey = key ?? undefined;
		}

		await this.host.extensions?.notifyToolExecutionStart({ ...ids, args }, ctx);
		return { kind: "prepared", toolCall, tool, args, ids, ...(resourceKey !== undefined ? { resourceKey } : {}) };
	}

	/** Execute a prepared tool call: updates stream, tool_execution_end, tool_result hook. */
	private async executePreparedToolCall(
		prep: PreparedToolCall,
		ctx: ExtensionContext,
		signal?: TauAbortSignal,
		onUpdate?: (update: ToolUpdate) => void,
	): Promise<ToolOutcome> {
		const { toolCall, tool, args, ids } = prep;
		const extensions = this.host.extensions;
		// P85a: hooks first, then the event; bounded by maxPendingUpdates. Closed once execute settled,
		// so no update lands after tool_execution_end (pi acceptingUpdates).
		const progress = new ProgressRelay(
			extensions
				? ({ partialOutput, stream }) =>
						extensions.notifyToolExecutionUpdate({ ...ids, args, partialOutput, stream }, ctx)
				: undefined,
			onUpdate,
			this.scheduling?.maxPendingUpdates,
		);
		const emitUpdate = (partialOutput: string, stream?: ToolUpdateStream): void => {
			progress.push({ partialOutput, stream });
		};

		let result: ToolResult;
		let durationMs: number | undefined;
		if (signal?.aborted) {
			// Prepared before the abort (e.g. while a later call of the parallel batch was
			// waiting in a hook): never start it, report it like any aborted call.
			result = errorResult(ABORTED);
		} else {
			// P84: with a timeout the tool runs on its own signal, which follows the run's.
			const timeoutMs = this.scheduling?.timeoutMs;
			const timeoutMessage = `Tool ${toolCall.name} timed out after ${timeoutMs} ms`;
			const timeout =
				timeoutMs !== undefined && typeof this.host.platform?.sleep === "function"
					? new CallTimeout(timeoutMs, timeoutMessage, signal, this.host.platform, (error) =>
							extensions?.reportError("abort", error),
						)
					: undefined;
			const callSignal = timeout ? timeout.signal : signal;
			// durationMs covers tool.execute only: the preflight ran before (pi 1.1.0).
			const startedAt = Date.now();
			try {
				// P98: a copy of the fixed arguments: a tool that edits its own args cannot change what the hooks saw.
				const own = JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
				result = await tool.execute(
					own,
					callSignal,
					emitUpdate,
					this.host.toolContext(ctx, toolCall.id, callSignal, tool),
				);
			} catch (cause) {
				result = errorResult(cause instanceof Error ? cause.message : String(cause));
			}
			durationMs = Math.max(0, Date.now() - startedAt);
			// The tool exited; a timed-out call reports the timeout, whatever it returned afterwards. What it
			// says it used was still spent.
			if (timeout?.finish()) {
				const usage = result?.usage;
				result = { ...errorResult(timeoutMessage), ...(usage ? { usage } : {}) };
			}
		}
		try {
			await progress.close();
		} catch (error) {
			// P92: a failing progress consumer (a nested caller's onUpdate) is reported; the result stands.
			extensions?.reportError("tool_execution_update", error);
		}
		// The hooks and a nested caller see the result the model will get, also when the tool returned none.
		result = normalizeToolOutcome(toolCall.name, result);
		await extensions?.notifyToolExecutionEnd(
			{
				...ids,
				result,
				...(durationMs !== undefined ? { durationMs } : {}),
			},
			ctx,
		);

		if (extensions) {
			let failure: { error: unknown } | undefined;
			try {
				const finalResult = await extensions.runToolResult(
					{
						type: "tool_result",
						...ids,
						input: args,
						...(tool.effects ? { effects: tool.effects } : {}),
						content: result.content,
						...(result.details !== undefined ? { details: result.details } : {}),
						isError: result.isError === true,
						...(result.usage ? { usage: result.usage } : {}),
						...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
					},
					ctx,
				);
				// terminate rides through the tool_result chain untouched (pi AfterToolCallResult keeps it).
				result = normalizeToolOutcome(toolCall.name, {
					content: finalResult.content,
					...(finalResult.details !== undefined ? { details: finalResult.details } : {}),
					isError: finalResult.isError,
					...(finalResult.usage ? { usage: finalResult.usage } : {}),
					...(finalResult.structuredContent !== undefined ? { structuredContent: finalResult.structuredContent } : {}),
					...(result.terminate ? { terminate: true } : {}),
				});
			} catch (error) {
				// P92: same in every mode and with or without an error sink — report, never retry, and
				// never show the model the unprocessed output or the thrown text. A call that never ran
				// keeps the kernel's own (aborted) result.
				extensions.reportError("tool_result", error);
				if (durationMs !== undefined) result = outputProcessingFailed(toolCall.name, result);
				failure = { error };
			}
			extensions.trace((tracer) =>
				tracer.toolEnd(toolCall.id, failure || result.isError ? "error" : "ok", failure ?? {}),
			);
		}
		return durationMs !== undefined ? { ...result, durationMs } : result;
	}
}

/**
 * P92: what the model sees when a tool_result transformer threw after the tool ran. Only the
 * outcome kind, usage and terminate survive; content, details and structured content are
 * withheld (they may be what the transformer was meant to redact).
 */
function outputProcessingFailed(toolName: string, executed: ToolResult): ToolResult {
	const ran = executed.isError === true ? "ran and reported an error" : "ran and completed";
	return {
		...errorResult(
			`Tool ${toolName} already ${ran}, but processing its output failed, so the output is withheld. ` +
				"Do not call it again just to see the output: its effects, if any, already happened.",
		),
		...(executed.usage ? { usage: executed.usage } : {}),
		...(executed.terminate ? { terminate: true } : {}),
	};
}

/**
 * P98: the arguments a tool_call chain left, as a fresh plain JSON object, or why they are not
 * one (a handler that replaced `input` with something else, or made it unserializable).
 */
function fixedArguments(input: unknown): Record<string, unknown> | string {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		return `a tool_call handler replaced the arguments with ${Array.isArray(input) ? "an array" : String(input === null ? "null" : typeof input)}`;
	}
	let copy: unknown;
	try {
		copy = JSON.parse(JSON.stringify(input));
	} catch (cause) {
		return `a tool_call handler left arguments that are not JSON (${toError(cause).message})`;
	}
	return copy as Record<string, unknown>;
}

/** The host event for a call whose arguments are settled (or that was refused). */
function toolStart(checked: CheckedToolCall | ImmediateResult): AgentEvent {
	const { toolCall } = checked;
	return { type: "tool_start", toolCall, ...(checked.kind === "checked" ? { input: checked.args } : {}) };
}

/** P122: the tool_result event shows the arguments its tool_start showed. */
function withInput(outcome: ToolOutcome, checked: CheckedToolCall | ImmediateResult): ToolOutcome {
	return checked.kind === "checked" ? { ...outcome, input: checked.args } : outcome;
}

/** What a call the abort kept from running answers. */
const ABORTED = "Operation aborted";

/** What every event of a call names it by; `parentToolCallId` only on a nested one. */
type CallIds = { toolCallId: string; toolName: string; parentToolCallId?: string };
const callIds = (toolCall: ToolCall, parentToolCallId: string | undefined): CallIds => ({
	toolCallId: toolCall.id,
	toolName: toolCall.name,
	...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
});

/** The preflight's answer to a call that will not run. */
const refuse = (toolCall: ToolCall, text: string, trace?: ImmediateResult["trace"]): ImmediateResult => ({
	kind: "immediate",
	toolCall,
	result: errorResult(text),
	trace,
});
