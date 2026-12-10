// pi's compaction policy (P67; P74, D74: the policy half of @yophon/tau-ext-compaction). A policy
// decides whether to compact, where to cut, what the summary says and the summary of a branch a
// navigation leaves; createCompaction() (control.ts) decides when, sends the summary requests and
// records the results. createCompactor() is pi's policy, the one createCompaction() uses by default.
import type { ChatTransport, CompactionResult, SessionEntry, TauAbortSignal, Usage } from "@yophon/tau-kernel";
import type { Complete } from "@yophon/tau-providers";
import { generateBranchSummary } from "./branch.ts";
import {
	type CompactionPreparation,
	type CompactionSettings,
	compactionSettingsForWindow,
	DEFAULT_COMPACTION_SETTINGS,
	prepareCompaction,
	runCompaction,
	shouldCompact,
} from "./compaction.ts";
import type { CompactionReason } from "./events.ts";
import type { ContextUsage } from "./usage.ts";

/** What a compaction hands the policy (was the kernel's CompactorRequest, P67). */
export interface CompactorRequest {
	reason: CompactionReason;
	customInstructions?: string;
	signal?: TauAbortSignal;
	/** Bound to this compaction: its signal and its retry events. */
	complete: Complete;
	/** The agent model's context window and output limit (AgentOptions.model). */
	contextWindow?: number;
	maxOutputTokens?: number;
}

/** What a branch summary hands the policy (after session_before_tree, when no handler supplied one). */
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
 * How the context is kept within the window (was the kernel's Compactor seam, P67): the policy
 * decides whether, where to cut and what to say; createCompaction() decides when and records what
 * comes back. `P` is the policy's own preparation, handed to session_before_compact handlers as it is.
 */
export interface Compactor<P = unknown> {
	/** Before each turn: compact now (reason "threshold")? Absent: only requested and overflow compactions. */
	shouldCompact?(usage: ContextUsage): boolean;
	/** Tokens a compaction keeps free at this window: Compaction.usage().reserveTokens (read's allow_large). */
	reserveTokens?(contextWindow: number): number;
	/** What to summarize on this path (root first); undefined = nothing to compact, and no event fires. */
	prepare(path: readonly SessionEntry[], options: { contextWindow?: number }): P | undefined;
	/** Summarize a preparation. Never writes: createCompaction() checks and records the result. */
	compact(preparation: P, request: CompactorRequest): Promise<CompactionResult>;
	/** The summary of the branch a navigation leaves. Absent: navigation moves without one. */
	summarizeBranch?(request: BranchSummaryRequest): Promise<{ summary: string; details?: unknown; usage?: Usage }>;
}

/** P53c (yo-agent's YO_COMPACT_MODEL): a separate model for summaries (compaction, turn prefixes, branch summaries). */
export interface SummaryModel {
	transport: ChatTransport;
	model: string;
	/** Its output cap, for the summary request's max_tokens (pi 1.4); absent: the reserve-based size. */
	maxOutputTokens?: number;
}

export interface CompactorOptions {
	/** Compaction thresholds (pi's compaction settings; P40c's settings file). Auto-compaction also needs the model's context window. */
	settings?: Partial<CompactionSettings>;
	/** pi's branchSummary.reserveTokens (P40c): tokens kept free when a branch is summarized; default the compaction's. */
	branchSummary?: { reserveTokens?: number };
	/** Summaries go to this model instead of the agent's (P53c). */
	summaryModel?: SummaryModel;
}

/**
 * pi's compaction policy: a threshold of the window minus reserveTokens, a cut that keeps
 * about keepRecentTokens, structured (iteratively updated) summaries with the files read and
 * changed, split turns, and branch summaries. Small windows scale both budgets down (tau).
 */
export function createCompactor(options: CompactorOptions = {}): Compactor<CompactionPreparation> {
	const settings: CompactionSettings = { ...DEFAULT_COMPACTION_SETTINGS, ...options.settings };
	const summaryModel = options.summaryModel;
	const forWindow = (contextWindow: number | undefined): CompactionSettings =>
		compactionSettingsForWindow(settings, contextWindow);
	// Summary requests go to the summary model when there is one, else the agent's model.
	const routed = (complete: Complete): Complete =>
		summaryModel
			? (request) => complete({ ...request, route: { transport: summaryModel.transport, model: summaryModel.model } })
			: complete;
	// The output cap for summary requests: the summary model's when there is one (P53c), else the agent model's.
	const summaryMaxTokens = (agentMaxOutputTokens: number | undefined): number | undefined =>
		summaryModel ? summaryModel.maxOutputTokens : agentMaxOutputTokens;
	return {
		shouldCompact(usage: ContextUsage): boolean {
			const window = usage.contextWindow;
			return window !== undefined && shouldCompact(usage.tokens, window, forWindow(window));
		},
		reserveTokens: (contextWindow) => forWindow(contextWindow).reserveTokens,
		prepare: (path, { contextWindow }) => prepareCompaction(path, forWindow(contextWindow)),
		compact: (preparation, request) =>
			runCompaction(
				routed(request.complete),
				preparation,
				request.customInstructions,
				summaryMaxTokens(request.maxOutputTokens),
			),
		async summarizeBranch(request) {
			const maxTokens = summaryMaxTokens(request.maxOutputTokens);
			const generated = await generateBranchSummary(routed(request.complete), [...request.entries], {
				...(request.customInstructions !== undefined ? { customInstructions: request.customInstructions } : {}),
				...(request.replaceInstructions !== undefined ? { replaceInstructions: request.replaceInstructions } : {}),
				contextWindow: request.contextWindow,
				...(maxTokens !== undefined ? { maxTokens } : {}),
				reserveTokens: options.branchSummary?.reserveTokens ?? forWindow(request.contextWindow).reserveTokens,
			});
			return {
				summary: generated.summary,
				details: { readFiles: generated.readFiles, modifiedFiles: generated.modifiedFiles },
				...(generated.usage ? { usage: generated.usage } : {}),
			};
		},
	};
}
