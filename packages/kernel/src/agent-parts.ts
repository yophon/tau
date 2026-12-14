// What an agent is assembled from (P97): the loop driver, the session log and the tool execution,
// each a plain factory the entry passes once, at construction (DSH splits the agent contract from its
// factories; tau keeps no registry of them and never swaps one on a live agent — microkernel.md §3).
// Types only, so a composition imports exactly the implementations it names: the standard Agent
// (agent.ts) passes the standard three; @yophon/tau-kernel/compose (compose.ts) leaves the choice to
// the host, and a composition with noToolExecution bundles no tool batch scheduler (tool-batch.ts).
import type { AgentEvent } from "./agent-core.ts";
import type { ExtensionContext, ExtensionRegistry, ExtensionToolContext } from "./extensions.ts";
import type { LoopFactory } from "./loop-contract.ts";
import type { ToolCall } from "./messages.ts";
import type { createNestedCalls } from "./nested-calls.ts";
import type { Platform, TauAbortSignal } from "./platform.ts";
import type { SessionCoordinator, SessionCoordinatorOptions } from "./session-coordinator.ts";
import type { PreflightLock } from "./tool-batch.ts";
import type { ToolBatch, ToolOutcome } from "./tool-outcome.ts";
import type { ToolScheduling } from "./tool-scheduling.ts";
import type { Tool, ToolUpdateStream } from "./tools.ts";

/**
 * An agent's log (P88: session-coordinator.ts): the single writer over the session, its projection,
 * recovery of an interrupted batch and the read-only view extensions get. The persisted format is
 * the session's; a replacement keeps these semantics (the default is createSessionLog).
 */
export type AgentLog = Pick<
	SessionCoordinator,
	| "session"
	| "messages"
	| "activePath"
	| "sessionUsage"
	| "metadata"
	| "hasEntry"
	| "entryIdOf"
	| "enqueueWrite"
	| "enqueueBackground"
	| "flushWrites"
	| "refresh"
	| "appendAndRefresh"
	| "record"
	| "appendEntry"
	| "appendInBackground"
	| "assertTranscriptMatchesLog"
	| "sessionManager"
	| "recoverInterruptedBatch"
	| "setLabel"
	| "appendUsage"
	| "appendCompaction"
	| "appendContextEdit"
>;

/** Builds an agent's log once, when the agent is constructed. */
export type SessionFactory = (options: SessionCoordinatorOptions) => AgentLog;

/** What a tool execution gets from its agent. */
export interface ToolExecutionHost {
	readonly platform: Platform;
	readonly extensions: ExtensionRegistry | undefined;
	/** AgentOptions.toolScheduling, as given (an implementation validates what it supports). */
	readonly scheduling: ToolScheduling | undefined;
	/** AgentOptions.preflightLock, as given (absent: the implementation's own). */
	readonly preflightLock: PreflightLock | undefined;
	/** The context a tool's execute receives: `ctx` plus executeTool/tools bound to this call. */
	toolContext(ctx: ExtensionContext, toolCallId: string, signal: TauAbortSignal | undefined): ExtensionToolContext;
	/** Log one tool result in source order and return its AgentEvent (the agent's committer). */
	commit(toolCall: ToolCall, outcome: ToolOutcome, ctx: ExtensionContext, batch: ToolBatch): Promise<AgentEvent>;
}

/** Preflight, scheduling and execution of model-issued and nested tool calls. */
export type ToolExecution = (
	| { readonly runsTools: true; readonly createNestedCalls: typeof createNestedCalls }
	| { readonly runsTools: false; readonly createNestedCalls?: never }
) & {
	runSequential(
		toolCalls: ToolCall[],
		tools: ReadonlyMap<string, Tool>,
		ctx: ExtensionContext,
		signal: TauAbortSignal | undefined,
		batch: ToolBatch,
	): AsyncGenerator<AgentEvent>;
	runParallel(
		toolCalls: ToolCall[],
		tools: ReadonlyMap<string, Tool>,
		ctx: ExtensionContext,
		signal: TauAbortSignal | undefined,
		batch: ToolBatch,
	): AsyncGenerator<AgentEvent>;
	/** One ctx.executeTool() call, through the same preflight as a model-issued one. */
	runNested(
		toolCall: ToolCall,
		tools: ReadonlyMap<string, Tool>,
		ctx: ExtensionContext,
		parentToolCallId: string,
		signal: TauAbortSignal | undefined,
		onUpdate: ((partialOutput: string, stream?: ToolUpdateStream) => void) | undefined,
	): Promise<ToolOutcome>;
};

/** Builds an agent's tool execution once, when the agent is constructed. */
export type ToolExecutionFactory = (host: ToolExecutionHost) => ToolExecution;

/** The implementations one agent is built from; each factory runs once, in the agent's constructor. */
export interface AgentParts {
	readonly loop: LoopFactory;
	/** Defaults to createSessionLog. */
	readonly session?: SessionFactory;
	/** Defaults to noToolExecution. */
	readonly tools?: ToolExecutionFactory;
}
