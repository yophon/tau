// The loop driver's ports over an agent's parts (P94 in agent-core.ts; P97 split out). Each port is an
// object of its own with only the operations loop-contract.ts lists — never the agent, its log or its
// lifecycle themselves. P100: a request's tools reach the driver as an opaque view (RequestTools), the
// session as custom entries rather than the recorder, and an agent that runs no tools declares none.
import type { AgentLog, ToolExecution } from "./agent-parts.ts";
import { TauError } from "./errors.ts";
import type { ExtensionContext, ExtensionRegistry } from "./extensions.ts";
import type { LoopCommitter } from "./loop-commit.ts";
import type { LoopModelPort, LoopPorts, RequestTools } from "./loop-contract.ts";
import type { LoopInput } from "./loop-input.ts";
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
	readonly nestedCalls: NestedToolCallRunner;
	readonly model: LoopModelPort;
	readonly extensions: ExtensionRegistry | undefined;
	abort(): void;
	context(): ExtensionContext;
}

export function buildLoopPorts(parts: LoopPortParts): LoopPorts {
	const { input, log, lifecycle, toolState, committer, toolExecution, nestedCalls } = parts;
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
			takeAfterTurn: () => input.takeAfterTurn(),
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
			recoverInterruptedBatch: () => log.recoverInterruptedBatch(),
			flushWrites: () => log.flushWrites(),
			assertTranscriptMatchesLog: () => log.assertTranscriptMatchesLog(),
			record: (message, onRecorded) => log.record(message, onRecorded),
			appendCustom: (customType, data) => log.appendEntry((session) => session.appendCustom(customType, data)),
		},
		commit: {
			commitMessage: (message, ctx) => committer.commitMessage(message, ctx),
			commitMessageWithId: (message, ctx, onRecorded) => committer.commitMessageWithId(message, ctx, onRecorded),
			commitReply: (message, ctx) => committer.commitReply(message, ctx),
			commitToolResult: (toolCall, outcome, ctx, batch) => committer.commitToolResult(toolCall, outcome, ctx, batch),
		},
		model: parts.model,
		tools: {
			clearPending: () => toolState.pendingTools.clear(),
			computeLoadout: () => {
				if (!toolExecution.runsTools) return { declared: [], hidden: new Set<string>() };
				const { declared, hidden } = toolState.computeLoadout();
				return { declared: declared.filter(hasToolSchema).map(toToolDeclaration), hidden };
			},
			requestTools: () => {
				const tools: ReadonlyMap<string, Tool> = toolExecution.runsTools ? toolState.activeTools() : new Map();
				const view: RequestTools = Object.freeze({
					has: (name: string) => tools.has(name),
					executionMode: (name: string) => tools.get(name)?.executionMode,
				});
				requests.set(view, tools);
				return view;
			},
			runSequential: (calls, tools, ctx, signal, batch) =>
				toolExecution.runSequential(calls, toolsOf(tools), ctx, signal, batch),
			runParallel: (calls, tools, ctx, signal, batch) =>
				toolExecution.runParallel(calls, toolsOf(tools), ctx, signal, batch),
			clearNested: () => nestedCalls.clear(),
		},
		hooks: {
			extensions: parts.extensions,
			context: () => parts.context(),
		},
	};
}
