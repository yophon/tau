// The contract between an agent and its loop driver (P94; DSH dsh-agent / dsh-agent-loop split the
// contract from the concrete driver, pi agent-loop.ts keeps the explicit order). Types only: a driver
// module imports them without pulling in the standard loop (turn-loop.ts) or the default entry
// (agent.ts). The agent builds the ports once, in order — log and input state, the committer, tool
// execution with nested calls, then the driver — and picks the driver once, at construction (no
// registry, no switching). Each port is the smallest set of operations a driver needs; none is the
// Agent or one of its private parts. The run slot stays the agent's: a driver marks entering and
// leaving its loop, it never claims or releases the agent.
import type { AgentEvent, AgentOptions } from "./agent-core.ts";
import type { ActivityOutcome, ExtensionContext, ExtensionRegistry, ThinkingLevel } from "./extensions.ts";
import type { LoopCommitter } from "./loop-commit.ts";
import type { LoopInput } from "./loop-input.ts";
import type { ToolCall, UserContent } from "./messages.ts";
import type { QueueMode } from "./pending-queue.ts";
import type { TauAbortSignal } from "./platform.ts";
import type { SessionCoordinator } from "./session-coordinator.ts";
import type { ToolBatch } from "./tool-batch.ts";
import type { Tool, ToolExecutionMode } from "./tools.ts";
import type { ChatTransport } from "./transport.ts";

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

/** The run boundary: mark entering and leaving the loop (agent_settled follows), cancel the run. */
export interface LoopRunPort {
	enterLoop(): void;
	exitLoop(): void;
	/** Abort the operation in flight (a consumer stopped before a batch was recorded). */
	abort(): void;
}

/** The session: the current transcript (read-only), recovery, raw records (system declarations) and flushing. */
export type LoopSessionPort = Pick<
	SessionCoordinator,
	"messages" | "recoverInterruptedBatch" | "flushWrites" | "assertTranscriptMatchesLog" | "record" | "appendEntry"
>;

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

/** Tools: the loadout and request snapshot, batches through preflight, and nested-call cleanup. */
export interface LoopToolPort {
	/** Restored tools that did not register by the start of a run stop being pending. */
	clearPending(): void;
	computeLoadout(): { declared: Tool[]; hidden: Set<string> };
	activeTools(): Map<string, Tool>;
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
	/** Drop the nested-call records of an ended run. */
	clearNested(): void;
}

/** Hooks: the registry (absent = no extensions) and the context handlers get. */
export interface LoopHookPort {
	readonly extensions: ExtensionRegistry | undefined;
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

/** Builds an agent's loop once, when the agent is constructed. */
export type LoopFactory = (ports: LoopPorts, settings: TurnLoopSettings) => LoopDriver;
