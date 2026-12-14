// P91: summaries inside one long request (compactWorking's in-turn range).
import assert from "node:assert/strict";
import { test } from "node:test";
import { AbortHandle, type AssistantMessage, type ExtensionContext, emptyUsage, TauError } from "@yophon/tau-kernel";
import { compactWorking, EDITABLE_SUMMARY_TYPE } from "../src/editable-budget.ts";
import type { ContextItem } from "../src/editable-items.ts";

const pad = (label: string, tokens: number) => `${label} ${"x".repeat(tokens * 4)}`;
const user = (text: string): ContextItem => ({ role: "user", content: text, timestamp: 1 });
const note = (text: string): ContextItem => ({
	role: "custom",
	customType: "editable_note",
	content: text,
	display: false,
	timestamp: 1,
});
const reply = (text: string, calls: string[] = []): AssistantMessage => ({
	role: "assistant",
	content: [
		{ type: "text", text },
		...calls.map((id) => ({ type: "toolCall" as const, id, name: "read", arguments: { path: id } })),
	],
	api: "a",
	provider: "p",
	model: "m",
	usage: emptyUsage(),
	stopReason: calls.length ? "toolUse" : "stop",
	timestamp: 1,
});
const result = (id: string, text: string): ContextItem => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "read",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 1,
});
/** `count` tool loops, every reply reusing the id call_0 (as providers that restart ids do). */
const loops = (count: number, tokens: number, from = 1): ContextItem[] =>
	Array.from({ length: count }, (_, i) => [
		reply(`step ${from + i}`, ["call_0"]),
		result("call_0", pad(`r${from + i}`, tokens)),
	]).flat();

const context = (extra: Partial<ExtensionContext> = {}): ExtensionContext => ({
	messages: [],
	getSystemPrompt: () => "system rules",
	...extra,
});
const windowed = (contextWindow: number) => context({ modelInfo: { id: "m", contextWindow } });

function recorder(texts: string[] = []) {
	const seen: ContextItem[][] = [];
	const summarize = async (items: readonly ContextItem[]) => {
		seen.push([...items]);
		return texts[seen.length - 1] ?? `S${seen.length}`;
	};
	return { seen, summarize };
}
const isSummary = (item: ContextItem | undefined) =>
	item?.role === "custom" && item.customType === EDITABLE_SUMMARY_TYPE;

/** Every result follows the nearest earlier reply with its call id, nothing but results in between. */
function assertPaired(items: readonly ContextItem[]): void {
	items.forEach((item, index) => {
		if (item.role !== "toolResult") return;
		let i = index - 1;
		while (i >= 0 && items[i].role === "toolResult") i--;
		const owner = items[i];
		assert.ok(
			owner?.role === "assistant" && owner.content.some((b) => b.type === "toolCall" && b.id === item.toolCallId),
			`result at ${index} lost its call`,
		);
	});
}

test("a trailing host note cannot replace the last intact tool loop", async () => {
	const items = [user("the task"), ...loops(2, 300), note("status")];
	const r = recorder();
	const next = await compactWorking(items, context(), { summarize: r.summarize }, true);
	assert.ok(next);
	assert.deepEqual(next.slice(-3), items.slice(-3));
	assert.deepEqual(r.seen, [items.slice(1, 3)]);
});

test("one long request: older loops are summarized after the request, the request and newest loops kept", async () => {
	// 2000-token window: reserve and keep scale to 500 each; 8 loops of ~210 tokens do not fit.
	const items = [user("the task"), ...loops(8, 200)];
	const snapshot = structuredClone(items);
	const r = recorder();
	const once = await compactWorking(items, windowed(2000), { summarize: r.summarize }, false);
	assert.ok(once);
	assert.deepEqual(items, snapshot, "the input is not mutated");
	assert.equal(once[0], items[0], "the request is kept as it is");
	assert.ok(isSummary(once[1]));
	assert.match(String(once[1].role === "custom" && once[1].content), /current request[\s\S]*S1/);
	assert.deepEqual(once.slice(2), items.slice(13));
	assert.deepEqual(r.seen, [items.slice(1, 13)]);
	assertPaired(once);

	// A second pass after more loops carries the earlier summary into the next one.
	const grown = [...once, ...loops(6, 200, 9)];
	const twice = await compactWorking(grown, windowed(2000), { summarize: r.summarize }, false);
	assert.ok(twice);
	assert.equal(twice[0], items[0]);
	assert.ok(isSummary(twice[1]) && !isSummary(twice[2]));
	assert.equal(r.seen[1][0], once[1]);
	assert.deepEqual(twice.slice(2), grown.slice(-4));
	assertPaired(twice);

	// Forced with only that summary before the newest loop: nothing new, no request.
	const lone = [items[0], twice[1], ...grown.slice(-2)];
	assert.equal(await compactWorking(lone, context(), { summarize: r.summarize, keepRecentTokens: 1 }, true), undefined);
	assert.equal(r.seen.length, 2);
});

test("the older prefix comes first; the request's loops only when the request alone does not fit", async () => {
	const r = recorder();
	// The prefix is enough: the loops of the current request stay.
	const enough = [user(pad("old", 700)), reply(pad("old reply", 700)), user("now"), ...loops(2, 100)];
	const a = await compactWorking(enough, windowed(2000), { summarize: r.summarize }, false);
	assert.ok(a);
	assert.deepEqual(a.slice(1), enough.slice(1));
	assert.deepEqual(r.seen, [enough.slice(0, 1)]);

	// The request with its loops is over the room by itself: the whole prefix and its older loops go.
	const both = [user(pad("old", 300)), reply(pad("old reply", 300)), user("now"), ...loops(8, 200)];
	const b = await compactWorking(both, windowed(2000), { summarize: r.summarize }, false);
	assert.ok(b);
	assert.ok(isSummary(b[0]) && isSummary(b[2]));
	assert.match(String(b[0].role === "custom" && b[0].content), /earlier working context[\s\S]*S2/);
	assert.match(String(b[2].role === "custom" && b[2].content), /current request[\s\S]*S3/);
	assert.equal(b[1], both[2]);
	assert.deepEqual(b.slice(3), both.slice(15));
	assert.deepEqual(r.seen.slice(1), [both.slice(0, 2), both.slice(3, 15)]);
});

test("keepRecentTokens is preferred but shrinks while the rest does not fit; the newest loop always stays", async () => {
	const r = recorder();
	const items = [user("task"), ...loops(5, 200)];
	// Without a window keep is not scaled: 2000 would keep everything, so it shrinks to fit 700.
	const budget = { summarize: r.summarize, thresholdTokens: 700, keepRecentTokens: 2000 };
	const fit = await compactWorking(items, context(), budget, false);
	assert.ok(fit);
	assert.deepEqual(fit.slice(2), items.slice(5));
	assert.deepEqual(r.seen[0], items.slice(1, 5));
	// A newest loop over the threshold by itself is still kept whole.
	const huge = [user("task"), ...loops(4, 100), ...loops(1, 1000, 5)];
	const kept = await compactWorking(huge, context(), { summarize: r.summarize, thresholdTokens: 300 }, false);
	assert.ok(kept);
	assert.deepEqual(kept.slice(2), huge.slice(-2));
	assert.equal(kept[0], huge[0]);
});

test("a provider overflow with no prefix and no known window summarizes all but the newest loop", async () => {
	const r = recorder();
	const items = [user("task"), ...loops(4, 50)];
	const next = await compactWorking(items, context(), { summarize: r.summarize }, true);
	assert.ok(next);
	assert.deepEqual(next, [items[0], next[1], ...items.slice(-2)]);
	assert.ok(isSummary(next[1]));
	// Forced again: only the new summary sits before the newest loop.
	assert.equal(await compactWorking(next, context(), { summarize: r.summarize }, true), undefined);
	// A request with a single loop has nothing older to summarize.
	const single = [user("task"), ...loops(1, 500)];
	assert.equal(await compactWorking(single, context(), { summarize: r.summarize }, true), undefined);
	assert.equal(r.seen.length, 1);
});

test("a call is never separated from its result when later replies reuse its id", async () => {
	// A note between call_0 and its result; the later call_0s must not free a cut inside that pair.
	const items = [
		user("go"),
		reply("a", ["call_0"]),
		note(pad("note", 300)),
		result("call_0", "ra"),
		reply("b", ["call_0"]),
		result("call_0", "rb"),
		reply("c", ["call_0"]),
		result("call_0", "rc"),
	];
	const r = recorder();
	const next = await compactWorking(items, context(), { summarize: r.summarize, keepRecentTokens: 200 }, true);
	assert.ok(next);
	assert.deepEqual(next.slice(2), items.slice(4));
	assert.deepEqual(r.seen, [items.slice(1, 4)]);
	assertPaired(next);
});

test("a failed or aborted summary of the request's loops leaves nothing half done", async () => {
	const items = [user(pad("old", 300)), reply(pad("old reply", 300)), user("now"), ...loops(8, 200)];
	const ctx = windowed(2000);
	const boom = new TauError("stream_error", "network down");
	let calls = 0;
	const second = (outcome: () => Promise<string>) => async () => (++calls % 2 === 1 ? "S" : outcome());
	const thrown = second(() => Promise.reject(boom));
	await assert.rejects(compactWorking(items, ctx, { summarize: thrown }, false), (e) => e === boom);
	await assert.rejects(compactWorking(items, ctx, { summarize: second(async () => " ") }, false), {
		code: "compaction_failed",
	});
	// Aborted during the prefix summary: the request's summary is never asked for.
	const abort = new AbortHandle();
	const r = recorder();
	const summarize = async (part: readonly ContextItem[]) => {
		abort.abort();
		return r.summarize(part);
	};
	const aborting = context({ signal: abort.signal, modelInfo: { id: "m", contextWindow: 2000 } });
	await assert.rejects(compactWorking(items, aborting, { summarize }, false), { code: "aborted" });
	assert.equal(r.seen.length, 1);
});
