// The editable working context (P89, D89): the model edits the history its requests send — drop,
// shorten, reorder — with the host's own file tools, while the session log stays as it was
// (append-only) and the system prompt and tools stay the host's. The lifecycle is tau-freehand's
// harness.ts and transcript.ts (FreeHand's transcript.json): adopt an edit before a request and
// mid-turn, keep the messages that came after it, repair tool pairs, accept the edit once a request
// built from it goes through, restore the last accepted copy once when the provider refuses it, and
// a meter line after tool turns. tau's changes: the copy is a projection of the log anchored by entry
// ids (new log messages are appended to it, a branch switch or another session rebuilds it rather
// than mixing in stale messages), storage is injected (file or memory), errored replies never enter
// it, and the budget fallback (editable-budget.ts) summarizes the copy, never the log. P90 (D90): the
// checkpoint is a journal over the session tree (editable-history.ts), so switching back to a branch
// restores the copy saved at its nearest valid point, with the messages logged after it.
import {
	type AgentMessage,
	type Extension,
	type ExtensionContext,
	emptyUsage,
	type FileSystem,
	HttpError,
	type ProjectedEntry,
	type ReadonlySessionManager,
	type TurnEndEvent,
} from "@yophon/tau-kernel";
import { classifyFailure } from "@yophon/tau-providers";
import { compactWorking, type EditableBudget, isOverflow } from "./editable-budget.ts";
import { CopyJournal, projectionHashes } from "./editable-history.ts";
import { type ContextItem, editableNotes, logItem, meterLine, parseItems, repairPairs } from "./editable-items.ts";
import { createEditableResults, type EditableResultsOptions } from "./editable-results.ts";
import { createFileStore, createMemoryStore, type EditableContextStore, serializeItems } from "./editable-store.ts";

export interface EditableContextOptions {
	/** With `path`: the filesystem holding the working copy (default the agent's capabilities.fs). */
	fs?: FileSystem;
	/**
	 * Where the model edits its working copy (absolute; one per session). Its instructions name it,
	 * and the checkpoint is written next to it (createFileStore). Without `path` and `store` the copy
	 * lives in memory and only the host edits it, through `store`.
	 */
	path?: string;
	/** Another storage (not with `fs`/`path`): a database, a browser's storage, a store per session. */
	store?: EditableContextStore;
	/** A meter line on the last tool result of each tool turn (default true). */
	meter?: boolean;
	/** The window fallback on the working copy (default {}: only when the known window is nearly used up or overflowed); false: none. */
	budget?: EditableBudget | false;
	/** Preview oversized tool text and register read_tool_result. Disabled by results:false or budget:false. */
	results?: EditableResultsOptions | false;
}

export interface EditableContext {
	/** Register it in the agent's registry. Not together with createCompaction: one owns the context. */
	extension: Extension;
	/** Where the working copy lives: read or rewrite it between runs; edits apply from the next request. */
	store: EditableContextStore;
}

/** customType of the notes this extension adds to the working copy. */
const NOTE_TYPE = "editable_note";

interface State {
	/** The checkpoint: the copies saved along the session tree, the meter's totals. */
	journal: CopyJournal;
	/** The last log entry of the branch projected into the copy, and the projection's hash there; null: none yet. */
	anchor: string | null;
	hash: string | null;
	/** The copy as the next request sends it. */
	items: ContextItem[];
	/** The copy as last written to the store. */
	working: ContextItem[];
	/** The last accepted copy. */
	good: ContextItem[];
	/**
	 * Leading items of the copy that came from an edit or a summary no request has gone through with
	 * (0: an empty edit); a refusal restores `good` followed by the items after them. null: none.
	 */
	pending: number | null;
	/** The store's text as last written; undefined: whatever is there is stale and gets replaced, not adopted. */
	saved: string | undefined;
	lastCheckpoint: string | undefined;
	notes: string[];
	/** A refused edit was restored and its turn run again; reset when a request goes through. */
	retried: boolean;
	/** An overflow was summarized and its turn run again; reset when a request goes through. */
	overflowTried: boolean;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** System messages and failed replies never enter the working copy. */
const enters = (message: AgentMessage): boolean =>
	message.role !== "system" &&
	!(
		message.role === "assistant" &&
		(message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "pending")
	);

/** A log message as the working copy holds it (logItem). */
function toItems(message: AgentMessage): ContextItem[] {
	if (!enters(message)) return [];
	switch (message.role) {
		case "compactionSummary":
		case "branchSummary":
			return [
				{
					role: "custom",
					customType: message.role,
					content: message.summary,
					display: false,
					timestamp: message.timestamp,
				},
			];
		case "system":
			return [];
		default:
			return [logItem(message)];
	}
}

/** The provider refused the request itself (as opposed to the network, the service or an abort failing). */
function refused(event: TurnEndEvent): boolean {
	if (event.outcome !== "error" || isOverflow(event) || classifyFailure(event.failure, event.message).retryable) {
		return false;
	}
	const status = event.failure instanceof HttpError ? event.failure.status : undefined;
	if (status !== undefined) return status === 400 || status === 413 || status === 422;
	return /\bHTTP (400|413|422)\b/.test(event.message.errorMessage ?? "");
}

/**
 * The editable working context as one opt-in extension (P89). Before each request (`context`) the
 * copy takes the log's new messages, adopts an edit, gets its notes, has its tool pairs repaired and
 * — when due — its older part summarized, is saved, and is sent in place of the conversation (the
 * kernel keeps the current system message in front). At turn_end it takes the turn's messages and an
 * edit made during the turn, gets the meter; after a refused request built from a pending edit it is
 * restored to the last accepted copy and the turn runs once more (the failed reply is omitted from
 * the log's context with a context_edit entry, which turn_end continuation needs); after an overflow
 * it is summarized and the turn runs once more. A network failure or an abort changes nothing.
 * Without a session manager (no agent) every handler leaves the request as it is.
 */
export function createEditableContext(options: EditableContextOptions = {}): EditableContext {
	const { fs, path, meter = true } = options;
	const budget = options.budget === undefined ? {} : options.budget;
	const results = budget === false || options.results === false ? undefined : createEditableResults(options.results);
	if (options.store && (fs || path !== undefined)) {
		throw new TypeError("createEditableContext: give either store or fs/path");
	}
	if (fs && path === undefined) throw new TypeError("createEditableContext: fs needs a path");
	/** The filesystem the last handler's context offered, for a path without fs. */
	let hostFs: FileSystem | undefined;
	const store =
		options.store ??
		(path !== undefined
			? createFileStore(() => {
					const files = fs ?? hostFs;
					if (!files) throw new TypeError("createEditableContext: path needs fs or an agent with capabilities.fs");
					return files;
				}, path)
			: createMemoryStore());
	let state: State | undefined;

	const managerOf = (ctx: ExtensionContext): ReadonlySessionManager | undefined => {
		hostFs = ctx.capabilities?.fs ?? hostFs;
		return ctx.sessionManager;
	};

	const load = async (manager: ReadonlySessionManager): Promise<State> => {
		const sessionId = manager.getSessionId();
		if (state?.journal.sessionId === sessionId) return state;
		const text = await store.readCheckpoint(sessionId);
		const journal = CopyJournal.parse(text, sessionId) ?? new CopyJournal(sessionId);
		const copy = journal.current();
		state = {
			journal,
			anchor: copy?.anchor ?? null,
			hash: copy?.hash ?? null,
			items: clone(copy?.working ?? []),
			working: copy?.working ?? [],
			good: copy?.good ?? clone(copy?.working ?? []),
			pending: copy?.pending ?? null,
			// The store's copy is the checkpoint's: an edit made there since is adopted.
			saved: copy && serializeItems(copy.working),
			lastCheckpoint: text,
			notes: [],
			retried: false,
			overflowTried: false,
		};
		return state;
	};

	/**
	 * Append the branch's messages logged since the anchor. When the anchor left the branch (another
	 * branch, a log compaction) or the projection up to it changed (a host's edit), the copy saved at
	 * the branch's nearest valid point is restored and the messages after it appended; with none, the
	 * copy is rebuilt from the projection. Saved copies the projection rewrote are dropped first.
	 */
	const sync = (st: State, manager: ReadonlySessionManager): void => {
		const { entries } = manager.buildSessionProjection();
		const entersCopy = (entry: ProjectedEntry) => entry.messages.some(enters);
		const hashes = projectionHashes(entries, entersCopy);
		const index = new Map(entries.map((entry, i) => [entry.sourceEntry.id, i]));
		st.journal.check(
			(anchor) => hashes[index.get(anchor) ?? -1],
			// A P89 checkpoint holds no hash: it is valid unless a later edit rewrote what it holds.
			(anchor) => {
				const at = index.get(anchor) ?? -1;
				// The projection already omits a deleted message even in a slice taken before the edit.
				return !entries
					.slice(at + 1)
					.some(
						({ sourceEntry }) =>
							sourceEntry.type === "context_edit" && (index.get(sourceEntry.targetId) ?? Infinity) <= at,
					);
			},
		);
		if (st.hash === null) st.hash = st.journal.current()?.hash ?? null;
		let at = entries.length - 1;
		for (; at >= 0; at--) {
			const id = entries[at].sourceEntry.id;
			if (id === st.anchor && st.hash === hashes[at]) break;
			const found = st.journal.find(id);
			if (!found || found.hash !== hashes[at]) continue;
			st.journal.restore(found.index);
			st.items = found.working;
			st.working = clone(found.working);
			st.good = found.good ?? clone(found.working);
			st.pending = found.pending;
			break;
		}
		const moved =
			st.anchor !== null && (at === -1 || entries[at].sourceEntry.id !== st.anchor || st.hash !== hashes[at]);
		if (at === -1 && moved) {
			st.items = [];
			st.working = [];
			st.good = [];
			st.pending = null;
		}
		for (const entry of entries.slice(at + 1)) for (const message of entry.messages) st.items.push(...toItems(message));
		if (moved) {
			// The store holds the other copy: replaced, not adopted.
			st.saved = undefined;
			const how =
				at === -1
					? "was rebuilt from it"
					: "was restored as saved at the nearest point still on this branch, followed by what was logged after it";
			st.notes.push(
				`[tau] the session's history changed (another branch, a compaction or an edit of earlier messages); the working context ${how}.`,
			);
		}
		if (entries.length > 0) {
			st.anchor = entries[entries.length - 1].sourceEntry.id;
			st.hash = hashes[entries.length - 1];
		}
	};

	/** Adopt an edit of the stored copy, followed by what came after it was written. */
	const adopt = async (st: State): Promise<void> => {
		if (st.saved === undefined) return;
		const text = await store.read(st.journal.sessionId);
		if (text === undefined || text === st.saved) return;
		const where = store.path ?? "the working context";
		let edited: ContextItem[];
		try {
			edited = parseItems(text);
		} catch (error) {
			// Reported once: the next save rewrites the copy as it was.
			st.saved = text;
			st.notes.push(
				`[tau] ${where} was edited but could not be used (${errorText(error)}); the previous working context is kept and the file was rewritten.`,
			);
			return;
		}
		const repaired = repairPairs(edited);
		const before = st.working.length;
		const newer = st.items.slice(before);
		st.items = [...repaired, ...newer];
		st.pending = repaired.length;
		st.saved = text;
		const kept = newer.length > 0 ? `, ${newer.length} newer kept after it` : "";
		const fixed = repaired.length !== edited.length ? ", tool pairs repaired" : "";
		st.notes.push(`[tau] loaded your edit of ${where} (${before} -> ${repaired.length} items${kept}${fixed}).`);
	};

	/**
	 * Write the copy (when changed) and then the checkpoint, the copy recorded at its anchor; without a
	 * pending edit the copy is the accepted one.
	 */
	const save = async (st: State): Promise<void> => {
		const { journal } = st;
		const text = serializeItems(st.items);
		if (text !== st.saved) await store.write(journal.sessionId, text);
		st.saved = text;
		st.working = clone(st.items);
		if (st.pending === null) st.good = clone(st.items);
		if (st.anchor !== null) {
			const good = st.pending === null ? null : st.good;
			journal.save({ anchor: st.anchor, hash: st.hash, working: st.working, good, pending: st.pending });
		}
		const checkpoint = JSON.stringify(journal);
		if (checkpoint !== st.lastCheckpoint) await store.writeCheckpoint(journal.sessionId, checkpoint);
		st.lastCheckpoint = checkpoint;
	};

	/** The budget fallback; a failure becomes a note (the request goes out as it is), an abort leaves the copy alone. */
	const compact = async (st: State, ctx: ExtensionContext, force: boolean): Promise<boolean> => {
		if (budget === false) return false;
		try {
			const compacted = await compactWorking(st.items, ctx, budget, force);
			if (!compacted) return false;
			// Pending like an edit, the whole summarized copy: a refusal restores the copy as it was before
			// the summary (the last accepted one with every unedited item after it), then what came after.
			// So the summary may replace any part of the copy, not just a prefix.
			st.good = st.pending === null ? clone(st.items) : [...st.good, ...clone(st.items.slice(st.pending))];
			st.pending = compacted.length;
			st.items = compacted;
			return true;
		} catch (error) {
			if (!ctx.signal?.aborted)
				st.notes.push(`[tau] the working context could not be summarized (${errorText(error)}).`);
			return false;
		}
	};

	/** After an errored turn: whether the copy was fixed so the turn may run again. */
	const recover = async (st: State, event: TurnEndEvent, ctx: ExtensionContext): Promise<boolean> => {
		if (isOverflow(event)) {
			if (st.overflowTried) return false;
			st.overflowTried = true;
			const done = await compact(st, ctx, true);
			if (done)
				st.notes.push("[tau] the request did not fit the context window; older working context was summarized.");
			return done;
		}
		if (st.pending === null || st.retried || !refused(event)) return false;
		st.retried = true;
		st.items = [...clone(st.good), ...st.items.slice(st.pending)];
		st.pending = null;
		st.notes.push(
			`[tau] the provider rejected the request built from your edited working context (${(event.message.errorMessage ?? "rejected").slice(0, 1000)}); the last accepted version was restored, with the messages since your edit after it.`,
		);
		return true;
	};

	const extension: Extension = (api) => {
		results?.register(api);
		api.on("session_start", () => {
			state = undefined;
		});
		api.on("agent_start", () => {
			if (!state) return;
			state.retried = false;
			state.overflowTried = false;
		});
		api.on("before_agent_start", (event) =>
			store.path !== undefined ? { systemPrompt: `${event.systemPrompt}\n\n${editableNotes(store.path)}` } : undefined,
		);
		// A reply came back: the copy it was built from (saved just before the request) is the accepted
		// one, also when the turn edits it again before the next save, and the retries are spent no more.
		api.on("message_end", (event) => {
			const message = event.message;
			if (state && message.role === "assistant" && ["stop", "toolUse", "length"].includes(message.stopReason)) {
				state.good = clone(state.working);
				state.pending = null;
				state.retried = false;
				state.overflowTried = false;
			}
			return undefined;
		});
		api.on("context", async (_event, ctx) => {
			const manager = managerOf(ctx);
			if (!manager) return undefined;
			const st = await load(manager);
			sync(st, manager);
			await adopt(st);
			st.items = repairPairs(st.items);
			if (results) st.items = results.preview(st.items, ctx);
			// A refusal must replay the restored copy without immediately summarizing it again.
			if (!st.retried && !st.overflowTried) await compact(st, ctx, false);
			if (st.notes.length > 0) {
				const content = st.notes.splice(0).join("\n");
				st.items.push({ role: "custom", customType: NOTE_TYPE, content, display: false, timestamp: Date.now() });
			}
			await save(st);
			return { messages: clone(st.items) };
		});
		api.on("turn_end", async (event, ctx) => {
			const manager = managerOf(ctx);
			if (!manager) return undefined;
			const st = await load(manager);
			sync(st, manager);
			if (event.outcome === "error") {
				const again = (await recover(st, event, ctx)) && ctx.appendContextEdit !== undefined;
				await save(st);
				if (!again) return undefined;
				// The kernel runs an errored turn again only once its failed reply left the log's context.
				await ctx.appendContextEdit?.(event.messageEntryId, null);
				return { continue: true };
			}
			if (event.outcome === "completed") {
				st.journal.turns++;
				await adopt(st);
				if (results && event.toolResults.length > 0) st.items = results.preview(st.items, ctx);
				const last = st.items.at(-1);
				if (event.toolResults.length > 0 && last?.role === "toolResult") {
					const lines = st.notes.splice(0);
					if (meter) {
						const elapsed = Date.now() - st.journal.startedAt;
						const window = ctx.modelInfo?.contextWindow;
						// Totals over the session; the context part is the copy's (with the current system
						// message), estimated without the replies' usage while an edit or summary is pending:
						// that usage measured the copy before it.
						const system = ctx.messages.filter((message) => message.role === "system").slice(-1);
						const working =
							st.pending === null
								? st.items
								: st.items.map((item) => (item.role === "assistant" ? { ...item, usage: emptyUsage() } : item));
						lines.push(meterLine(ctx.messages, st.journal.turns, elapsed, window, [...system, ...working]));
					}
					if (lines.length > 0) last.content.push({ type: "text", text: lines.join("\n") });
				}
			}
			await save(st);
			return undefined;
		});
		// What landed after the last turn (its reply, boundary messages) is in the copy before the run is over.
		api.on("agent_settled", async (_event, ctx) => {
			const manager = managerOf(ctx);
			if (!manager) return;
			const st = await load(manager);
			sync(st, manager);
			await save(st);
		});
	};

	return { extension, store };
}
