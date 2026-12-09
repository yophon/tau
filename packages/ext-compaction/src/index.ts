// pi's context compaction and branch summarization as a compactor (P67, D67): the policy the
// kernel left out — whether to compact, where to cut, what the summary says, the summary of a
// branch a navigation leaves. The kernel keeps when to ask, the events and the write; hosts pass
// createCompactor() as AgentOptions.compactor. Pure ES: runs wherever the kernel runs.
import type { ChatTransport, Compactor, Complete, ContextUsage } from "@yophon/tau-kernel";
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

export {
	BRANCH_SUMMARY_MAX_TOKENS,
	BRANCH_SUMMARY_PREAMBLE,
	type BranchPreparation,
	type BranchSummaryDetails,
	type BranchSummaryResult,
	type GenerateBranchSummaryOptions,
	generateBranchSummary,
	prepareBranchEntries,
} from "./branch.ts";
export {
	type CompactionPreparation,
	type CompactionSettings,
	type CutPointResult,
	compactionSettingsForWindow,
	computeFileLists,
	DEFAULT_COMPACTION_SETTINGS,
	extractFileOpsFromMessage,
	type FileOperations,
	findCutPoint,
	findTurnStartIndex,
	formatFileOperations,
	generateSummary,
	generateSummaryWithUsage,
	prepareCompaction,
	runCompaction,
	SUMMARIZATION_SYSTEM_PROMPT,
	serializeConversation,
	shouldCompact,
} from "./compaction.ts";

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
 * pi's compaction as a compactor: a threshold of the window minus reserveTokens, a cut that keeps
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
