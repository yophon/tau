// The compactor seam (P67, D67): how an agent's context is kept within the window. The kernel
// keeps the mechanism — when to ask (before a turn, on request, after a context overflow), the
// run slot and abort, the events, the request channel, recording the result and how compaction
// and branch summary entries project. A compactor brings the policy: whether to compact, where
// to cut, what the summary says. @yophon/tau-ext-compaction's createCompactor() is pi's
// compaction and branch summarization. Shaped like ChatTransport and ToolPolicy: passed in
// AgentOptions, inherited by subagents; absent, the agent never compacts. pi's agent loop has
// no compaction either (pi-agent-core transformContext; compaction lives in its coding-agent
// session layer); tau keeps the timing and the events in the loop because compactions are
// logged (D27).
import type { ContextUsage } from "./context-usage.ts";
import type { Usage } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import type { SessionEntry } from "./session.ts";
import type { ChatTransport } from "./transport.ts";

/** What started a compaction; "overflow" = the context overflowed and the turn is retried after it (P40d, pi). */
export type CompactionReason = "manual" | "threshold" | "overflow";

export interface CompactionResult {
	/** Summary text that replaces compacted history in future context. */
	summary: string;
	/** Entry id where retained history starts; must be on the branch being compacted. */
	firstKeptEntryId: string;
	/** Estimated context tokens before compaction. */
	tokensBefore: number;
	/** Usage of the summarization call(s) (pi 0.81.0). */
	usage?: Usage;
	details?: unknown;
}

/** One request outside the conversation (summaries). Nothing is recorded or added to the context. */
export interface CompleteRequest {
	systemPrompt: string;
	prompt: string;
	maxTokens: number;
	/** Error text prefix: "<label> failed: …" ("Summarization", "Turn prefix summarization", "Branch summarization"). */
	label: string;
	/** Another model (a summary model): its transport and id, without the agent's thinking level. Absent: the agent's model. */
	route?: { transport: ChatTransport; model?: string };
}

/**
 * Runs one request. An agent's runs through its summary path (no prompt-cache write, the
 * provider header and event hooks, its thinking level unless routed elsewhere), retried under
 * its RetrySettings and reported as summarization_retry_* events of the operation in flight.
 * Throws TauError("aborted") on abort, TauError("compaction_failed") on a failed or truncated reply.
 */
export type Complete = (request: CompleteRequest) => Promise<{ text: string; usage: Usage }>;

/** What the kernel hands a compaction. */
export interface CompactorRequest {
	reason: CompactionReason;
	customInstructions?: string;
	signal?: TauAbortSignal;
	/** Bound to this compaction: its signal and its retry events. */
	complete: Complete;
	/** The agent model's context window and output limit (config). */
	contextWindow?: number;
	maxOutputTokens?: number;
}

/** What the kernel hands a branch summary (after session_before_tree, when no handler supplied one). */
export interface BranchSummaryRequest {
	/** The entries the navigation leaves behind, oldest first. */
	entries: readonly SessionEntry[];
	customInstructions?: string;
	replaceInstructions?: boolean;
	signal: TauAbortSignal;
	/** Bound to this navigation: its signal and its retry events. */
	complete: Complete;
	contextWindow?: number;
	maxOutputTokens?: number;
}

/**
 * How the agent's context is kept within the window. The kernel decides when to ask and records
 * what comes back; the compactor decides whether, where to cut and what to say. `P` is the
 * compactor's own preparation, handed to session_before_compact handlers as it is.
 */
export interface Compactor<P = unknown> {
	/** Before each turn: compact now (reason "threshold")? Absent: only manual and overflow compactions. */
	shouldCompact?(usage: ContextUsage): boolean;
	/** Tokens a compaction keeps free at this window: getContextUsage().reserveTokens (read's allow_large). */
	reserveTokens?(contextWindow: number): number;
	/** What to summarize on this path (root first); undefined = nothing to compact, and no event fires. */
	prepare(path: readonly SessionEntry[], options: { contextWindow?: number }): P | undefined;
	/** Summarize a preparation. Never writes: the kernel checks and records the result. */
	compact(preparation: P, request: CompactorRequest): Promise<CompactionResult>;
	/** The summary of the branch a navigation leaves. Absent: navigation moves without one. */
	summarizeBranch?(request: BranchSummaryRequest): Promise<{ summary: string; details?: unknown; usage?: Usage }>;
}
