// Context compaction for tau (P67; P74, D74: entirely outside the kernel). createCompaction() is
// compaction under the agent's control flow: an extension that reads how full the context is before
// each turn, compacts, recovers from a context overflow, and defines the three compaction events;
// the host calls compact() for /compact, usage() for how full the context is and summarizer() for
// /tree's branch summaries (@yophon/tau-sessions' navigate). createCompactor() is the policy it uses by default: pi's
// compaction and branch summarization. createContextTools() (P87) is a separate opt-in extension:
// tools the model calls to inspect, prune, compact and recall its own tool outputs.
// createEditableContext() (P89) is another: the model edits the history its requests send as a
// working copy (a file or the host's store), the log untouched. Pure ES: runs wherever the kernel runs.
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
export {
	CONTEXT_EDIT_MARKER,
	type ContextTools,
	type ContextToolsOptions,
	createContextTools,
} from "./context-tools.ts";
export {
	type Compaction,
	type CompactionEvent,
	type CompactionOptions,
	createCompaction,
} from "./control.ts";
export { EDITABLE_SUMMARY_TYPE, type EditableBudget } from "./editable-budget.ts";
export {
	createEditableContext,
	type EditableContext,
	type EditableContextOptions,
} from "./editable-context.ts";
export { type ContextItem, editableNotes, parseItems, repairPairs } from "./editable-items.ts";
export type { EditableResultsOptions } from "./editable-results.ts";
export {
	checkpointPathFor,
	createFileStore,
	createMemoryStore,
	type EditableContextStore,
	serializeItems,
} from "./editable-store.ts";
export {
	type CompactionChannels,
	type CompactionReason,
	compactionChannels,
	compactionEvents,
	defineCompactionEvents,
	notifySessionCompact,
	notifySessionCompactFailed,
	runSessionBeforeCompact,
	type SessionBeforeCompactEvent,
	type SessionBeforeCompactResult,
	type SessionCompactEvent,
	type SessionCompactFailedEvent,
} from "./events.ts";
export {
	type BranchSummaryRequest,
	type Compactor,
	type CompactorOptions,
	type CompactorRequest,
	createCompactor,
	type SummaryModel,
} from "./policy.ts";
export {
	type ContextSource,
	type ContextUsage,
	contextUsage,
	estimateProjectedContextTokens,
} from "./usage.ts";
