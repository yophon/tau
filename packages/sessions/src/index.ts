// tau's session repositories (P69, D69): which sessions a place has and how they are kept in
// files. The kernel knows one SessionStore per agent (the entry format, InMemorySessionStore,
// SessionRecorder, restoreSession); listing, creating, opening, deleting and forking sessions, and
// the JSONL files they live in, are the host's and live here. Pure ES on the kernel's FileSystem
// capability: the CLI (Node) and the browser host (OPFS) share it.
export { JsonlSessionRepo, type SessionHeader, sessionDirSlug } from "./jsonl.ts";
export {
	type CreateSessionOptions,
	type ForkOptions,
	getEntriesToFork,
	InMemorySessionRepo,
	type SessionRepo,
} from "./repo.ts";
