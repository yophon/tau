import { SessionError, TauError } from "./errors.ts";
import type {
	AgentMessage,
	AssistantMessage,
	CustomMessage,
	ImageContent,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "./messages.ts";
import type { Platform } from "./platform.ts";
import { buildSessionProjection } from "./projection.ts";
import { uuidv7 } from "./uuid.ts";

/**
 * Session entries: a tree linked via id/parentId, in the shapes of pi's v3
 * session format (coding-agent/docs/session-format.md, pi 1.2.0) plus tau's
 * `leaf` entries. The kernel keeps one SessionStore per agent: the in-memory
 * store, recording and restoring. Which sessions a place has and the JSONL files
 * they live in are the host's: @yophon/tau-sessions (P69, D69).
 */

export interface SessionEntryBase {
	id: string;
	parentId: string | null;
	timestamp: string;
}

/**
 * A `usage` entry to log (P73, Agent.appendUsage): what a request outside the conversation used.
 * Counted in session totals, never in context.
 */
export interface UsageEntryInput {
	/** Arbitrary usage category, e.g. "side_question". */
	kind: string;
	provider: string;
	model: string;
	usage: Usage;
	note?: string;
}

/**
 * What a `compaction` entry says (P74: Agent.appendCompaction):
 * the summary that replaces the history before `firstKeptEntryId` in future context.
 */
export interface CompactionResult {
	/** Summary text that replaces compacted history in future context. */
	summary: string;
	/** Entry id where retained history starts; must be on the current branch. */
	firstKeptEntryId: string;
	/** Estimated context tokens before compaction. */
	tokensBefore: number;
	/** Usage of the summarization call(s) (pi 0.81.0). */
	usage?: Usage;
	details?: unknown;
}

/** Content an append-only context edit may replace without changing message metadata (pi). */
export type ContextEditableContent =
	| UserMessage["content"]
	| AssistantMessage["content"]
	| ToolResultMessage["content"]
	| CustomMessage["content"];

export type SessionEntry =
	| (SessionEntryBase & { type: "message"; message: AgentMessage })
	| (SessionEntryBase & { type: "custom"; customType: string; data: unknown })
	| (SessionEntryBase & { type: "thinking_level_change"; thinkingLevel: string })
	| (SessionEntryBase & { type: "model_change"; provider: string; modelId: string })
	| (SessionEntryBase & {
			type: "usage";
			/** Arbitrary usage category, e.g. "cache_warm". Counted in session totals, never in context. */
			kind: string;
			provider: string;
			model: string;
			usage: Usage;
			note?: string;
	  })
	| (SessionEntryBase & {
			type: "context_edit";
			targetId: string;
			/** Null omits the target from model context; a value replaces only its content. */
			replacement: { content: ContextEditableContent } | null;
	  })
	| (SessionEntryBase & { type: "label"; targetId: string; label: string | undefined })
	| (SessionEntryBase & {
			type: "custom_message";
			customType: string;
			content: string | (TextContent | ImageContent)[];
			display: boolean;
			details?: unknown;
	  })
	| (SessionEntryBase & { type: "session_info"; name?: string })
	| (SessionEntryBase & {
			type: "compaction";
			summary: string;
			firstKeptEntryId: string;
			tokensBefore: number;
			details?: unknown;
			/** Usage of the summarization call(s). */
			usage?: Usage;
			fromHook?: boolean;
			/** Complete prompt and tool state at this boundary; replaces the system messages it summarizes. */
			systemMessage?: SystemMessage;
	  })
	| (SessionEntryBase & {
			type: "branch_summary";
			/** Old leaf of the abandoned branch (see SessionRecorder.moveTo for the pi deviation). */
			fromId: string;
			summary: string;
			details?: unknown;
			usage?: Usage;
			fromHook?: boolean;
	  })
	| (SessionEntryBase & { type: "leaf"; leafId: string | null });

/** Omit that distributes over unions (plain Omit collapses SessionEntry to its common fields). */
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/** A session entry before the recorder assigns id, parentId and timestamp. */
export type SessionEntryDraft = DistributiveOmit<SessionEntry, "id" | "parentId" | "timestamp">;

export interface SessionMetadata {
	id: string;
	cwd: string;
	timestamp: string;
	/** Last activity: the newest entry's timestamp (the header's when empty). --continue sorts by it. */
	modified?: string;
	filePath?: string;
	name?: string;
	/** Fork lineage: source file path (JSONL) or source session id (in-memory). */
	parentSession?: string;
	/** Text of the first user message, at most 500 characters (pi SessionInfo.firstMessage); absent when there is none. */
	firstMessage?: string;
	/**
	 * `message` entries in the log (pi SessionInfo.messageCount): user messages, replies, tool results and
	 * the system messages the agent records for its prompt and tools, on every branch. Not the number of
	 * messages in the conversation; extensions' custom messages are entries of another type and not counted.
	 */
	messageCount?: number;
}

/**
 * Mirrors pi's SessionStorage (harness/types.ts), minus find/label (P5). Entries are append-only and
 * the agent's projection shares their messages, so a store does not change an entry it handed out
 * (InMemorySessionStore deep-freezes them). A store that keeps them mutable stays correct, only slower:
 * every request then copies them (P109, message-copy.ts).
 *
 * Return the same object for an entry every time, from getEntry, getPathToRoot and getEntries alike:
 * the agent tells by identity that the log only grew and extends its view in place, and that a message
 * is the one it already checked. A store that makes new objects on each read stays correct too, and
 * has the whole conversation rebuilt after every write.
 */
export interface SessionStore {
	/**
	 * Read when the agent loads the session and after every write. `id` must not be empty. The session's
	 * name is not needed here: the agent takes it from the latest session_info entry, and `name` only
	 * counts while there is none.
	 */
	getMetadata(): Promise<SessionMetadata>;
	/** The active leaf: the last entry appended, or where setLeafId moved it. Read when a recorder opens and by moveLeaf. */
	getLeafId(): Promise<string | null>;
	/** Move the active leaf (session tree navigation); the next entry hangs under it. */
	setLeafId(leafId: string | null): Promise<void>;
	/** An id no entry of this session has; called before each append. */
	createEntryId(): Promise<string>;
	/** Store one entry and make it the leaf; it is stored once this resolves. Calls come one at a time from one recorder. */
	appendEntry(entry: SessionEntry): Promise<void>;
	/** One entry by id; read before a move or a leaf entry, to check its target. */
	getEntry(id: string): Promise<SessionEntry | undefined>;
	/**
	 * The entries from the root to `leafId`, in order. Read when the session loads, after a move, a
	 * compaction or a context edit, and before every request (AgentOptions.verifyTranscript).
	 */
	getPathToRoot(leafId: string | null): Promise<SessionEntry[]>;
	/** Every entry of every branch, in append order. Read when the session loads and after every write. */
	getEntries(): Promise<SessionEntry[]>;
}

/**
 * Entry-id generation as in pi: 8 random hex digits (pi: randomUUID().slice(0, 8),
 * a v4 UUID), retried on collision, full UUID as the last resort. tau used to slice
 * a uuidv7, whose first 8 hex digits are the millisecond clock's high bits: every
 * entry after the first in a ~65 s window collided and fell back to a full UUID.
 */
function generateEntryId(randomBytes: Platform["randomBytes"], has: (id: string) => boolean): string {
	for (let i = 0; i < 100; i++) {
		const id = [...randomBytes(4)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
		if (!has(id)) return id;
	}
	return uuidv7(randomBytes);
}

/**
 * Shared tree state for both store implementations. The active leaf is the
 * last appended non-leaf entry unless an explicit leaf entry overrides it.
 */
/** Freeze a JSON value and everything inside it. */
function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) deepFreeze(child);
	}
	return value;
}

class EntryTree {
	readonly entries: SessionEntry[] = [];
	readonly byId = new Map<string, SessionEntry>();
	leafId: string | null = null;
	/** P42c: what getMetadata reports, kept as entries are added instead of scanned each time. */
	messageCount = 0;
	firstMessage: string | undefined;
	/** The latest session_info entry's name; `named` says whether there was one (a name can be cleared). */
	name: string | undefined;
	named = false;

	/**
	 * Entries are append-only and deep-frozen on the way in (P22): the agent's
	 * projection shares their message objects, so an in-place edit of a logged
	 * message throws instead of silently rewriting history.
	 */
	add(entry: SessionEntry): void {
		deepFreeze(entry);
		this.entries.push(entry);
		this.byId.set(entry.id, entry);
		if (entry.type === "leaf") this.leafId = entry.leafId;
		else this.leafId = entry.id;
		if (entry.type === "session_info") {
			this.name = entry.name;
			this.named = true;
		} else if (entry.type === "message") {
			this.messageCount++;
			if (this.firstMessage === undefined && entry.message.role === "user") {
				const text = contentLine(entry.message.content);
				if (text !== "") this.firstMessage = text.slice(0, 500);
			}
		}
	}

	/** messageCount and firstMessage, as messageSummary reported them. */
	summary(): { firstMessage?: string; messageCount: number } {
		return {
			...(this.firstMessage !== undefined ? { firstMessage: this.firstMessage } : {}),
			messageCount: this.messageCount,
		};
	}

	pathToRoot(leafId: string | null): SessionEntry[] {
		const path: SessionEntry[] = [];
		let currentId = leafId;
		while (currentId !== null) {
			if (path.length >= this.byId.size && this.byId.has(currentId)) {
				throw new SessionError("invalid_entry", `Cycle in session path: entry ${currentId} is its own ancestor`);
			}
			const entry = this.byId.get(currentId);
			if (!entry) throw new SessionError("invalid_entry", `Entry ${currentId} not found while walking to root`);
			path.push(entry);
			currentId = entry.parentId;
		}
		return path.reverse();
	}
}

export class InMemorySessionStore implements SessionStore {
	private readonly metadata: SessionMetadata;
	private readonly tree = new EntryTree();
	private readonly randomBytes: Platform["randomBytes"];

	constructor(metadata: SessionMetadata, randomBytes: Platform["randomBytes"]) {
		// P122: said here rather than as a TypeError when the first agent loads the session.
		if (!metadata || typeof randomBytes !== "function") {
			throw new TauError(
				"invalid_options",
				"InMemorySessionStore needs its metadata and randomBytes: new InMemorySessionStore({ id, cwd, timestamp }, platform.randomBytes)",
			);
		}
		this.metadata = metadata;
		this.randomBytes = randomBytes;
	}

	async getMetadata(): Promise<SessionMetadata> {
		return {
			...this.metadata,
			name: (this.tree.named ? this.tree.name : undefined) ?? this.metadata.name,
			...this.tree.summary(),
		};
	}

	async getLeafId(): Promise<string | null> {
		return this.tree.leafId;
	}

	async setLeafId(leafId: string | null): Promise<void> {
		this.tree.add({
			type: "leaf",
			id: generateEntryId(this.randomBytes, (id) => this.tree.byId.has(id)),
			parentId: null,
			timestamp: new Date().toISOString(),
			leafId,
		});
	}

	async createEntryId(): Promise<string> {
		return generateEntryId(this.randomBytes, (id) => this.tree.byId.has(id));
	}

	async appendEntry(entry: SessionEntry): Promise<void> {
		this.tree.add(entry);
	}

	async getEntry(id: string): Promise<SessionEntry | undefined> {
		return this.tree.byId.get(id);
	}

	async getPathToRoot(leafId: string | null): Promise<SessionEntry[]> {
		return this.tree.pathToRoot(leafId);
	}

	async getEntries(): Promise<SessionEntry[]> {
		return [...this.tree.entries];
	}
}

/** The latest session_info entry's name on a path. */
function lastSessionName(entries: readonly SessionEntry[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "session_info") return entry.name;
	}
	return undefined;
}

/**
 * A user message's text for the session list: its text parts joined, trimmed. @yophon/tau-sessions
 * keeps the same function for listing JSONL files without opening them (P69).
 */
function contentLine(content: string | readonly { type: string; text?: string }[]): string {
	return (
		typeof content === "string"
			? content
			: content
					.filter((part): part is { type: "text"; text: string } => part.type === "text")
					.map((part) => part.text)
					.join(" ")
	).trim();
}

// ---------------------------------------------------------------------------
// Recording and restoring conversations.
// ---------------------------------------------------------------------------

/**
 * Appends to a SessionStore, maintaining the parentId chain. Every entry is
 * JSON-cloned on the way in: the log holds exactly what a JSONL file would
 * replay, and later mutation of the caller's objects cannot reach it (P22).
 */
export class SessionRecorder {
	readonly store: SessionStore;
	private leafId: string | null;
	private writes: Promise<void> = Promise.resolve();

	private constructor(store: SessionStore, leafId: string | null) {
		this.store = store;
		this.leafId = leafId;
	}

	static async open(store: SessionStore): Promise<SessionRecorder> {
		return new SessionRecorder(store, await store.getLeafId());
	}

	/** Recorder over a store whose leaf is already known (a fresh store: null). */
	static attach(store: SessionStore, leafId: string | null): SessionRecorder {
		return new SessionRecorder(store, leafId);
	}

	get currentLeafId(): string | null {
		return this.leafId;
	}

	/** Reserve the parent, write and advance the leaf as one operation per recorder. */
	private enqueue<T>(write: () => Promise<T>): Promise<T> {
		const result = this.writes.then(write);
		this.writes = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	/** Append an entry at the current leaf and return it as stored. */
	append(draft: SessionEntryDraft): Promise<SessionEntry> {
		return this.enqueue(() => this.appendAtLeaf(draft));
	}

	private async appendAtLeaf(draft: SessionEntryDraft): Promise<SessionEntry> {
		if (draft.type === "leaf" && draft.leafId !== null && !(await this.store.getEntry(draft.leafId))) {
			throw new SessionError("not_found", `Entry ${draft.leafId} not found`);
		}
		const id = await this.store.createEntryId();
		const entry = JSON.parse(
			JSON.stringify({
				...draft,
				id,
				parentId: draft.type === "leaf" ? null : this.leafId,
				timestamp: new Date().toISOString(),
			}),
		) as SessionEntry;
		await this.store.appendEntry(entry);
		this.leafId = entry.type === "leaf" ? entry.leafId : id;
		return entry;
	}

	async recordCompaction(result: {
		summary: string;
		firstKeptEntryId: string;
		tokensBefore: number;
		details?: unknown;
		usage?: Usage;
		fromHook?: boolean;
		systemMessage?: SystemMessage;
	}): Promise<SessionEntry> {
		return this.append({ type: "compaction", ...result });
	}

	/** Record a message; custom messages become custom_message entries (pi). Returns the entry. */
	async recordMessage(message: AgentMessage): Promise<SessionEntry> {
		if (message.role === "custom") {
			return this.append({
				type: "custom_message",
				customType: message.customType,
				content: message.content,
				display: message.display,
				details: message.details,
			});
		}
		return this.append({ type: "message", message });
	}

	/** Omit (null) or replace the content of an entry in future context; the entry itself stays (pi 0.87.0). */
	async appendContextEdit(
		targetId: string,
		replacement: { content: ContextEditableContent } | null,
	): Promise<SessionEntry> {
		return this.append({ type: "context_edit", targetId, replacement });
	}

	/** Bookmark an entry; an undefined label clears it (pi LabelEntry). */
	async appendLabel(targetId: string, label: string | undefined): Promise<SessionEntry> {
		return this.append({ type: "label", targetId, label });
	}

	async appendCustom(customType: string, data: unknown): Promise<SessionEntry> {
		return this.append({ type: "custom", customType, data });
	}

	async setName(name: string): Promise<SessionEntry> {
		return this.append({ type: "session_info", name });
	}

	/**
	 * Move the active leaf to another entry (session-tree navigation),
	 * optionally recording a branch_summary of the abandoned branch at the new
	 * position. Mirrors pi's Session.moveTo. Deviation: pi's implementation
	 * writes fromId = destination id (redundant with parentId); tau records the
	 * abandoned branch's old leaf, matching pi's session-format.md ("Entry we
	 * branched from") whose example has fromId ≠ parentId.
	 */
	moveTo(
		entryId: string | null,
		summary?: { summary: string; details?: unknown; usage?: Usage; fromHook?: boolean },
	): Promise<SessionEntry | undefined> {
		return this.enqueue(async () => {
			if (entryId !== null && !(await this.store.getEntry(entryId))) {
				throw new SessionError("not_found", `Entry ${entryId} not found`);
			}
			const fromId = this.leafId ?? "root";
			await this.store.setLeafId(entryId);
			this.leafId = entryId;
			if (!summary) return undefined;
			return this.appendAtLeaf({
				type: "branch_summary",
				fromId,
				summary: summary.summary,
				details: summary.details,
				usage: summary.usage,
				fromHook: summary.fromHook,
			});
		});
	}
}

export interface RestoredSession {
	messages: AgentMessage[];
	name?: string;
}

/**
 * Model context of a path — the session projection (projection.ts, pi
 * buildSessionContext) — plus the session name from the full path.
 */
export function messagesFromPath(path: SessionEntry[]): RestoredSession {
	return { messages: buildSessionProjection(path).messages, name: lastSessionName(path) };
}

/** Rebuild conversation state from the store's active path (leaf → root). */
export async function restoreSession(store: SessionStore): Promise<RestoredSession> {
	return messagesFromPath(await store.getPathToRoot(await store.getLeafId()));
}
