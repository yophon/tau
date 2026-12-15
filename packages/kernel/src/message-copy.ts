// Who owns a message (P109; docs/archive/2026-12-15/kernel-design-p106.md §2). The history is a read-only snapshot: the
// in-memory store deep-freezes every logged entry (P22) and the projection freezes the messages it
// makes (projection.ts), so `agent.messages`, `ctx.messages` and the projection's entries are handed
// out as they are. A request belongs to whoever holds it: nothing a context handler, a transport or a
// caller of Agent.nextRequest does to its messages reaches the history, and nothing written to the
// history later reaches a request already made. With context handlers every message is a fresh copy
// they may edit in place (pi's emitContext clones; structuredClone is not ECMAScript, so this is a
// JSON copy). Without handlers a message is shared only while it is provably immutable — plain
// objects and arrays frozen all the way down — and copied otherwise.
import type { AgentMessage } from "./messages.ts";

/** Deeper than any message the log writes; past it a value takes JSON's own path (which also finds cycles). */
const MAX_DEPTH = 100;

/** Thrown inside copyPlain: the value needs JSON.stringify's own handling (toJSON, a class, a bigint, …). */
const NOT_PLAIN: unique symbol = Symbol("not plain JSON");

/** Messages found frozen all the way down. Frozen plain values cannot change, so a hit stays true. */
const immutable = new WeakSet<object>();

/**
 * Frozen lists of such messages (the log's projection between writes): a request over one is a
 * spread copy. Not slice(): V8 takes a slow path for frozen arrays there (~40× slower at 1,024).
 */
const immutableLists = new WeakSet<readonly AgentMessage[]>();

function isPlainObject(value: object): boolean {
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function frozenThrough(value: object, depth: number): boolean {
	if (depth > MAX_DEPTH || !Object.isFrozen(value)) return false;
	if (Array.isArray(value) ? Object.getPrototypeOf(value) !== Array.prototype : !isPlainObject(value)) return false;
	// A frozen getter may return a mutable object later. Check data properties, including hidden ones.
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor)) return false;
		const child: unknown = descriptor.value;
		if (typeof child === "function") return false;
		if (typeof child === "object" && child !== null && !immutable.has(child) && !frozenThrough(child, depth + 1))
			return false;
	}
	return true;
}

/**
 * Whether a value can be shared without an alias anyone could write through: a plain object or array
 * frozen all the way down. A Date, a Map or a class instance is never, since freezing them does not
 * stop their methods.
 */
export function isDeepFrozen(value: object): boolean {
	if (immutable.has(value)) return true;
	if (!frozenThrough(value, 0)) return false;
	immutable.add(value);
	return true;
}

/**
 * Freeze a JSON value and everything in it, in place (P114). Children first and without stopping at a
 * frozen node, so a value that came frozen only at the top ends up frozen all the way down.
 */
export function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
}

/** A JSON value as JSON.parse would give it back, or NOT_PLAIN for what JSON.stringify must handle. */
function copyItem(item: unknown, depth: number): unknown {
	switch (typeof item) {
		case "string":
		case "boolean":
			return item;
		case "number":
			// JSON writes NaN and the infinities as null and -0 as 0.
			return Number.isFinite(item) ? item + 0 : null;
		case "object":
			return item === null ? null : copyPlain(item, depth + 1);
		case "bigint":
			throw NOT_PLAIN;
		default:
			// undefined, a function or a symbol: JSON leaves the property out (and writes null in an array).
			return undefined;
	}
}

function copyPlain(value: object, depth: number): unknown {
	if (depth > MAX_DEPTH || typeof (value as { toJSON?: unknown }).toJSON === "function") throw NOT_PLAIN;
	if (Array.isArray(value)) {
		const copy: unknown[] = [];
		for (let i = 0; i < value.length; i++) copy.push(copyItem(value[i], depth) ?? null);
		return copy;
	}
	if (!isPlainObject(value)) throw NOT_PLAIN;
	const copy: Record<string, unknown> = {};
	for (const key of Object.keys(value)) {
		const item = copyItem((value as Record<string, unknown>)[key], depth);
		if (item === undefined) continue;
		// JSON.parse makes "__proto__" an own property; an assignment would set the prototype.
		if (key === "__proto__")
			Object.defineProperty(copy, key, { value: item, enumerable: true, writable: true, configurable: true });
		else copy[key] = item;
	}
	return copy;
}

/**
 * A fresh, mutable copy equal to JSON.parse(JSON.stringify(value)) — the same values, the same
 * omissions, the same errors — without the round trip through text: strings are shared (they are
 * immutable), only objects and arrays are made anew. Anything beyond plain JSON goes through JSON.
 */
export function copyJson<T>(value: T): T {
	if (typeof value !== "object" || value === null) return JSON.parse(JSON.stringify([value]))[0];
	try {
		return copyPlain(value, 0) as T;
	} catch (error) {
		if (error !== NOT_PLAIN) throw error;
		return JSON.parse(JSON.stringify([value]))[0];
	}
}

/** Every message copied (copyJson): what context handlers receive. */
export function copyMessages(messages: readonly AgentMessage[]): AgentMessage[] {
	return messages.map((message) => copyJson(message));
}

/**
 * The messages of a request no handler transforms: a new list sharing each message that is frozen
 * all the way down (isDeepFrozen) and holding a copy (copyJson) of every other. Shared messages stay
 * frozen: a holder that edits them copies first, or registers a `context` handler.
 */
export function requestMessages(messages: readonly AgentMessage[]): AgentMessage[] {
	if (immutableLists.has(messages)) return [...messages];
	let shared = true;
	const request = messages.map((message) => {
		if (typeof message === "object" && message !== null && isDeepFrozen(message)) return message;
		shared = false;
		return copyJson(message);
	});
	if (shared && isDeepFrozen(messages)) immutableLists.add(messages);
	return request;
}
