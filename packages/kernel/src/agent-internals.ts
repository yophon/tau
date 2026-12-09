// What the modules split out of agent.ts read from an Agent (P51; P50 split them out with one
// adapter each). Agent builds one object of getters and forwarding methods over its private state,
// so nothing here is part of Agent's public surface; each module takes a Pick of it.
import type { Agent, AgentEvent, AgentOptions } from "./agent.ts";
import type { ImageProcessor } from "./capabilities.ts";
import type { CompactionReason, Compactor, Complete } from "./compactor.ts";
import type {
	ExtensionCapabilities,
	ExtensionContext,
	ExtensionRegistry,
	ThinkingLevel,
	UiCapability,
} from "./extensions.ts";
import type { AgentMessage, ModelPricing, Usage } from "./messages.ts";
import type { QueueMode } from "./pending-queue.ts";
import type { Platform, TauAbortSignal } from "./platform.ts";
import type { ApprovalRequest, ToolPolicy } from "./policy.ts";
import type { RetrySettings } from "./retry.ts";
import type { SessionEntry, SessionRecorder } from "./session.ts";
import type { PreflightLock } from "./tool-batch.ts";
import type { Tool, ToolExecutionMode } from "./tools.ts";
import type { ChatTransport, ModelInfo, TransportRequest } from "./transport.ts";

/** Agent state and methods the split-out modules use, read live. */
export interface AgentInternals {
	/** The branch's entries: the transcript a restore reads. */
	readonly activePath: readonly SessionEntry[];
	/** Tools the agent was created with; extension tools override them by name (pi). */
	readonly baseTools: Tool[];
	readonly capabilities: ExtensionCapabilities;
	/** P67: the compactor, if any (subagents inherit it). */
	readonly compactor: Compactor | undefined;
	/**
	 * The request channel handed to the compactor for one operation: the agent's summary path
	 * (or the request's route), the operation's signal, retries reported as summarization_retry_*.
	 */
	complete(
		source: { source: "compaction"; reason: CompactionReason } | { source: "branchSummary" },
		emit: ((event: AgentEvent) => void) | undefined,
		signal: TauAbortSignal | undefined,
	): Complete;
	createAgent(options: AgentOptions): Agent;
	readonly currentModel: string;
	readonly currentThinkingLevel: ThinkingLevel | undefined;
	/** Every registered tool of the parent (base, extension, MCP). */
	currentTools(): Map<string, Tool>;
	enqueueBackground(write: () => Promise<unknown>): void;
	enqueueWrite<T>(write: () => Promise<T>): Promise<T>;
	extensionContext(): ExtensionContext;
	readonly extensions: ExtensionRegistry | undefined;
	flushWrites(): Promise<void>;
	readonly followUpMode: QueueMode;
	readonly hiddenDeclarations: ReadonlySet<string>;
	readonly imageProcessor: ImageProcessor | undefined;
	readonly isProjectTrusted: (() => boolean) | undefined;
	/** The provider and api labels messages carry (P70: AgentOptions.model, else the transport, else "unknown"). */
	labels(): { provider: string; api: string };
	readonly maxTurnsPerPrompt: number;
	readonly messages: readonly AgentMessage[];
	/** What the host told the agent about its model (P70, AgentOptions.model; setModel replaces it). */
	readonly modelInfo: ModelInfo;
	readonly onApproval: ((request: ApprovalRequest) => Promise<boolean>) | undefined;
	readonly platform: Platform;
	/** For whole-tool deny rules (P37a). */
	readonly policy: ToolPolicy;
	readonly preflightLock: PreflightLock;
	priced(usage: Usage): Usage;
	readonly pricing: AgentOptions["pricing"];
	pricingFor(model: string): ModelPricing | undefined;
	providerEventHooks(
		ctx: ExtensionContext,
		model: string,
	): Pick<TransportRequest, "onPayload" | "onResponse" | "onStreamEvent"> | undefined;
	providerHeaders(ctx: ExtensionContext): Promise<Record<string, string | null> | undefined>;
	refresh(): Promise<void>;
	/** The tools the new branch's transcript recorded become active (pi). */
	restoreToolsFromTranscript(): void;
	readonly retrySettings: RetrySettings;
	readonly session: SessionRecorder;
	readonly steeringMode: QueueMode;
	readonly systemPrompt: string | undefined;
	readonly toolExecution: ToolExecutionMode;
	readonly transport: ChatTransport;
	readonly ui: UiCapability | undefined;
}
