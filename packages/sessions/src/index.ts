// tau's session repositories (P69, D69): which sessions a place has and how they are kept in
// files. The kernel knows one SessionStore per agent (the entry format, InMemorySessionStore,
// SessionRecorder, restoreSession); listing, creating, opening, deleting and forking sessions, and
// the JSONL files they live in, are the host's and live here. Pure ES on the kernel's FileSystem
// capability: the CLI (Node) and the browser host (OPFS) share it.
//
// P78 (D78): /tree's navigation too (navigation.ts: createTreeNavigation, the branch summary's
// entries, the session_before_tree / session_tree events) — the kernel keeps Agent.moveLeaf.
export { JsonlSessionRepo, type SessionHeader, sessionDirSlug } from "./jsonl.ts";
export {
	type BranchSummarizer,
	type CollectEntriesResult,
	collectEntriesForBranchSummary,
	createTreeNavigation,
	editTarget,
	type NavigateOptions,
	type NavigateResult,
	type NavigationTarget,
	type SessionBeforeTreeEvent,
	type SessionBeforeTreeResult,
	type SessionTreeEvent,
	type TreeNavigation,
	type TreePreparation,
} from "./navigation.ts";
export {
	type CreateSessionOptions,
	type ForkOptions,
	getEntriesToFork,
	InMemorySessionRepo,
	type SessionRepo,
} from "./repo.ts";
