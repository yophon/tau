// P109: the copy a request is made of. copyJson gives what JSON.parse(JSON.stringify(value)) gives —
// values, omissions, prototypes, errors — sharing no object with its input; isDeepFrozen admits only
// plain values frozen all the way down; requestMessages shares those and copies every other message.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { copyJson, copyMessages, isDeepFrozen, requestMessages } from "../src/message-copy.ts";
import type { AgentMessage } from "../src/messages.ts";

it("does not share a frozen getter or hidden mutable values", () => {
	let current: { text: string } = Object.freeze({ text: "first" });
	const message = Object.freeze({
		role: "user" as const,
		timestamp: 1,
		get content() {
			return current.text;
		},
	});
	const request = requestMessages(Object.freeze([message]));
	current = Object.freeze({ text: "later" });
	assert.deepEqual(request[0], { role: "user", timestamp: 1, content: "first" });
	assert.equal(isDeepFrozen(Object.freeze(Object.defineProperty({}, "hidden", { value: [] }))), false);
});

const viaJson = (value: unknown): unknown => JSON.parse(JSON.stringify([value]))[0];

function deepFreeze<T>(value: T): T {
	if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) deepFreeze(child);
	}
	return value;
}

/** Every object and array a value holds. */
function objectsOf(value: unknown, into = new Set<object>()): Set<object> {
	if (typeof value === "object" && value !== null && !into.has(value)) {
		into.add(value);
		for (const child of Object.values(value)) objectsOf(child, into);
	}
	return into;
}

function nested(depth: number): unknown {
	let value: unknown = { leaf: [1, "x"] };
	for (let i = 0; i < depth; i++) value = i % 2 ? [value] : { next: value };
	return value;
}

class Point {
	x = 1;
}

/** [1, <hole>, undefined, a function, a symbol, null]: JSON writes null for each of the middle four. */
const holey: unknown[] = [1];
holey[2] = undefined;
holey.push(() => 1, Symbol("s"), null);

describe("P109: copyJson is the JSON round trip without the text", () => {
	const samples: Record<string, unknown> = {
		message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
		omitted: { a: undefined, b: () => 1, c: Symbol("s"), d: 1 },
		"array holes and non-JSON items": holey,
		numbers: { nan: Number.NaN, inf: Number.POSITIVE_INFINITY, negInf: -Infinity, negZero: -0, list: [-0, Number.NaN] },
		"null prototype": Object.assign(Object.create(null), { a: { b: 1 } }),
		"own __proto__ key": JSON.parse('{"__proto__": {"polluted": true}, "a": 1}'),
		"date and toJSON": { at: new Date(0), custom: { toJSON: () => ({ replaced: true }) } },
		"class instance": { point: new Point(), map: new Map([[1, 2]]) },
		"integer-like keys": { b: 1, 2: "two", a: 3, 1: "one" },
		deep: nested(150),
		"top-level primitives": ["s", 1, true, null],
	};
	for (const [name, value] of Object.entries(samples)) {
		it(name, () => {
			const copy = copyJson(value);
			assert.deepStrictEqual(copy, viaJson(value));
			assert.deepEqual(Object.keys(copy as object), Object.keys(viaJson(value) as object));
			const original = objectsOf(value);
			for (const object of objectsOf(copy)) assert.ok(!original.has(object), "shares no object with its input");
		});
	}

	it("-0 becomes 0 and a parsed __proto__ stays an own property, as with JSON", () => {
		const copy = copyJson({ zero: -0, ...JSON.parse('{"__proto__": {"x": 1}}') }) as Record<string, unknown>;
		assert.ok(Object.is(copy.zero, 0));
		assert.equal(Object.getPrototypeOf(copy), Object.prototype);
		assert.deepEqual(Object.getOwnPropertyDescriptor(copy, "__proto__")?.value, { x: 1 });
	});

	it("throws where JSON throws: a cycle, a bigint", () => {
		const cycle: Record<string, unknown> = { a: 1 };
		cycle.self = cycle;
		assert.throws(() => copyJson(cycle), TypeError);
		assert.throws(() => copyJson({ big: 1n }), TypeError);
		assert.throws(() => copyJson([{ deep: [1n] }]), TypeError);
	});

	it("copies frozen input into mutable output", () => {
		const frozen = deepFreeze({ content: [{ type: "text", text: "a" }] });
		const copy = copyJson(frozen);
		copy.content[0].text = "b";
		copy.content.push({ type: "text", text: "c" });
		assert.equal(frozen.content[0].text, "a");
		assert.equal(frozen.content.length, 1);
	});
});

describe("P109: isDeepFrozen and requestMessages", () => {
	it("admits only plain values frozen all the way down", () => {
		assert.equal(isDeepFrozen(deepFreeze({ a: [{ b: "c" }], n: null, u: undefined })), true);
		assert.equal(isDeepFrozen(Object.freeze({ a: [{ b: "c" }] })), false, "a mutable child");
		assert.equal(isDeepFrozen(deepFreeze({ at: new Date(0) })), false, "a frozen Date still has setTime");
		assert.equal(isDeepFrozen(Object.freeze({ map: Object.freeze(new Map()) })), false);
		assert.equal(isDeepFrozen(Object.freeze({ f: Object.freeze(() => 1) })), false);
		assert.equal(isDeepFrozen(Object.freeze(new Point())), false);
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		assert.equal(isDeepFrozen(Object.freeze(cycle)), false, "past the depth limit");
	});

	it("shares frozen messages, copies the others, and always returns a new list", () => {
		const frozen = deepFreeze({ role: "user", content: [{ type: "text", text: "logged" }], timestamp: 1 });
		const loose = { role: "user", content: [{ type: "text", text: "seed" }], timestamp: 2 };
		const history = Object.freeze([frozen, loose]) as readonly AgentMessage[];
		const first = requestMessages(history);
		assert.equal(first[0], frozen);
		assert.notEqual(first[1], loose);
		assert.deepStrictEqual(first[1], loose);
		const all = Object.freeze([frozen]) as readonly AgentMessage[];
		const [a, b] = [requestMessages(all), requestMessages(all)];
		assert.notEqual(a, b, "a fresh list each time, also from the cache");
		a.push(loose as AgentMessage);
		assert.deepEqual([all.length, b.length, b[0] === frozen], [1, 1, true]);
	});

	it("copyMessages copies every message, frozen or not", () => {
		const frozen = deepFreeze({ role: "user", content: "x", timestamp: 1 }) as AgentMessage;
		const [copy] = copyMessages([frozen]);
		assert.notEqual(copy, frozen);
		assert.ok(!Object.isFrozen(copy));
		assert.deepStrictEqual(copy, frozen);
	});
});
