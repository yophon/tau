// JSONL session files (P69, D69): moved from the kernel's session.ts. Pure ES on the kernel's
// FileSystem capability, so the CLI (Node) and the browser host (OPFS) share it.
import {
	type FileSystem,
	InMemorySessionStore,
	type Platform,
	type SessionEntry,
	SessionError,
	type SessionMetadata,
	type SessionStore,
	toError,
	uuidv7,
} from "@yophon/tau-kernel";
import { type CreateSessionOptions, type ForkOptions, getEntriesToFork, type SessionRepo } from "./repo.ts";

/**
 * Session persistence in pi's v3 JSONL format (coding-agent/docs/
 * session-format.md): a header line followed by tree entries linked via
 * id/parentId. Entry shapes follow pi 1.2.0. tau reads every pi entry type it
 * knows (model_change and thinking_level_change are kept as chain links but
 * not produced until P23) and skips unknown ones. Compatibility is one-way
 * (D13 addendum ②): tau reads pi sessions; pi need not resume tau's, which may
 * contain tau's `leaf` entries.
 */

export interface SessionHeader {
	type: "session";
	version: 3;
	id: string;
	timestamp: string;
	cwd: string;
	parentSession?: string;
}

function parseHeaderLine(line: string, filePath: string): SessionHeader {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch (error) {
		throw new SessionError("invalid_session", `Invalid session file ${filePath}: bad header`, toError(error));
	}
	if (
		parsed === null ||
		typeof parsed !== "object" ||
		(parsed as Record<string, unknown>).type !== "session" ||
		(parsed as Record<string, unknown>).version !== 3
	) {
		throw new SessionError("invalid_session", `Invalid session file ${filePath}: first line is not a v3 header`);
	}
	const header = parsed as Record<string, unknown>;
	if (typeof header.id !== "string" || typeof header.timestamp !== "string" || typeof header.cwd !== "string") {
		throw new SessionError("invalid_session", `Invalid session file ${filePath}: header missing id/timestamp/cwd`);
	}
	// Validated above.
	return parsed as unknown as SessionHeader;
}

/** The entry type at the start of a line as tau and pi write them: `{"type":"message",…`. */
const LEADING_TYPE = /^\{"type":"([a-z_]+)"/;

/**
 * A session file's list entry without building its entry tree (P42c; pi buildSessionInfo also
 * reads the file line by line): the header, the latest name, the last entry's time, the message
 * count and the first user message, as JsonlSessionStore.getMetadata reports them. Lines that
 * start with their type are counted without parsing; names, the first user message, the last
 * line (a crash can leave it half written) and lines in another shape are parsed.
 */
async function readSessionMetadata(fs: FileSystem, filePath: string): Promise<SessionMetadata> {
	const text = await fs.readTextFile(filePath);
	const lines = text.split("\n");
	let first = 0;
	while (first < lines.length && lines[first] === "") first++;
	if (first >= lines.length) throw new SessionError("invalid_session", `Invalid session file ${filePath}: empty`);
	const header = parseHeaderLine(lines[first], filePath);
	let last = lines.length - 1;
	while (last > first && lines[last] === "") last--;
	let messageCount = 0;
	let firstMessage: string | undefined;
	let name: string | undefined;
	let modified: string | undefined;
	for (let i = first + 1; i <= last; i++) {
		const line = lines[i];
		if (line === "") continue;
		// A torn line from an earlier crash sits mid-file once a later append started after it (P85):
		// one that does not end its object is parsed (and skipped), as opening the session skips it.
		const leading = i < last && line.endsWith("}") ? LEADING_TYPE.exec(line)?.[1] : undefined;
		const needsEntry =
			leading === undefined || leading === "session_info" || (leading === "message" && firstMessage === undefined);
		const entry = needsEntry ? parseEntryLine(line, filePath, i + 1) : undefined;
		if (needsEntry && !entry) continue;
		const type = entry?.type ?? leading;
		if (type === "session_info" && entry?.type === "session_info") name = entry.name;
		if (type === "message") {
			messageCount++;
			if (firstMessage === undefined && entry?.type === "message" && entry.message.role === "user") {
				const text = contentLine(entry.message.content);
				if (text !== "") firstMessage = text.slice(0, 500);
			}
		}
		if (i === last && entry) modified = entry.timestamp;
		else if (i === last) modified = undefined;
	}
	if (modified === undefined) {
		// The last line did not parse (a crash mid-write): the latest whole entry's time.
		for (let i = last - 1; i > first && modified === undefined; i--) {
			if (lines[i] !== "") modified = parseEntryLine(lines[i], filePath, i + 1)?.timestamp;
		}
	}
	return {
		id: header.id,
		cwd: header.cwd,
		timestamp: header.timestamp,
		modified: modified ?? header.timestamp,
		filePath,
		name,
		parentSession: header.parentSession,
		...(firstMessage !== undefined ? { firstMessage } : {}),
		messageCount,
	};
}

/** Run `map` over `items`, at most `limit` at a time, keeping the order (pi mapWithConcurrency). */
async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	map: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const index = next++;
			results[index] = await map(items[index] as T);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
	return results;
}

/** A parent or leaf reference as the tree links them: an entry id, or null for the root. */
const isReference = (value: unknown): value is string | null => value === null || typeof value === "string";

/**
 * One entry line. Malformed JSON is skipped (pi parseSessionEntryLine): typically the half-written
 * last line of a crashed run, which stays in the file as a line of its own once the next append
 * starts on a fresh line. Skipping is safe because what it could break is checked afterwards: an
 * entry whose parent was on the skipped line fails the open when it is on the active path (P85).
 * A line that parses but cannot be a tree entry is structural corruption and fails (invalid_entry):
 * no id or timestamp, a parentId that is neither an id nor null, a message entry without a message,
 * a leaf entry without a leafId.
 */
function parseEntryLine(line: string, filePath: string, lineNumber: number): SessionEntry | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (parsed === null || typeof parsed !== "object") return undefined;
	const entry = parsed as Record<string, unknown>;
	// Entry types tau does not know (a newer pi) stay in the tree as opaque chain links:
	// skipping them would orphan their children. Projection and compaction ignore them.
	if (typeof entry.type !== "string") return undefined;
	const invalid = (what: string): SessionError =>
		new SessionError("invalid_entry", `Invalid session file ${filePath}: line ${lineNumber} ${what}`);
	if (typeof entry.id !== "string" || typeof entry.timestamp !== "string") throw invalid("is missing id/timestamp");
	if (!isReference(entry.parentId)) throw invalid("has no parentId (an entry id or null)");
	if (entry.type === "message") {
		const message = entry.message as Record<string, unknown> | null | undefined;
		if (message === null || typeof message !== "object" || typeof message.role !== "string") {
			throw invalid("is a message entry without a message");
		}
	}
	if (entry.type === "leaf" && !isReference(entry.leafId)) throw invalid("is a leaf entry without a leafId");
	// Validated above.
	return parsed as unknown as SessionEntry;
}

/**
 * A user message's text for the session list: its text parts joined, trimmed. The same as the
 * kernel's own (session.ts), which InMemorySessionStore uses for getMetadata().firstMessage: a
 * listed session and the opened one must report the same first message (test: sessions.test.ts).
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

/**
 * A session file. The entry tree (leaf, ids, deep freezing, the list summary) is the kernel's
 * InMemorySessionStore, wrapped (P69): this class only adds the file. Every entry is written to
 * the file first and then handed to the in-memory store, as the kernel's JSONL store did with its
 * tree before the move.
 */
class JsonlSessionStore implements SessionStore {
	private readonly fs: FileSystem;
	private readonly filePath: string;
	private readonly header: SessionHeader;
	private readonly entries: InMemorySessionStore;
	/** The newest entry's time (leaf entries included): getMetadata().modified. */
	private lastTimestamp: string | undefined;
	/**
	 * False for a fresh session until its first entry (P122; its first message before, which lost a
	 * name given ahead of it): a start-up that never prompts leaves no empty file behind for
	 * --continue to pick (pi 0.99.0, HF-16).
	 */
	private persisted: boolean;
	/** The file may lack a final newline (a crash or a failed write mid-line); the next append adds one (pi 0.84.4). */
	private missingNewline: boolean;

	constructor(
		fs: FileSystem,
		filePath: string,
		header: SessionHeader,
		randomBytes: Platform["randomBytes"],
		persisted = true,
		missingNewline = false,
	) {
		this.fs = fs;
		this.filePath = filePath;
		this.header = header;
		this.entries = new InMemorySessionStore(
			{ id: header.id, cwd: header.cwd, timestamp: header.timestamp },
			randomBytes,
		);
		this.persisted = persisted;
		this.missingNewline = missingNewline;
	}

	/** Take an entry read from the file (no write). A second entry with a taken id is corruption: which one a link means is unknowable. */
	async load(entry: SessionEntry, lineNumber?: number): Promise<void> {
		if (await this.entries.getEntry(entry.id)) {
			const where = lineNumber === undefined ? "" : ` (line ${lineNumber})`;
			throw new SessionError(
				"invalid_session",
				`Invalid session file ${this.filePath}: duplicate entry id ${entry.id}${where}`,
			);
		}
		await this.entries.appendEntry(entry);
		this.lastTimestamp = entry.timestamp;
	}

	/** Only the active path must be intact at open. Validate other branches on access. */
	async checkActivePath(): Promise<void> {
		try {
			await this.getPathToRoot(await this.getLeafId());
		} catch (error) {
			throw new SessionError(
				"invalid_session",
				`Invalid session file ${this.filePath}: ${toError(error).message}`,
				toError(error),
			);
		}
	}

	/** Appending under the verified current leaf is constant time. Check any other path before writing. */
	private async checkAppend(entry: SessionEntry): Promise<void> {
		if (await this.entries.getEntry(entry.id))
			throw new SessionError("invalid_entry", `Entry id ${entry.id} is already taken`);
		if (!isReference(entry.parentId)) throw new SessionError("invalid_entry", `Entry ${entry.id} has no parentId`);
		const current = await this.getLeafId();
		if (entry.parentId !== null && entry.parentId !== current) await this.getPathToRoot(entry.parentId);
		if (entry.type === "leaf") {
			if (!isReference(entry.leafId)) throw new SessionError("invalid_entry", `Leaf entry ${entry.id} has no leafId`);
			if (entry.leafId !== null && entry.leafId !== current) {
				if (!(await this.getEntry(entry.leafId)))
					throw new SessionError("not_found", `Entry ${entry.leafId} not found`);
				await this.getPathToRoot(entry.leafId);
			}
		}
	}

	async getMetadata(): Promise<SessionMetadata> {
		// No name was given to the in-memory store, so its name is the latest session_info's or undefined.
		const { name, firstMessage, messageCount } = await this.entries.getMetadata();
		return {
			id: this.header.id,
			cwd: this.header.cwd,
			timestamp: this.header.timestamp,
			modified: this.lastTimestamp ?? this.header.timestamp,
			filePath: this.filePath,
			name,
			parentSession: this.header.parentSession,
			...(firstMessage !== undefined ? { firstMessage } : {}),
			messageCount,
		};
	}

	async getLeafId(): Promise<string | null> {
		return this.entries.getLeafId();
	}

	async setLeafId(leafId: string | null): Promise<void> {
		const entry: SessionEntry = {
			type: "leaf",
			id: await this.entries.createEntryId(),
			parentId: null,
			timestamp: new Date().toISOString(),
			leafId,
		};
		await this.appendEntry(entry);
	}

	async createEntryId(): Promise<string> {
		return this.entries.createEntryId();
	}

	async appendEntry(entry: SessionEntry): Promise<void> {
		await this.checkAppend(entry);
		if (this.persisted) {
			const prefix = this.missingNewline ? "\n" : "";
			// Until the write succeeded the file may end in part of this line (a full disk): the next entry
			// then starts on a line of its own, instead of being lost together with what is left of this one.
			this.missingNewline = true;
			await this.fs.appendFile(this.filePath, `${prefix}${JSON.stringify(entry)}\n`);
			this.missingNewline = false;
		} else {
			await this.fs.writeTextFile(this.filePath, `${JSON.stringify(this.header)}\n${JSON.stringify(entry)}\n`);
			this.persisted = true;
		}
		await this.load(entry);
	}

	async getEntry(id: string): Promise<SessionEntry | undefined> {
		return this.entries.getEntry(id);
	}

	async getPathToRoot(leafId: string | null): Promise<SessionEntry[]> {
		return this.entries.getPathToRoot(leafId);
	}

	async getEntries(): Promise<SessionEntry[]> {
		return this.entries.getEntries();
	}
}

/** Session directory naming mirrors pi: `--<cwd with / replaced by ->--`. */
export function sessionDirSlug(cwd: string): string {
	// Windows drive paths use backslashes; keep both separators out of the slug so
	// the resulting directory name stays valid on every platform (a colon in a
	// Windows directory name is rejected by the filesystem).
	return `--${cwd.replaceAll("/", "-").replaceAll("\\", "-").replace(/^-+/, "").replaceAll(":", "")}--`;
}

export class JsonlSessionRepo implements SessionRepo {
	private readonly fs: FileSystem;
	private readonly platform: Platform;
	private readonly sessionsDir: string;
	private readonly cwd: string;

	/** sessionsDir is the per-cwd directory (host composes root + sessionDirSlug(cwd)). */
	constructor(fs: FileSystem, platform: Platform, sessionsDir: string, cwd: string) {
		this.fs = fs;
		this.platform = platform;
		this.sessionsDir = sessionsDir;
		this.cwd = cwd;
	}

	private async loadStore(filePath: string): Promise<JsonlSessionStore> {
		return this.parseStore(filePath, await this.fs.readTextFile(filePath));
	}

	/**
	 * The store a file's text describes, as if it lived at `filePath`. Opening only reads (P85): a
	 * torn last line stays until the first append starts after it on a fresh line. Fails on what
	 * would make the next turn continue a broken history: a duplicate id, an active path whose
	 * parent links are missing or circular (SessionError invalid_session), an entry line that is
	 * not an entry (invalid_entry).
	 */
	private async parseStore(filePath: string, text: string): Promise<JsonlSessionStore> {
		const lines = text.split("\n");
		let first = 0;
		while (first < lines.length && lines[first] === "") first++;
		if (first >= lines.length) throw new SessionError("invalid_session", `Invalid session file ${filePath}: empty`);
		const header = parseHeaderLine(lines[first], filePath);
		const store = new JsonlSessionStore(
			this.fs,
			filePath,
			header,
			this.platform.randomBytes,
			true,
			!text.endsWith("\n"),
		);
		for (let i = first + 1; i < lines.length; i++) {
			if (lines[i] === "") continue;
			const entry = parseEntryLine(lines[i], filePath, i + 1);
			if (entry) await store.load(entry, i + 1);
		}
		await store.checkActivePath();
		return store;
	}

	async create(options?: CreateSessionOptions): Promise<SessionStore> {
		const id = options?.id ?? uuidv7(this.platform.randomBytes);
		const timestamp = new Date().toISOString();
		const header: SessionHeader = {
			type: "session",
			version: 3,
			id,
			timestamp,
			cwd: this.cwd,
			...(options?.parentSession ? { parentSession: options.parentSession } : {}),
		};
		const fileName = `${timestamp.replaceAll(":", "-")}_${id}.jsonl`;
		const filePath = joinSessionPath(this.sessionsDir, fileName);
		return new JsonlSessionStore(this.fs, filePath, header, this.platform.randomBytes, false);
	}

	async open(metadata: SessionMetadata): Promise<SessionStore> {
		if (!metadata.filePath) throw new SessionError("not_found", `Session ${metadata.id} has no file path`);
		return this.loadStore(metadata.filePath);
	}

	async list(): Promise<SessionMetadata[]> {
		let files: { path: string; name: string }[];
		try {
			files = await this.fs.listDir(this.sessionsDir);
		} catch {
			return [];
		}
		// P42c (pi): ten files at a time, each read for its list entry only.
		const found = await mapWithConcurrency(
			files.filter((file) => file.name.endsWith(".jsonl")),
			10,
			async (file) => {
				try {
					return await readSessionMetadata(this.fs, file.path);
				} catch {
					// Unreadable session files are skipped in listings.
					return undefined;
				}
			},
		);
		const sessions = found.filter((meta): meta is SessionMetadata => meta !== undefined);
		// Most recently active first, as pi lists sessions (not by creation time).
		return sessions.sort((a, b) => (b.modified ?? b.timestamp).localeCompare(a.modified ?? a.timestamp));
	}

	async delete(metadata: SessionMetadata): Promise<void> {
		if (!metadata.filePath) throw new SessionError("not_found", `Session ${metadata.id} has no file path`);
		await this.fs.remove(metadata.filePath);
	}

	/**
	 * Copy a session file into this directory and open the copy (pi importFromJsonl):
	 * a taken file name gets `-1`, `-2`, …; a file already in this directory opens in place.
	 */
	async importFile(sourcePath: string): Promise<SessionStore> {
		const text = await this.fs.readTextFile(sourcePath);
		const normalize = (path: string): string => path.replaceAll("\\", "/").replace(/\/+$/, "");
		const fileName = normalize(sourcePath).split("/").at(-1) ?? "session.jsonl";
		const sourceDir = normalize(sourcePath).slice(0, -fileName.length - 1);
		if (sourceDir === normalize(this.sessionsDir)) return this.parseStore(sourcePath, text);
		let taken: Set<string>;
		try {
			taken = new Set((await this.fs.listDir(this.sessionsDir)).map((file) => file.name));
		} catch {
			taken = new Set();
		}
		const stem = fileName.endsWith(".jsonl") ? fileName.slice(0, -".jsonl".length) : fileName;
		let target = `${stem}.jsonl`;
		for (let n = 1; taken.has(target); n++) target = `${stem}-${n}.jsonl`;
		const filePath = joinSessionPath(this.sessionsDir, target);
		const store = await this.parseStore(filePath, text);
		await this.fs.writeTextFile(filePath, text);
		return store;
	}

	async fork(source: SessionMetadata, options?: ForkOptions): Promise<SessionStore> {
		if (!source.filePath) throw new SessionError("not_found", `Session ${source.id} has no file path`);
		const sourceStore = await this.loadStore(source.filePath);
		const entries = await getEntriesToFork(sourceStore, options ?? {});
		const id = options?.id ?? uuidv7(this.platform.randomBytes);
		const timestamp = new Date().toISOString();
		const header: SessionHeader = {
			type: "session",
			version: 3,
			id,
			timestamp,
			cwd: this.cwd,
			parentSession: source.filePath,
		};
		const fileName = `${timestamp.replaceAll(":", "-")}_${id}.jsonl`;
		const filePath = joinSessionPath(this.sessionsDir, fileName);
		const lines = [header, ...entries].map((line) => JSON.stringify(line));
		await this.fs.writeTextFile(filePath, `${lines.join("\n")}\n`);
		return this.loadStore(filePath);
	}
}

/**
 * Join a session file onto its directory with the directory's own separator.
 * This package is pure ES (no node:path); on Windows the host hands us a
 * backslash directory, and mixing `/` into it made recorded paths
 * (`parentSession`) disagree with the host's `path.join` of the same file.
 */
function joinSessionPath(dir: string, fileName: string): string {
	const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
	return dir.endsWith(sep) ? `${dir}${fileName}` : `${dir}${sep}${fileName}`;
}
