// Where the editable working context lives (P89, D89): the working copy anyone may edit, and the
// extension's own checkpoint (anchor, last accepted copy, pending edit) kept apart from it. A file
// store follows tau-freehand's transcript.json + .state/transcript.last_good.json, with the
// checkpoint as one sibling file; the memory store serves hosts without a filesystem (the host edits
// the copy through write()). Pure ES.
import { FileError, type FileSystem } from "@yophon/tau-kernel";
import type { ContextItem } from "./editable-items.ts";

/**
 * Storage of the working copy, keyed by session id. Texts are opaque to the store: the working copy
 * is `{"items": [...]}` JSON (serializeItems) the model or host may rewrite; the checkpoint is the
 * extension's own JSON and must not be edited. A store that holds one session only (the file store)
 * may ignore the key: the checkpoint records its session, and another session's copy is replaced,
 * never adopted.
 */
export interface EditableContextStore {
	/** Where the model edits the working copy with the host's file tools; undefined: only the host edits it. */
	readonly path?: string;
	/** The working copy's text as anyone last left it; undefined when there is none. */
	read(sessionId: string): Promise<string | undefined>;
	write(sessionId: string, text: string): Promise<void>;
	/** The checkpoint as last written; undefined when there is none. */
	readCheckpoint(sessionId: string): Promise<string | undefined>;
	writeCheckpoint(sessionId: string, text: string): Promise<void>;
}

/** The working copy's text: what the model reads and edits. */
export function serializeItems(items: readonly ContextItem[]): string {
	return `${JSON.stringify({ items }, null, 1)}\n`;
}

/** The default store: per session, in memory, gone with the process. */
export function createMemoryStore(): EditableContextStore {
	const working = new Map<string, string>();
	const checkpoints = new Map<string, string>();
	return {
		read: async (sessionId) => working.get(sessionId),
		write: async (sessionId, text) => {
			working.set(sessionId, text);
		},
		readCheckpoint: async (sessionId) => checkpoints.get(sessionId),
		writeCheckpoint: async (sessionId, text) => {
			checkpoints.set(sessionId, text);
		},
	};
}

async function readOptional(fs: FileSystem, path: string): Promise<string | undefined> {
	try {
		return await fs.readTextFile(path);
	} catch (error) {
		if (error instanceof FileError && error.code === "not_found") return undefined;
		throw error;
	}
}

/** `transcript.json` → `transcript.checkpoint.json`; other names get the suffix appended. */
export function checkpointPathFor(path: string): string {
	return /\.json$/i.test(path) ? path.replace(/\.json$/i, ".checkpoint.json") : `${path}.checkpoint.json`;
}

/**
 * One session's working copy as a file the model edits at `path` (give each session its own path,
 * absolute, so the model's file tools and `fs` agree on it), the checkpoint at `checkpointPath`
 * (default checkpointPathFor(path)). `fs` may be a getter, read at each access (a host's
 * ExtensionContext capabilities). Read failures other than a missing file are thrown.
 */
export function createFileStore(
	fs: FileSystem | (() => FileSystem),
	path: string,
	checkpointPath: string = checkpointPathFor(path),
): EditableContextStore {
	if (typeof path !== "string" || path === "") throw new TypeError("createFileStore: path must be a non-empty string");
	if (checkpointPath === path) throw new TypeError("createFileStore: the checkpoint needs its own path");
	const files = typeof fs === "function" ? fs : () => fs;
	return {
		path,
		read: () => readOptional(files(), path),
		write: (_sessionId, text) => files().writeTextFile(path, text),
		readCheckpoint: () => readOptional(files(), checkpointPath),
		writeCheckpoint: (_sessionId, text) => files().writeTextFile(checkpointPath, text),
	};
}
