// tau's coding tools (P68, D68): read, write, edit, apply_patch, grep, find, ls, bash, powershell
// and task_stop over the kernel's capability interfaces (FileSystem, Shell, BackgroundShell,
// ImageProcessor). The kernel runs whatever tools a host gives it and knows none of these by name;
// hosts take the whole set with createCodingTools or one tool at a time with its factory. P77a: the
// extension that shrinks the images any tool result carries (createToolResultImages).
// Pure ES: runs wherever the kernel runs.
export {
	type AppliedFile,
	applyChunks,
	applyPatch,
	changedFiles,
	PatchApplyError,
	type PatchChunk,
	type PatchHunk,
	PatchParseError,
	type PatchResult,
	parsePatch,
	patchTargets,
	seekSequence,
} from "./apply-patch.ts";
export {
	applyEdits,
	BASH_STRUCTURED_OUTPUT_MAX_BYTES,
	backgroundMovedText,
	backgroundStartedText,
	cleanReadPath,
	createApplyPatchTool,
	createBashTool,
	createCodingTools,
	createEditTool,
	createPowerShellTool,
	createReadTool,
	createTaskStopTool,
	createWriteTool,
	imageMimeType,
	limitOutputBytes,
	mutationQueueKey,
	NON_VISION_IMAGE_NOTE,
	type ReadContextUsage,
	type ReadToolOptions,
} from "./coding-tools.ts";
export { editDiff, type LocatedEdit } from "./edit-diff.ts";
export {
	createFindTool,
	createGrepTool,
	createLsTool,
	globMatcher,
	globToRegExp,
	parseGitignore,
} from "./search-tools.ts";
// P77a: tool results' images, shrunk before they are logged (moved from the kernel)
export { createToolResultImages, normalizeToolResultImages } from "./tool-result-images.ts";
