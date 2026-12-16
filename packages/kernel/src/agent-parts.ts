// What an agent is assembled from (P97): the loop driver, the session log and the tool execution,
// each a plain factory the entry passes once, at construction (DSH splits the agent contract from its
// factories; tau keeps no registry of them and never swaps one on a live agent — microkernel.md §3).
// Types only, so a composition imports exactly the implementations it names: the standard Agent
// (agent.ts) passes the standard three; @yophon/tau-kernel/compose (compose.ts) leaves the choice to
// the host, and a composition with noToolExecution bundles no tool batch scheduler (tool-batch.ts).
import type { AgentEvent } from "./agent-core.ts";
import type {
	ExtensionContext,
	ExtensionRegistry,
	ExtensionToolContext,
	ReadonlySessionManager,
} from "./extensions.ts";
import type { LoopFactory } from "./loop-contract.ts";
import type { AgentMessage, ToolCall, Usage } from "./messages.ts";
import type { LeafMove, LeafMoveResult, LeafMoveState } from "./navigation.ts";
import type { createNestedCalls } from "./nested-calls.ts";
import type { Platform, TauAbortSignal } from "./platform.ts";
import type { CompactionResult, ContextEditableContent, SessionEntry, SessionEntryDraft } from "./session.ts";
import type { SessionCoordinatorOptions } from "./session-coordinator.ts";
import type { PreflightLock } from "./tool-batch.ts";
import type { ToolBatch, ToolOutcome } from "./tool-outcome.ts";
import type { ToolScheduling } from "./tool-scheduling.ts";
import type { Tool, ToolUpdateStream } from "./tools.ts";

/**
 * An agent's log (P88; P113: a contract of its own, no longer the members of SessionCoordinator). A
 * replacement implements the three required members: enough for prompts, replies, tool results and
 * cancellation. Each optional member backs the entries named on it; where it is absent they throw or
 * reject TauError("unsupported"), unless the member says otherwise — no write is dropped silently.
 * createSessionLog, the default, has every member. A host that only stores entries elsewhere passes
 * AgentOptions.session (a SessionRecorder over its store) and keeps the default log.
 */
export interface AgentLog {
	/** The model-visible conversation (read-only); it holds a message once its record() resolved. */
	readonly messages: readonly AgentMessage[];
	/**
	 * Log a message after every earlier write; resolves to its entry id once the message is stored and
	 * in `messages`. `onRecorded` is optional to call: the agent takes a resolved record() as stored.
	 * Call it only where the message is stored and record() may still reject (a later read failed, as
	 * in the standard log), so the agent does not hand the same queued input to the log again.
	 */
	record(message: AgentMessage, onRecorded?: () => void): Promise<string>;
	/** Wait for every write; rethrow, once, the failure of a write given to background(). */
	flushWrites(): Promise<void>;

	/**
	 * Background writes: adopt a write of this log that nobody awaits; its failure is flushWrites()'s to
	 * rethrow. Backs sendMessage() while idle or navigating, api.appendEntry and api.setLabel.
	 */
	background?(write: Promise<unknown>): void;
	/**
	 * Entries that leave the context as it is, in turn with the other writes. Backs setSessionName,
	 * setLabel, appendUsage, api.appendEntry and a loop's appendCustom. The model_change and
	 * thinking_level_change entries of setModel and setThinkingLevel are this log's own notes: a log
	 * without appendEntry and background keeps none, and the switch still takes effect.
	 */
	appendEntry?(
		draft: Extract<
			SessionEntryDraft,
			{ type: "custom" | "label" | "session_info" | "model_change" | "thinking_level_change" | "usage" }
		>,
	): Promise<void>;
	/**
	 * The read-only view of the session (ctx.sessionManager, Agent.sessionManager; setLabel checks its
	 * target there). Absent: the context has no sessionManager and api.getSessionName() is undefined.
	 */
	sessionManager?(): ReadonlySessionManager;
	/** The entry a message of `messages` came from (Agent.entryIdOf). Absent: no entry id is known, it returns undefined. */
	entryIdOf?(message: AgentMessage): string | undefined;
	/** Everything the session was billed for (Agent.getSessionUsage). */
	readonly sessionUsage?: Usage;
	/** Rewriting the context (Agent.appendCompaction, ctx.appendCompaction; absent from ctx without it). */
	appendCompaction?(result: CompactionResult & { fromHook?: boolean }): Promise<SessionEntry>;
	/** Rewriting the context (Agent.appendContextEdit, ctx.appendContextEdit; absent from ctx without it). */
	appendContextEdit?(targetId: string, replacement: { content: ContextEditableContent } | null): Promise<SessionEntry>;
	/** The session tree: Agent.moveLeaf's work, inside the operation the agent holds (navigation.ts). */
	moveLeaf?(
		plan: (state: LeafMoveState) => LeafMove | undefined | Promise<LeafMove | undefined>,
		signal: TauAbortSignal,
	): Promise<LeafMoveResult>;
	/**
	 * The branch's entries, read when this log called SessionCoordinatorOptions.onBranchLoaded to
	 * restore the tools the branch recorded. A log that never calls it keeps the host's tools.
	 */
	readonly activePath?: readonly SessionEntry[];
	/**
	 * The verifyTranscript check. Absent: AgentOptions.verifyTranscript defaults to false and an
	 * explicit true is refused when the agent is built.
	 */
	assertTranscriptMatchesLog?(): Promise<void>;
	/**
	 * Answer the tool calls an interrupted run left without results (P85). Absent: the agent records
	 * the same error results itself, reading `messages` — implement it when `messages` can hide a result.
	 */
	recoverInterruptedBatch?(): Promise<void>;
}

/**
 * Builds an agent's log once, when the agent is constructed. The options are the standard log's: a log
 * of its own starts `messages` from `seed` (AgentOptions.initialMessages, normalized), may ignore
 * `session` (AgentOptions.session, the standard log's recorder), and calls onBranchLoaded only when it
 * has an activePath to restore tools from.
 */
export type SessionFactory = (options: SessionCoordinatorOptions) => AgentLog;

/** What a tool execution gets from its agent. */
export interface ToolExecutionHost {
	readonly platform: Platform;
	readonly extensions: ExtensionRegistry | undefined;
	/** AgentOptions.toolScheduling, as given (an implementation validates what it supports). */
	readonly scheduling: ToolScheduling | undefined;
	/** AgentOptions.preflightLock, as given (absent: the implementation's own). */
	readonly preflightLock: PreflightLock | undefined;
	/**
	 * The context a tool's execute receives: `ctx` plus executeTool/tools bound to this call. P121: given
	 * the tool, tasks it registers through ctx.tasks belong to the extension that registered it.
	 */
	toolContext(
		ctx: ExtensionContext,
		toolCallId: string,
		signal: TauAbortSignal | undefined,
		tool?: Tool,
	): ExtensionToolContext;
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
