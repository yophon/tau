// Session repositories (P69, D69): the sessions of one place, listed, created, opened, deleted and
// forked. Moved verbatim from the kernel's session.ts; the kernel itself only knows one
// SessionStore per agent and never used SessionRepo. Shapes mirror pi's SessionRepo (D13).
import {
	InMemorySessionStore,
	type Platform,
	type SessionEntry,
	SessionError,
	type SessionMetadata,
	type SessionStore,
	uuidv7,
} from "@yophon/tau-kernel";

/** Options for a new session: an id, and the session it continues from (pi newSession's parentSession, P37b /handoff). */
export interface CreateSessionOptions {
	id?: string;
	/** Source file path (JSONL) or source session id (in-memory), as fork() records it. */
	parentSession?: string;
}

/** Mirrors pi's SessionRepo. */
export interface SessionRepo {
	create(options?: CreateSessionOptions): Promise<SessionStore>;
	open(metadata: SessionMetadata): Promise<SessionStore>;
	list(): Promise<SessionMetadata[]>;
	delete(metadata: SessionMetadata): Promise<void>;
	/** Copy a session (or a prefix of it) into a new independent session. */
	fork(source: SessionMetadata, options?: ForkOptions): Promise<SessionStore>;
}

export interface ForkOptions {
	/** Fork point; omitted = copy the whole session including all branches. */
	entryId?: string;
	/** "at" includes the target entry; "before" (default) requires a user message and cuts above it. */
	position?: "before" | "at";
	id?: string;
}

/** Entries a fork copies, verbatim from pi's getEntriesToFork (session/repo-utils.ts). */
export async function getEntriesToFork(store: SessionStore, options: ForkOptions): Promise<SessionEntry[]> {
	if (!options.entryId) return store.getEntries();
	const target = await store.getEntry(options.entryId);
	if (!target) throw new SessionError("invalid_fork_target", `Entry ${options.entryId} not found`);
	let effectiveLeafId: string | null;
	if ((options.position ?? "before") === "at") {
		effectiveLeafId = target.id;
	} else {
		if (target.type !== "message" || target.message.role !== "user") {
			throw new SessionError("invalid_fork_target", `Entry ${options.entryId} is not a user message`);
		}
		effectiveLeafId = target.parentId;
	}
	return store.getPathToRoot(effectiveLeafId);
}

export class InMemorySessionRepo implements SessionRepo {
	private readonly platform: Platform;
	private readonly cwd: string;
	private readonly stores = new Map<string, InMemorySessionStore>();
	private readonly metadataById = new Map<string, SessionMetadata>();

	constructor(platform: Platform, cwd = "/") {
		this.platform = platform;
		this.cwd = cwd;
	}

	async create(options?: CreateSessionOptions): Promise<SessionStore> {
		const metadata: SessionMetadata = {
			id: options?.id ?? uuidv7(this.platform.randomBytes),
			cwd: this.cwd,
			timestamp: new Date().toISOString(),
			...(options?.parentSession ? { parentSession: options.parentSession } : {}),
		};
		const store = new InMemorySessionStore(metadata, this.platform.randomBytes);
		this.stores.set(metadata.id, store);
		this.metadataById.set(metadata.id, metadata);
		return store;
	}

	async open(metadata: SessionMetadata): Promise<SessionStore> {
		const store = this.stores.get(metadata.id);
		if (!store) throw new SessionError("not_found", `Session ${metadata.id} not found`);
		return store;
	}

	async list(): Promise<SessionMetadata[]> {
		return Promise.all([...this.stores.values()].map((store) => store.getMetadata()));
	}

	async delete(metadata: SessionMetadata): Promise<void> {
		this.stores.delete(metadata.id);
		this.metadataById.delete(metadata.id);
	}

	async fork(source: SessionMetadata, options?: ForkOptions): Promise<SessionStore> {
		const sourceStore = await this.open(source);
		const entries = await getEntriesToFork(sourceStore, options ?? {});
		const metadata: SessionMetadata = {
			id: options?.id ?? uuidv7(this.platform.randomBytes),
			cwd: this.cwd,
			timestamp: new Date().toISOString(),
			parentSession: source.id,
		};
		const store = new InMemorySessionStore(metadata, this.platform.randomBytes);
		for (const entry of entries) await store.appendEntry(entry);
		this.stores.set(metadata.id, store);
		this.metadataById.set(metadata.id, metadata);
		return store;
	}
}
