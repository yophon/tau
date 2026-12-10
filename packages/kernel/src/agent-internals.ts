// What the modules split out of agent.ts read from an Agent (P51; P50 split them out with one
// adapter each). Agent builds one object of getters and forwarding methods over its private state,
// so nothing here is part of Agent's public surface; each module takes a Pick of it.
import type { AgentEvent } from "./agent.ts";
import type { CompactionReason, Compactor, Complete } from "./compactor.ts";
import type { ExtensionContext, ExtensionRegistry } from "./extensions.ts";
import type { AgentMessage, ModelPricing, Usage } from "./messages.ts";
import type { Platform, TauAbortSignal } from "./platform.ts";
import type { ToolPolicy } from "./policy.ts";
import type { RetrySettings } from "./retry.ts";
import type { SessionEntry, SessionRecorder } from "./session.ts";
import type { Tool } from "./tools.ts";
import type { ModelInfo } from "./transport.ts";

/** Agent state and methods the split-out modules use, read live. */
export interface AgentInternals {
	/** The branch's entries: the transcript a restore reads. */
	readonly activePath: readonly SessionEntry[];
	/** Tools the agent was created with; extension tools override them by name (pi). */
	readonly baseTools: Tool[];
	/** P67: the compactor, if any. */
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
	enqueueWrite<T>(write: () => Promise<T>): Promise<T>;
	extensionContext(): ExtensionContext;
	readonly extensions: ExtensionRegistry | undefined;
	flushWrites(): Promise<void>;
	readonly messages: readonly AgentMessage[];
	/** What the host told the agent about its model (P70, AgentOptions.model; setModel replaces it). */
	readonly modelInfo: ModelInfo;
	readonly platform: Platform;
	/** For whole-tool deny rules (P37a). */
	readonly policy: ToolPolicy;
	priced(usage: Usage): Usage;
	pricingFor(model: string): ModelPricing | undefined;
	refresh(): Promise<void>;
	/** The tools the new branch's transcript recorded become active (pi). */
	restoreToolsFromTranscript(): void;
	readonly retrySettings: RetrySettings;
	readonly session: SessionRecorder;
}
