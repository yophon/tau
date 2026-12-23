// The loop driver's ports over an agent's parts (P94 in agent-core.ts; P97 split out). Each port is an
// object of its own with only the operations loop-contract.ts lists — never the agent, its log or its
// lifecycle themselves. P100: a request's tools reach the driver as an opaque view (RequestTools), the
// session as custom entries rather than the recorder, and an agent that runs no tools declares none.
// P108: the hook port is a frozen object of the loop's hook calls bound to the registry, and whether
// an agent declares tools also follows its loop's declaration (loopRunsTools).
// P113: the session port is built over any AgentLog (agent-log.ts): what needs an optional member the
// log lacks is refused, and an interrupted batch is recovered from `messages` when the log has no recovery.
import { recordConfirmed, recoverFromMessages, unsupportedByLog } from "./agent-log.ts";
import type { AgentLog, ToolExecution } from "./agent-parts.ts";
import { TauError } from "./errors.ts";
import type { ExtensionContext, ExtensionRegistry } from "./extensions.ts";
import type { LoopCommitter } from "./loop-commit.ts";
import type { LoopFactory, LoopHooks, LoopModelPort, LoopPorts, RequestTools } from "./loop-contract.ts";
import type { LoopInput } from "./loop-input.ts";
import type { AgentMessage } from "./messages.ts";
import type { NestedToolCallRunner } from "./nested-calls.ts";
import { toToolDeclaration } from "./projection.ts";
import type { RunLifecycle } from "./run-lifecycle.ts";
import type { ToolState } from "./tool-state.ts";
import { hasToolSchema, type Tool } from "./tools.ts";

/** The agent's parts the ports forward to; `abort` and `context` are the agent's own. */
export interface LoopPortParts {
	readonly input: LoopInput;
	readonly log: AgentLog;
	readonly lifecycle: RunLifecycle;
	readonly toolState: ToolState;
	readonly committer: LoopCommitter;
	readonly toolExecution: ToolExecution;
	/** Whether requests declare tools (loopRunsTools). */
	readonly runsTools: boolean;
	readonly nestedCalls: NestedToolCallRunner | undefined;
	readonly model: LoopModelPort;
	readonly extensions: ExtensionRegistry | undefined;
	abort(): void;
	context(): ExtensionContext;
	/** P122: every message sent outside a run is written (or failed). */
	written(): Promise<void>;
	/** P121: a message the loop committed is in the log (the queued object, before handlers changed it). */
	delivered(message: AgentMessage): void;
}

/** Every hook call a loop makes; the hook port has exactly these (P108). */
const LOOP_HOOKS: { readonly [K in keyof LoopHooks]: true } = {
	runInput: true,
	runBeforeAgentStart: true,
	notifyAgentStart: true,
	notifyTurnStart: true,
	runContext: true,
	runPrepareRequest: true,
	notifyMessageStart: true,
	notifyMessageUpdate: true,
	runTurnEnd: true,
	runBeforeSettle: true,
	notifyAgentEnd: true,
	reportError: true,
};

/** The loop's hook calls on `registry` (P108): forwarding functions in a frozen object, not the registry. */
function loopHooks(registry: ExtensionRegistry): LoopHooks {
	const hooks: Record<string, unknown> = {};
	for (const name of Object.keys(LOOP_HOOKS) as (keyof LoopHooks)[]) {
		hooks[name] = (...args: unknown[]) => Reflect.apply(registry[name], registry, args);
	}
	return Object.freeze(hooks) as LoopHooks;
}

/**
 * Whether an agent declares tools (P97, P108): its tool execution runs them and its loop did not
 * declare it runs none. Tools in AgentOptions for an agent that declares none are refused with
 * TauError("unsupported") instead of staying registered and silently never declared; tools that
 * extensions register stay in the catalog, undeclared, as before.
 */
export function loopRunsTools(loop: LoopFactory, execution: ToolExecution, tools: readonly Tool[]): boolean {
	const runs = execution.runsTools && loop.capabilities?.tools !== false;
	if (!runs && tools.length > 0) {
		const names = tools.map((tool) => tool.name).join(", ");
		throw new TauError(
			"unsupported",
			`AgentOptions.tools (${names}): this agent runs no tools — its tool execution or loop declares none — so the model would never see them`,
		);
	}
	return runs;
}

export function buildLoopPorts(parts: LoopPortParts): LoopPorts {
	const { input, log, lifecycle, toolState, committer, toolExecution, runsTools, nestedCalls } = parts;
	const requests = new WeakMap<RequestTools, ReadonlyMap<string, Tool>>();
	const toolsOf = (view: RequestTools): ReadonlyMap<string, Tool> => {
		const tools = requests.get(view);
		if (!tools) throw new TauError("invalid_state", "Tool calls need the view requestTools() returned");
		return tools;
	};
	return {
		input: {
			steering: input.steering,
			followUp: input.followUp,
			hasQueuedMessages: () => input.hasQueuedMessages(),
			get hasPendingInputs() {
				return input.hasPendingInputs;
			},
			finishInputs: () => input.finishInputs(),
			takeNextTurn: () => input.takeNextTurn(),
			restoreNextTurn: (messages) => input.restoreNextTurn(messages),
			takeAfterTurn: () => input.takeAfterTurn(),
			restoreAfterTurn: (messages) => input.restoreAfterTurn(messages),
			get hiddenDeclarations() {
				return input.hiddenDeclarations;
			},
			setHiddenDeclarations: (hidden) => input.setHiddenDeclarations(hidden),
		},
		run: {
			enterLoop: () => lifecycle.enterLoop(),
			exitLoop: () => lifecycle.exitLoop(),
			abort: () => parts.abort(),
		},
		session: {
			get messages() {
				return log.messages;
			},
			recoverInterruptedBatch: async () => {
				await parts.written();
				await (log.recoverInterruptedBatch?.() ?? recoverFromMessages(log));
			},
			// P124: also the messages sent outside a run, which wait for their handlers in a queue of their
			// own; else one sent before the loop lands after the request, between a call and its result.
			flushWrites: async () => {
				await parts.written();
				await log.flushWrites();
			},
			assertTranscriptMatchesLog: () =>
				log.assertTranscriptMatchesLog?.() ?? Promise.reject(unsupportedByLog("assertTranscriptMatchesLog")),
			record: (message, onRecorded) => recordConfirmed(log, message, onRecorded),
			appendCustom: (customType, data) =>
				log.appendEntry?.({ type: "custom", customType, data }) ?? Promise.reject(unsupportedByLog("appendEntry")),
		},
		commit: {
			commitMessage: (message, ctx) => committer.commitMessage(message, ctx),
			commitMessageWithId: async (message, ctx, onRecorded) => {
				// P121: delivered once the write resolved, or failed after the log confirmed the message.
				let stored = false;
				const confirm = () => {
					stored = true;
					onRecorded?.();
				};
				try {
					const committed = await committer.commitMessageWithId(message, ctx, confirm);
					parts.delivered(message);
					return committed;
				} catch (error) {
					if (stored) parts.delivered(message);
					throw error;
				}
			},
			commitReply: (message, ctx) => committer.commitReply(message, ctx),
			commitToolResult: (toolCall, outcome, ctx, batch) => committer.commitToolResult(toolCall, outcome, ctx, batch),
		},
		model: parts.model,
		tools: {
			clearPending: () => toolState.pendingTools.clear(),
			computeLoadout: () => {
				if (!runsTools) return { declared: [], hidden: new Set<string>() };
				const { declared, hidden } = toolState.computeLoadout();
				return { declared: declared.filter(hasToolSchema).map(toToolDeclaration), hidden };
			},
			requestTools: () => {
				const tools: ReadonlyMap<string, Tool> = runsTools ? toolState.activeTools() : new Map();
				const view: RequestTools = Object.freeze({
					has: (name: string) => tools.has(name),
					isExclusive: (name: string) => tools.get(name)?.effects?.exclusive === true,
				});
				requests.set(view, tools);
				return view;
			},
			runSequential: (calls, tools, ctx, signal, batch) =>
				toolExecution.runSequential(calls, toolsOf(tools), ctx, signal, batch),
			runParallel: (calls, tools, ctx, signal, batch) =>
				toolExecution.runParallel(calls, toolsOf(tools), ctx, signal, batch),
			clearNested: () => nestedCalls?.clear(),
		},
		hooks: {
			extensions: parts.extensions ? loopHooks(parts.extensions) : undefined,
			context: () => parts.context(),
		},
	};
}
