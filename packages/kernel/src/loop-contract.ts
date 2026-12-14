// The contract between an agent and its loop driver (P94; DSH dsh-agent / dsh-agent-loop split the
// contract from the concrete driver, pi agent-loop.ts keeps the explicit order). Types only: a driver
// module imports them without pulling in the standard loop (turn-loop.ts) or the default entry
// (agent.ts). The agent builds the ports once, in order — log and input state, the committer, tool
// execution with nested calls, then the driver — and picks the driver once, at construction (no
// registry, no switching). Each port is the smallest set of operations a driver needs; none is the
// Agent or one of its private parts. The run slot stays the agent's: a driver marks entering and
// leaving its loop, it never claims or releases the agent.
// P100: public through @yophon/tau-kernel/compose. A driver is trusted host code (no sandbox), yet its
// ports stay narrow: tool declarations and an opaque per-request view instead of executable tools, the
// hook calls a loop makes instead of the registry, custom entries instead of the session recorder.
// P108: the hook port is narrow at run time too (bound methods, not the registry), and a factory may
// declare what its loop takes (LoopCapabilities): the agent refuses input the loop never consumes
// before it is queued, and declares no tools for a loop that runs none.
import type { AgentEvent, AgentOptions } from "./agent-core.ts";
import type { ActivityOutcome, ExtensionContext, ExtensionRegistry, ThinkingLevel } from "./extensions.ts";
import type { LoopCommitter } from "./loop-commit.ts";
import type { LoopInput } from "./loop-input.ts";
import type { ToolCall, UserContent } from "./messages.ts";
import type { QueueMode } from "./pending-queue.ts";
import type { TauAbortSignal } from "./platform.ts";
import type { SessionCoordinator } from "./session-coordinator.ts";
import type { ToolBatch } from "./tool-outcome.ts";
import type { ToolExecutionMode } from "./tools.ts";
import type { ChatTransport, ToolDefinition } from "./transport.ts";

/** A loop: what prompt() and resume() run while the agent's run lifecycle holds the agent. */
export interface LoopDriver {
	prompt(input: UserContent, signal: TauAbortSignal): AsyncGenerator<AgentEvent, ActivityOutcome | undefined>;
	resume(signal: TauAbortSignal): AsyncGenerator<AgentEvent, ActivityOutcome>;
}

/** The loop's fixed options (AgentOptions). */
export interface TurnLoopSettings {
	systemPrompt: string | undefined;
	maxTurnsPerPrompt: number;
	continueAfterLength: number;
	toolExecution: ToolExecutionMode;
	verifyTranscript: boolean;
	finishTurn: AgentOptions["finishTurn"];
	steeringMode: QueueMode;
	followUpMode: QueueMode;
}

/** Input and its queues: read and consume them; queueing is the agent's (steer, followUp, sendMessage). */
export type LoopInputPort = Pick<
	LoopInput,
	| "steering"
	| "followUp"
	| "hasQueuedMessages"
	| "hasPendingInputs"
	| "finishInputs"
	| "takeNextTurn"
	| "takeAfterTurn"
	| "hiddenDeclarations"
	| "setHiddenDeclarations"
>;

/**
 * The run boundary: mark entering and leaving the loop (agent_settled follows), cancel the run. P108:
 * enterLoop() outside a prompt or resume is a TauError("invalid_state"). A run that entered the loop
 * leaves it when the run ends, also when the driver threw or its consumer stopped before exitLoop(),
 * and settles once.
 */
export interface LoopRunPort {
	enterLoop(): void;
	exitLoop(): void;
	/** Abort the operation in flight (a consumer stopped before a batch was recorded). */
	abort(): void;
}

/** The session: the current transcript (read-only), recovery, raw records (system declarations) and flushing. */
export type LoopSessionPort = Pick<
	SessionCoordinator,
	"messages" | "recoverInterruptedBatch" | "flushWrites" | "assertTranscriptMatchesLog" | "record"
> & {
	/** Log a custom entry (a boundary handler's draft) in turn with the other writes (P100: not the recorder). */
	appendCustom(customType: string, data: unknown): Promise<void>;
};

/** Messages and tool results through the hooks into the log; shared with the tool batch runner. */
export type LoopCommitPort = Pick<
	LoopCommitter,
	"commitMessage" | "commitMessageWithId" | "commitReply" | "commitToolResult"
>;

/** The model of this agent, read live; a run keeps the transport it started with (P70). */
export interface LoopModelPort {
	readonly model: string;
	readonly transport: ChatTransport;
	readonly thinkingLevel: ThinkingLevel | undefined;
	/** The provider and api labels messages carry (P70). */
	labels(): { provider: string; api: string };
}

/**
 * The tools one request declares, fixed for that request's calls (P100): what a driver may know of
 * them. Opaque to the driver — only the port that made it can run calls against it.
 */
export interface RequestTools {
	has(name: string): boolean;
	executionMode(name: string): ToolExecutionMode | undefined;
}

/** Tools: the loadout to declare, the request view, batches through preflight, and nested-call cleanup. */
export interface LoopToolPort {
	/** Restored tools that did not register by the start of a run stop being pending. */
	clearPending(): void;
	/** Declarations of the active tools (no `execute`), and the names prepareLoadout hides from requests. */
	computeLoadout(): { declared: ToolDefinition[]; hidden: Set<string> };
	/** The tools the next request declares; a call it makes can only use these (pi). */
	requestTools(): RequestTools;
	runSequential(
		toolCalls: ToolCall[],
		tools: RequestTools,
		ctx: ExtensionContext,
		signal: TauAbortSignal | undefined,
		batch: ToolBatch,
	): AsyncGenerator<AgentEvent>;
	runParallel(
		toolCalls: ToolCall[],
		tools: RequestTools,
		ctx: ExtensionContext,
		signal: TauAbortSignal | undefined,
		batch: ToolBatch,
	): AsyncGenerator<AgentEvent>;
	/** Drop the nested-call records of an ended run. */
	clearNested(): void;
}

/** The registry methods a loop calls. */
type LoopHookName =
	| "runInput"
	| "runBeforeAgentStart"
	| "notifyAgentStart"
	| "notifyTurnStart"
	| "runContext"
	| "runPrepareRequest"
	| "notifyMessageStart"
	| "notifyMessageUpdate"
	| "runTurnEnd"
	| "runBeforeSettle"
	| "notifyAgentEnd"
	| "reportError";

/**
 * The hook calls a loop makes (P100). P108: also at run time — a frozen object of these methods bound
 * to the registry, never the registry itself, so a driver reaches none of its other members.
 */
export type LoopHooks = { readonly [K in LoopHookName]: ExtensionRegistry[K] };

/** Hooks: the loop's hook calls (absent = no extensions) and the context handlers get. */
export interface LoopHookPort {
	readonly extensions: LoopHooks | undefined;
	context(): ExtensionContext;
}

export interface LoopPorts {
	readonly input: LoopInputPort;
	readonly run: LoopRunPort;
	readonly session: LoopSessionPort;
	readonly commit: LoopCommitPort;
	readonly model: LoopModelPort;
	readonly tools: LoopToolPort;
	readonly hooks: LoopHookPort;
}

/**
 * What a loop takes and what its runs dispatch (P108), read once when an agent is built. The agent
 * refuses input the loop does not take with TauError("unsupported") before an input handler sees it
 * or a queue holds it, and declares no tools for a loop that runs none. A host's assembly checks
 * `events` against the events its extensions need. An omitted member declares nothing: that input
 * is queued and tools are declared as before P108.
 */
export interface LoopCapabilities {
	/**
	 * The extension events a run can dispatch: through the hooks, the commits (message_start,
	 * message_end), the tool batches it runs (the tool events, when the tool execution runs tools) and
	 * entering the loop (agent_settled). The standard loop lists every one of them.
	 */
	readonly events?: readonly string[];
	/** Whether the loop consumes steering; false refuses steer() and, while it runs, steering sendMessage/sendUserMessage. */
	readonly steering?: boolean;
	/** Whether the loop consumes follow-ups; false refuses followUp() and, while it runs, deliverAs "followUp". */
	readonly followUp?: boolean;
	/** Whether the loop runs tool batches; false declares no tools to the model and refuses AgentOptions.tools. */
	readonly tools?: boolean;
}

/** Builds an agent's loop once, when the agent is constructed; `capabilities` says what the loop takes (P108). */
export interface LoopFactory {
	(ports: LoopPorts, settings: TurnLoopSettings): LoopDriver;
	readonly capabilities?: LoopCapabilities;
}
