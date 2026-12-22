// The agent's side of the session log (P88 split it out of agent.ts). The log is the only source of
// model context (P22): every write is an append through one writer queue, `messages` is the active
// path's projection, refreshed after each write (in place when the log only grew, P42b), and the
// read-only session view extensions get is built over it (pi ReadonlySessionManager,
// _refreshFinalizedContext, _entryIdsByMessage). P113: it implements every member of AgentLog
// (agent-parts.ts); the writer queue and the recorder are its own and no part of that contract.
import { missingToolResults } from "./agent-log.ts";
import { TauError, toError } from "./errors.ts";
import type { ReadonlySessionManager } from "./extensions.ts";
import { type AgentMessage, combineUsage, emptyUsage, type Usage } from "./messages.ts";
import type { LeafMove, LeafMoveResult, LeafMoveState } from "./navigation.ts";
import type { Platform, TauAbortSignal } from "./platform.ts";
import {
	buildContextEntries,
	buildSessionProjection,
	getCurrentSystemMessage,
	type ProjectedEntry,
	type SessionProjection,
	sessionEntryToContextMessages,
	sumSessionUsage,
} from "./projection.ts";
import {
	type CompactionResult,
	type ContextEditableContent,
	InMemorySessionStore,
	type SessionEntry,
	type SessionEntryDraft,
	type SessionMetadata,
	SessionRecorder,
} from "./session.ts";
import { uuidv7 } from "./uuid.ts";

type RefreshKind = "initial" | "branch" | "entries";

export interface SessionCoordinatorOptions {
	/** The host's session; absent = a private InMemorySessionStore, so there is one code path. */
	session: SessionRecorder | undefined;
	/** Normalized seed messages: logged into a private store, or the view until a host's session loads. */
	seed: readonly AgentMessage[];
	platform: Platform;
	/**
	 * A refresh reloaded the branch (the initial load, a move): restore the tools it recorded. A log
	 * calls it once `activePath` holds the loaded branch: any time after the factory returned, or inside
	 * the factory (P113) — the agent then restores as soon as it has the log the factory returns.
	 */
	onBranchLoaded(initial: boolean): void;
	/** P124: a background write failed while flushWrites() still has an earlier failure to rethrow: said here, not lost. */
	onWriteError?(error: Error): void;
}

export class SessionCoordinator {
	readonly session: SessionRecorder;
	private readonly onBranchLoaded: (initial: boolean) => void;
	private readonly onWriteError: ((error: Error) => void) | undefined;
	/**
	 * Projection of the session log (frozen; replaced after every write). Only this class
	 * writes it; the kernel-bug drills in transcript.test.ts and incremental-projection.test.ts forge it (and
	 * `activeProjection`) on the coordinator to prove verifyTranscript catches a divergence.
	 */
	private projection: readonly AgentMessage[];
	/** The active path's projection as of the last refresh (for sync estimates). */
	private activeProjection: SessionProjection = { entries: [], messages: [] };
	/** Source entry of each projected message (pi _entryIdsByMessage). */
	private entryIds = new WeakMap<AgentMessage, string>();
	/** The active path as of the last refresh. */
	private path: readonly SessionEntry[] = [];
	/** Session-wide billed usage as of the last refresh (sumSessionUsage). */
	private usage: Usage = emptyUsage();
	/** Every entry and the store metadata as of the last refresh (backs sessionManager()). */
	private allEntries: readonly SessionEntry[] = [];
	private entriesById = new Map<string, SessionEntry>();
	private sessionMetadata: SessionMetadata | undefined;
	/** The latest session_info entry, on any branch (P122: the name does not depend on what the store keeps in its metadata). */
	private info: Extract<SessionEntry, { type: "session_info" }> | undefined;
	private readonlySessionManager: ReadonlySessionManager | undefined;
	/**
	 * The single writer: every log append (and the projection refresh after it) runs here in
	 * order. Sync extension actions enqueue without awaiting; their failure is held in
	 * `writeFailure` and rethrown at the next flushWrites().
	 */
	private writes: Promise<unknown> = Promise.resolve();
	private writeFailure: Error | undefined;
	private pendingRefresh: RefreshKind | undefined;
	private readonly messageJsonCache = new WeakMap<object, string>();
	/** P121: the first load (the host's session read, or the seed written to the private one); backs ready(). */
	private readonly loaded: Promise<unknown> = Promise.resolve();

	constructor(options: SessionCoordinatorOptions) {
		this.onBranchLoaded = options.onBranchLoaded;
		this.onWriteError = (error) => options.onWriteError?.(error);
		const seed = options.seed;
		this.projection = Object.freeze([...seed]);
		if (options.session) {
			this.session = options.session;
			// Not a background write: the next flush or write reads again, and that read's failure is the one that counts.
			this.loaded = this.enqueueWrite(() => this.refresh("initial"));
			this.loaded.catch(() => undefined);
			return;
		}
		const store = new InMemorySessionStore(
			{ id: uuidv7(options.platform.randomBytes), cwd: "/", timestamp: new Date().toISOString() },
			options.platform.randomBytes,
		);
		this.session = SessionRecorder.attach(store, null);
		if (seed.length > 0) {
			this.loaded = this.enqueueWrite(async () => {
				for (const message of seed) await this.session.recordMessage(message);
				await this.refresh("initial");
			});
			this.background(this.loaded);
		}
	}

	/** The model-visible conversation: the log's projection (read-only; P22). */
	get messages(): readonly AgentMessage[] {
		return this.projection;
	}

	/** The branch's entries as of the last refresh. */
	get activePath(): readonly SessionEntry[] {
		return this.path;
	}

	get sessionUsage(): Usage {
		return this.usage;
	}

	/** Session entry id a projected message came from. */
	entryIdOf(message: AgentMessage): string | undefined {
		return this.entryIds.get(message);
	}

	/** Run a log write after every earlier one; its failure goes to the caller. */
	private enqueueWrite<T>(write: () => Promise<T>): Promise<T> {
		const run = this.writes.then(async () => {
			if (this.pendingRefresh) await this.refresh(this.pendingRefresh);
			return write();
		});
		this.writes = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/** Adopt a write nobody awaits (sync extension actions); a failure surfaces at the next flushWrites(). */
	background(write: Promise<unknown>): void {
		write.catch((error: unknown) => {
			if (this.writeFailure) this.onWriteError?.(toError(error));
			else this.writeFailure = toError(error);
		});
	}

	/**
	 * P121 (ReadonlySessionManager.ready): once the first load is done, the session's id. A load that
	 * failed is tried again here (as the next write would), and its failure rejects. The private
	 * store's id is known from the start, though getSessionId() reads it only after a write.
	 */
	async ready(): Promise<{ id: string }> {
		await this.loaded.catch(() => undefined);
		if (this.pendingRefresh === "initial") await this.enqueueWrite(async () => undefined);
		const { id } = this.sessionMetadata ?? (await this.session.store.getMetadata());
		if (!id) throw new TauError("no_session", "The session store reports an empty session id");
		return { id };
	}

	/** Wait for every queued write; rethrow a background write's failure. */
	async flushWrites(): Promise<void> {
		await this.writes;
		const failure = this.writeFailure;
		if (failure) {
			this.writeFailure = undefined;
			throw failure;
		}
		if (this.pendingRefresh) await this.enqueueWrite(async () => undefined);
	}

	/** Retry only the read after a failed refresh. The write is already durable. */
	private async refresh(kind: RefreshKind = "entries"): Promise<void> {
		this.pendingRefresh = kind;
		await this.reloadProjection();
		if (kind !== "entries") this.onBranchLoaded(kind === "initial");
		this.pendingRefresh = undefined;
	}

	/** Log a message after every queued write and refresh the projection; returns its entry id. */
	record(message: AgentMessage, onRecorded?: () => void): Promise<string> {
		return this.enqueueWrite(async () => {
			const entry = await this.session.recordMessage(message);
			onRecorded?.();
			await this.refresh();
			return entry.id;
		});
	}

	/** Append an entry draft (custom, label, name, model or thinking change, usage) in the writer and refresh. */
	appendEntry(draft: SessionEntryDraft): Promise<void> {
		return this.enqueueWrite(async () => {
			await this.session.append(draft);
			await this.refresh();
		});
	}

	/** Rebuild `messages` from the log's active path (pi _refreshFinalizedContext). */
	private async reloadProjection(): Promise<void> {
		const entries = await this.session.store.getEntries();
		if (this.appendInPlace(entries)) {
			this.sessionMetadata = await this.session.store.getMetadata();
			return;
		}
		const path = await this.session.store.getPathToRoot(this.session.currentLeafId);
		const projection = buildSessionProjection(path);
		const entryIds = new WeakMap<AgentMessage, string>();
		for (const entry of projection.entries) {
			for (const message of entry.messages) entryIds.set(message, entry.sourceEntry.id);
		}
		this.entryIds = entryIds;
		this.path = path;
		this.activeProjection = projection;
		this.projection = Object.freeze(projection.messages);
		this.allEntries = entries;
		this.info = undefined;
		this.noteInfo(entries);
		this.entriesById = new Map(entries.map((entry) => [entry.id, entry]));
		this.usage = sumSessionUsage(entries);
		this.sessionMetadata = await this.session.store.getMetadata();
	}

	private noteInfo(entries: readonly SessionEntry[]): void {
		for (const entry of entries) if (entry.type === "session_info") this.info = entry;
	}

	/**
	 * P42b (tech debt #17): when the log only grew by entries that continue the active path
	 * (the usual write), extend the path, projection, entry index and usage in place instead
	 * of rebuilding them. A compaction or context edit (they change earlier context), a move
	 * (the new entries do not hang under the old leaf) or anything else falls back to the full
	 * rebuild. Returns whether it applied.
	 */
	private appendInPlace(entries: readonly SessionEntry[]): boolean {
		const previous = this.allEntries;
		const path = this.path;
		const projection = this.activeProjection;
		if (previous.length === 0 || entries.length <= previous.length) return false;
		// The same log, grown at its end (a session switch replaces the store, and its entries).
		if (entries[previous.length - 1] !== previous[previous.length - 1]) return false;
		const added = entries.slice(previous.length);
		let parentId = path.length > 0 ? path[path.length - 1].id : null;
		for (const entry of added) {
			if (entry.type === "compaction" || entry.type === "context_edit" || entry.parentId !== parentId) return false;
			parentId = entry.id;
		}
		if (parentId !== this.session.currentLeafId) return false;
		const projected = added.map(
			(sourceEntry): ProjectedEntry => ({
				sourceEntry,
				messages: sessionEntryToContextMessages(sourceEntry),
			}),
		);
		const messages = projected.flatMap((entry) => entry.messages);
		for (const entry of projected) {
			for (const message of entry.messages) this.entryIds.set(message, entry.sourceEntry.id);
		}
		this.path = [...path, ...added];
		this.activeProjection = {
			entries: [...projection.entries, ...projected],
			messages: [...projection.messages, ...messages],
		};
		this.projection = Object.freeze(this.activeProjection.messages);
		this.allEntries = entries;
		this.noteInfo(added);
		for (const entry of added) this.entriesById.set(entry.id, entry);
		this.usage = combineUsage(this.usage, sumSessionUsage(added));
		return true;
	}

	/**
	 * The verifyTranscript check: the projection rebuilt from the logged path equals
	 * `messages`. Logged entries are deep-frozen (P22), so the messages they hold are the very
	 * objects the projection uses: those compare by identity; a message a projection derives
	 * anew (a summary, an edited one) compares by its JSON, worked out once per object (P42b:
	 * this used to serialize the whole log on every request).
	 */
	assertTranscriptMatchesLog(): Promise<void> {
		// In turn with the writes: one that landed between this read and the comparison would look like a divergence.
		return this.enqueueWrite(() => this.checkTranscript());
	}

	private async checkTranscript(): Promise<void> {
		const path = await this.session.store.getPathToRoot(this.session.currentLeafId);
		const expected = buildSessionProjection(path).messages;
		const actual = this.messages;
		const same =
			expected.length === actual.length &&
			expected.every(
				(message, index) => message === actual[index] || this.messageJson(message) === this.messageJson(actual[index]),
			);
		if (!same) {
			throw new TauError(
				"invalid_state",
				"Model context diverged from the session log: the request would contain something the log does not (kernel bug)",
			);
		}
	}

	/** A message's JSON, once per message object (they do not change once made). */
	private messageJson(message: AgentMessage): string {
		let json = this.messageJsonCache.get(message);
		if (json === undefined) {
			json = JSON.stringify(message);
			this.messageJsonCache.set(message, json);
		}
		return json;
	}

	/**
	 * The read-only session view handed to extensions as ctx.sessionManager (pi ReadonlySessionManager).
	 * P124: all of it as of the last refresh, the leaf included — the recorder's leaf is ahead of the
	 * entries while a write is refreshing or after its read failed.
	 */
	sessionManager(): ReadonlySessionManager {
		if (this.readonlySessionManager) return this.readonlySessionManager;
		const leaf = () => this.path.at(-1);
		const branch = (fromId: string | null): SessionEntry[] => {
			const path: SessionEntry[] = [];
			let id = fromId;
			while (id !== null) {
				const entry = this.entriesById.get(id);
				if (!entry) break;
				path.push(entry);
				id = entry.parentId;
			}
			return path.reverse();
		};
		this.readonlySessionManager = {
			getCwd: () => this.sessionMetadata?.cwd ?? "",
			getSessionId: () => this.sessionMetadata?.id ?? "",
			ready: () => this.ready(),
			getSessionFile: () => this.sessionMetadata?.filePath,
			getSessionName: () => (this.info ? this.info.name : this.sessionMetadata?.name),
			getLeafId: () => leaf()?.id ?? null,
			getLeafEntry: leaf,
			getEntry: (id) => this.entriesById.get(id),
			getLabel: (id) => {
				let label: string | undefined;
				for (const entry of this.allEntries) if (entry.type === "label" && entry.targetId === id) label = entry.label;
				return label;
			},
			getBranch: (fromId) => branch(fromId ?? leaf()?.id ?? null),
			getEntries: () => [...this.allEntries],
			buildContextEntries: () => buildContextEntries(this.path),
			buildSessionProjection: () => this.activeProjection,
		};
		return this.readonlySessionManager;
	}

	/**
	 * Only the final batch on this branch can be interrupted (P85). Use the raw log so
	 * context edits hiding a result never cause it to be written a second time.
	 */
	async recoverInterruptedBatch(): Promise<void> {
		await this.flushWrites();
		for (const message of missingToolResults(this.branchTail())) await this.record(message);
	}

	/**
	 * The branch's messages in context, from its end back to the last branch summary. P124: past a
	 * compaction, which may have kept the interrupted turn. Not past a summary: a result written now
	 * would come after it, no longer right behind its call, and channels answer that call themselves.
	 */
	private *branchTail(): Generator<AgentMessage> {
		for (const entry of buildContextEntries(this.path).reverse()) {
			if (entry.type === "branch_summary") return;
			if (entry.type === "message") yield entry.message;
		}
	}

	/**
	 * Agent.moveLeaf's work, inside the operation the agent holds (P78; abort cancels through `signal`).
	 * P113: the log's own, so the recorder and the writer stay inside it (navigation.ts has the types).
	 */
	async moveLeaf(
		plan: (state: LeafMoveState) => LeafMove | undefined | Promise<LeafMove | undefined>,
		signal: TauAbortSignal,
	): Promise<LeafMoveResult> {
		await this.flushWrites();
		const session = this.session;
		const store = session.store;
		const oldLeafId = await store.getLeafId();
		const move = await plan({ oldLeafId, signal, store });
		if (!move || signal.aborted) return { moved: false, oldLeafId, newLeafId: oldLeafId };
		let moved = false;
		const summaryEntry = await this.enqueueWrite(async () => {
			// P113: cancelled while this waited for the writer — the leaf stays where it is.
			if (signal.aborted) return undefined;
			moved = true;
			let entry: SessionEntry | undefined;
			const before = session.currentLeafId;
			try {
				entry = await session.moveTo(move.leafId, move.branchSummary);
				const labelled = move.label?.entryId ?? entry?.id;
				if (move.label && labelled) await session.appendLabel(labelled, move.label.text);
			} catch (error) {
				// A leaf move is persistent even if a later summary or label failed.
				// Preserve the write error. A failed refresh is retried at the next flush.
				if (session.currentLeafId !== before) await this.refresh("branch").catch(() => undefined);
				throw error;
			}
			await this.refresh("branch");
			return entry;
		});
		if (!moved) return { moved: false, oldLeafId, newLeafId: oldLeafId };
		const newLeafId = await store.getLeafId();
		return { moved: true, oldLeafId, newLeafId, ...(summaryEntry ? { summaryEntry } : {}) };
	}

	/** A `compaction` entry on the current branch, checkpointing the current system message (P74, D74). */
	appendCompaction(result: CompactionResult & { fromHook?: boolean }): Promise<SessionEntry> {
		return this.enqueueWrite(async () => {
			const path = await this.session.store.getPathToRoot(this.session.currentLeafId);
			if (!path.some((entry) => entry.id === result.firstKeptEntryId)) {
				throw new TauError("invalid_state", `firstKeptEntryId ${result.firstKeptEntryId} is not on the current branch`);
			}
			const systemMessage = getCurrentSystemMessage(this.messages);
			const { fromHook, ...content } = result;
			const entry = await this.session.recordCompaction({
				...content,
				fromHook: fromHook || undefined,
				...(systemMessage ? { systemMessage } : {}),
			});
			await this.refresh();
			return entry;
		});
	}

	/** A `context_edit` entry (P74, D74): null omits the target from context, a replacement changes its content. */
	appendContextEdit(targetId: string, replacement: { content: ContextEditableContent } | null): Promise<SessionEntry> {
		return this.enqueueWrite(async () => {
			const entry = await this.session.appendContextEdit(targetId, replacement);
			await this.refresh();
			return entry;
		});
	}
}

/** The standard session log (P97: AgentParts.session); one per agent, over its own or the host's recorder. */
export function createSessionLog(options: SessionCoordinatorOptions): SessionCoordinator {
	return new SessionCoordinator(options);
}
