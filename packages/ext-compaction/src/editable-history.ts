// The editable working context's checkpoint as a journal over the session tree (P90, D90). P89 kept
// one copy for the whole session, so a branch switch lost the model's edits; here every save at a log
// entry (its anchor) is a record, and switching back to a branch restores the record of its nearest
// valid ancestor. Records are deltas — keep a prefix of an earlier record's working or accepted copy,
// append the rest — so a session that only grows writes each item about once (no copy per anchor).
// A record also holds a hash of the projection up to its anchor (entry ids and the context edits on
// them): when the host edits or compacts earlier messages the hash no longer matches and the record
// is never restored there (the projection wins). Untrusted like the copy: items go through parseItems,
// a malformed record and every record built on it are dropped. Pure ES.
import type { ProjectedEntry } from "@yophon/tau-kernel";
import { type ContextItem, parseItems } from "./editable-items.ts";

/** A copy as saved at an anchor; `good` (the last accepted copy) is null when nothing is pending. */
export interface SavedCopy {
	anchor: string;
	/** projectionHashes(...) at the anchor when it was saved; null: a P89 checkpoint, not yet checked. */
	hash: string | null;
	working: ContextItem[];
	good: ContextItem[] | null;
	/** Leading items of `working` from an edit or summary no request has gone through with. */
	pending: number | null;
}

type Part = "w" | "g";
/** The first `keep` items of record `of`'s copy `part` (none when null), then `add`. */
interface Delta {
	of: number | null;
	part: Part;
	keep: number;
	add: ContextItem[];
}
interface Rec {
	anchor: string;
	hash: string | null;
	w: Delta;
	g: Delta | null;
	pending: number | null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const json = (item: unknown): string => JSON.stringify(item);
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** 53-bit string hash (cyrb53), base 36. */
function hash(text: string): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 2654435761);
		h2 = Math.imul(h2 ^ c, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * For each projected entry, a hash of the projection up to it: the ids of the entries whose messages
 * enter the copy (`enters`), each with the context edit applied to it. Entries are append-only, so the
 * hash at an anchor changes only when a later context edit or compaction on the path rewrites it.
 */
export function projectionHashes(
	entries: readonly ProjectedEntry[],
	enters: (entry: ProjectedEntry) => boolean,
): string[] {
	const edits = new Map<string, string>();
	for (const { sourceEntry } of entries)
		if (sourceEntry.type === "context_edit") edits.set(sourceEntry.targetId, sourceEntry.id);
	let at = "";
	return entries.map((entry) => {
		const { id } = entry.sourceEntry;
		if (enters(entry)) at = hash(`${at}\n${id}:${edits.get(id) ?? ""}`);
		return at;
	});
}

function parseDelta(raw: unknown, index: number, good: boolean): Delta {
	if (!isObject(raw)) throw new Error("not a delta");
	const { of, part, keep, add } = raw;
	const own = of === index && good && part === "w";
	if (!(of === null || (isCount(of) && (of < index || own))) || (part !== "w" && part !== "g") || !isCount(keep))
		throw new Error("bad delta");
	if (!Array.isArray(add)) throw new Error("bad delta");
	return { of, part, keep, add: parseItems(json(add)) };
}

function parseRec(raw: unknown, index: number): Rec | undefined {
	try {
		if (!isObject(raw) || typeof raw.anchor !== "string" || raw.anchor === "") return undefined;
		if (!(raw.hash === null || typeof raw.hash === "string")) return undefined;
		const { pending } = raw;
		if (!(pending === null || isCount(pending)) || (pending === null) !== (raw.g === null)) return undefined;
		const g = raw.g === null ? null : parseDelta(raw.g, index, true);
		return { anchor: raw.anchor, hash: raw.hash, w: parseDelta(raw.w, index, false), g, pending };
	} catch {
		return undefined;
	}
}

/**
 * Records kept (in order), their deltas renumbered. A record built on a dropped one is dropped too,
 * or — with `rebase` (its copy, materialized before the drop) — kept as a full copy.
 */
function keepOnly(
	records: readonly (Rec | undefined)[],
	keep: (rec: Rec, index: number) => boolean,
	rebase?: (index: number, part: Part) => ContextItem[],
) {
	const mapped = new Map<number, number>();
	const out: Rec[] = [];
	for (const [index, rec] of records.entries()) {
		const based = (d: Delta | null) => d === null || d.of === null || d.of === index || mapped.has(d.of);
		if (!rec || (!rebase && (!based(rec.w) || !based(rec.g))) || !keep(rec, index)) continue;
		const to = out.length;
		const renumber = (d: Delta, part: Part): Delta =>
			!based(d) && rebase
				? { of: null, part: "w", keep: 0, add: rebase(index, part) }
				: { ...d, of: d.of === null ? null : d.of === index ? to : (mapped.get(d.of) as number) };
		mapped.set(index, to);
		out.push({ ...rec, w: renumber(rec.w, "w"), g: rec.g && renumber(rec.g, "g") });
	}
	return { records: out, mapped };
}

/** The shortest delta of `copy` from one of `bases`. */
function encode(
	copy: readonly ContextItem[],
	bases: readonly { of: number; part: Part; items: readonly ContextItem[] }[],
): Delta {
	let best: Delta = { of: null, part: "w", keep: 0, add: clone([...copy]) };
	const texts = copy.map(json);
	for (const base of bases) {
		let keep = 0;
		while (keep < copy.length && keep < base.items.length && json(base.items[keep]) === texts[keep]) keep++;
		if (copy.length - keep < best.add.length)
			best = { of: base.of, part: base.part, keep, add: clone(copy.slice(keep)) };
	}
	return best;
}

const sameList = (a: readonly ContextItem[] | null, b: readonly ContextItem[] | null): boolean =>
	a === b || (a !== null && b !== null && json(a) === json(b));

/** One session's checkpoint: the records, the one the current copy was last saved as, the meter's totals. */
export class CopyJournal {
	turns = 0;
	startedAt: number;
	private records: Rec[] = [];
	private head: number | null = null;
	private headCopy: SavedCopy | undefined;
	private byAnchor: Map<string, number> | undefined;

	readonly sessionId: string;

	constructor(sessionId: string, startedAt = Date.now()) {
		this.sessionId = sessionId;
		this.startedAt = startedAt;
	}

	/** A checkpoint of this session (version 2, or P89's version 1), or undefined when missing, malformed or another session's. */
	static parse(text: string | undefined, sessionId: string): CopyJournal | undefined {
		if (text === undefined) return undefined;
		let data: unknown;
		try {
			data = JSON.parse(text);
		} catch {
			return undefined;
		}
		if (
			!isObject(data) ||
			data.sessionId !== sessionId ||
			typeof data.turns !== "number" ||
			typeof data.startedAt !== "number"
		)
			return undefined;
		let raw: unknown[];
		let head: unknown;
		if (data.version === 1) {
			// P89: one copy at one anchor (none yet: nothing to restore).
			const { anchor, working, good, pending } = data;
			if (!Array.isArray(working) || !(good === null || Array.isArray(good))) return undefined;
			const delta = (add: unknown[]) => ({ of: null, part: "w", keep: 0, add });
			raw = anchor === null ? [] : [{ anchor, hash: null, w: delta(working), g: good && delta(good), pending }];
			if (anchor !== null && !parseRec(raw[0], 0)) return undefined;
			head = anchor === null ? null : 0;
		} else if (data.version === 2 && Array.isArray(data.records)) {
			raw = data.records;
			head = data.head;
		} else return undefined;
		const journal = new CopyJournal(sessionId, data.startedAt);
		journal.turns = data.turns;
		// Lengths by old index, to check every keep against what its base holds.
		const lengths = new Map<number, { w: number; g: number }>();
		const length = (d: Delta, index: number, w?: number): number | undefined => {
			const base = d.of === null ? 0 : d.of === index ? w : lengths.get(d.of)?.[d.part];
			return base !== undefined && d.keep <= base ? d.keep + d.add.length : undefined;
		};
		const kept = keepOnly(
			raw.map((rec, index) => parseRec(rec, index)),
			(rec, index) => {
				const w = length(rec.w, index);
				const g = rec.g ? length(rec.g, index, w) : w;
				if (w === undefined || g === undefined || (rec.pending !== null && rec.pending > w)) return false;
				lengths.set(index, { w, g });
				return true;
			},
		);
		journal.records = kept.records;
		journal.head = isCount(head) ? (kept.mapped.get(head) ?? null) : null;
		return journal;
	}

	toJSON() {
		const { sessionId, turns, startedAt, head, records } = this;
		return { version: 2, sessionId, turns, startedAt, head, records };
	}

	/** The copy last saved (or restored), when there is one. */
	current(): SavedCopy | undefined {
		if (this.head === null) return undefined;
		this.headCopy ??= this.copy(this.head);
		return clone(this.headCopy);
	}

	/** The newest record at `anchor`, materialized. */
	find(anchor: string): (SavedCopy & { index: number }) | undefined {
		if (!this.byAnchor) {
			this.byAnchor = new Map();
			for (const [index, rec] of this.records.entries()) this.byAnchor.set(rec.anchor, index);
		}
		const index = this.byAnchor.get(anchor);
		return index === undefined ? undefined : { ...this.copy(index), index };
	}

	/** Make record `index` the one the next save builds on. */
	restore(index: number): void {
		this.head = index;
		this.headCopy = undefined;
	}

	/** Record the copy as saved; nothing when it is the current record's. */
	save(copy: SavedCopy): void {
		const head = this.head === null ? undefined : this.current();
		if (
			head &&
			head.anchor === copy.anchor &&
			head.hash === copy.hash &&
			head.pending === copy.pending &&
			sameList(head.working, copy.working) &&
			sameList(head.good, copy.good)
		)
			return;
		const index = this.records.length;
		const bases =
			head && this.head !== null
				? [
						{ of: this.head, part: "w" as const, items: head.working },
						{ of: this.head, part: "g" as const, items: head.good ?? head.working },
					]
				: [];
		const w = encode(copy.working, bases);
		const g = copy.good && encode(copy.good, [...bases, { of: index, part: "w", items: copy.working }]);
		this.records.push({ anchor: copy.anchor, hash: copy.hash, w, g, pending: copy.pending });
		this.byAnchor?.set(copy.anchor, index);
		this.head = index;
		this.headCopy = clone(copy);
	}

	/**
	 * Check the records whose anchors the projection holds (`at`: anchor → its hash there): a P89 record
	 * that `legacy` accepts takes the hash; any other mismatch is a rewrite of what it holds, so it is
	 * dropped (a host's redaction must not stay in the checkpoint) and records built on it — another
	 * branch's, where the rewrite does not apply — become full copies.
	 */
	check(at: (anchor: string) => string | undefined, legacy: (anchor: string) => boolean): void {
		let stale = false;
		for (const rec of this.records) {
			const now = at(rec.anchor);
			if (now === undefined || rec.hash === now) continue;
			if (rec.hash === null && legacy(rec.anchor)) rec.hash = now;
			else stale = true;
		}
		if (this.headCopy && this.head !== null) this.headCopy.hash = this.records[this.head].hash;
		if (!stale) return;
		const kept = keepOnly(
			this.records,
			(rec) => {
				const now = at(rec.anchor);
				return now === undefined || rec.hash === now;
			},
			(index, part) => this.items(index, part),
		);
		this.records = kept.records;
		this.head = this.head === null ? null : (kept.mapped.get(this.head) ?? null);
		this.headCopy = undefined;
		this.byAnchor = undefined;
	}

	private copy(index: number): SavedCopy {
		const rec = this.records[index];
		return {
			anchor: rec.anchor,
			hash: rec.hash,
			working: this.items(index, "w"),
			good: rec.g ? this.items(index, "g") : null,
			pending: rec.pending,
		};
	}

	/** Materialize a copy: walk its deltas back to one without a base, then apply them forward. */
	private items(index: number, part: Part): ContextItem[] {
		const chain: Delta[] = [];
		for (let at: [number, Part] | null = [index, part]; at; ) {
			const rec = this.records[at[0]];
			const delta: Delta = at[1] === "g" && rec.g ? rec.g : rec.w;
			chain.push(delta);
			at = delta.of === null ? null : [delta.of, delta.part];
		}
		const out: ContextItem[] = [];
		for (const delta of chain.reverse()) {
			out.length = Math.min(out.length, delta.keep);
			for (const item of delta.add) out.push(item);
		}
		return clone(out);
	}
}
