// P89: the editable working copy's window budget (compactWorking, isOverflow).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AbortHandle,
	type AssistantMessage,
	type ChatTransport,
	type ExtensionContext,
	emptyUsage,
	TauError,
	type TransportRequest,
	type TurnEndEvent,
	type UsageEntryInput,
} from "@yophon/tau-kernel";
import { compactWorking, EDITABLE_SUMMARY_TYPE, isOverflow } from "../src/editable-budget.ts";
import type { ContextItem } from "../src/editable-items.ts";

const pad = (label: string, tokens: number) => `${label} ${"x".repeat(tokens * 4)}`;
const user = (text: string): ContextItem => ({ role: "user", content: text, timestamp: 1 });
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

/** Old turns, then a recent turn whose tool call and results must stay together. */
const working = (): ContextItem[] => [
	user(pad("old-1", 600)),
	reply(pad("old-2", 600)),
	user(pad("mid", 200)),
	reply("calling", ["c1", "c2"]),
	result("c1", pad("r1", 200)),
	result("c2", pad("r2", 200)),
	user("latest"),
];

function context(extra: Partial<ExtensionContext> = {}): ExtensionContext {
	return { messages: [], getSystemPrompt: () => "system rules", ...extra };
}

/** A summarize that records what it was given. */
function recorder(text = "S") {
	const seen: ContextItem[][] = [];
	const summarize = async (items: readonly ContextItem[]) => {
		seen.push([...items]);
		return text;
	};
	return { seen, summarize };
}

test("nothing is due: no window, no threshold, not forced", async () => {
	const r = recorder();
	assert.equal(await compactWorking(working(), context(), { summarize: r.summarize }, false), undefined);
	// A large window with room left is not due either.
	const roomy = context({ modelInfo: { id: "m", contextWindow: 200_000 } });
	assert.equal(await compactWorking(working(), roomy, { summarize: r.summarize }, false), undefined);
	assert.equal(r.seen.length, 0);
});

test("near the window: older items are summarized, the recent suffix kept with its tool pairs", async () => {
	const items = working();
	const snapshot = structuredClone(items);
	const r = recorder("the gist");
	// 2000-token window (~1810 used): the default reserve and keep scale to 500 each.
	const ctx = context({ modelInfo: { id: "m", contextWindow: 2000 } });
	const next = await compactWorking(items, ctx, { summarize: r.summarize }, false);
	assert.ok(next);
	assert.deepEqual(items, snapshot, "the input is not mutated");
	const [summary, ...kept] = next;
	assert.equal(summary.role === "custom" && summary.customType, EDITABLE_SUMMARY_TYPE);
	assert.match(String(summary.role === "custom" && summary.content), /the gist/);
	assert.deepEqual(kept, items.slice(2));
	assert.deepEqual(r.seen, [items.slice(0, 2)]);
	// A keep budget reached inside the tool results moves the cut past them, never between call and result;
	// the summarizer still gets the whole prefix, the oldest instruction included.
	const tight = await compactWorking(items, ctx, { summarize: r.summarize, keepRecentTokens: 250 }, false);
	assert.ok(tight);
	assert.deepEqual(tight.slice(1), [items[6]]);
	assert.deepEqual(r.seen[1], items.slice(0, 6));
});

test("the session log is not resurrected; a lone earlier summary is not re-summarized", async () => {
	const r = recorder("first");
	const removed = user("removed-by-the-model");
	const ctx = context({ messages: [removed, ...working()] });
	const once = await compactWorking(working(), ctx, { summarize: r.summarize, keepRecentTokens: 1 }, true);
	assert.ok(once);
	assert.ok(!r.seen.flat().includes(removed) && !once.includes(removed));
	// Forced again: the only thing before the newest safe cut is the summary itself.
	assert.equal(await compactWorking(once, ctx, { summarize: r.summarize, keepRecentTokens: 1 }, true), undefined);
	// With new work after it, the earlier summary is carried into the next one.
	const grown = [...once, reply(pad("more", 300)), user("next")];
	const twice = await compactWorking(grown, ctx, { summarize: r.summarize, keepRecentTokens: 1 }, true);
	assert.ok(twice);
	assert.deepEqual(r.seen[1], grown.slice(0, -1));
	assert.equal(r.seen.length, 2);
});

test("invalid numeric budgets are rejected before anything runs", async () => {
	const r = recorder();
	for (const bad of [
		{ reserveTokens: -1 },
		{ keepRecentTokens: Number.NaN },
		{ thresholdTokens: 0 },
		{ thresholdTokens: Number.POSITIVE_INFINITY },
		{ reserveTokens: 1.5 },
	])
		await assert.rejects(compactWorking(working(), context(), { ...bad, summarize: r.summarize }, true), {
			code: "invalid_options",
		});
	assert.equal(r.seen.length, 0);
});

test("forced (a provider overflow) when everything fits the keep budget: the newest safe cut", async () => {
	const items = working();
	const r = recorder();
	const next = await compactWorking(items, context(), { summarize: r.summarize, keepRecentTokens: 100_000 }, true);
	assert.ok(next);
	assert.deepEqual(next.slice(1), [items[6]]);
	assert.equal(r.seen[0].length, 6);
});

test("the latest user request is never summarized; a trailing note alone is never the kept suffix", async () => {
	const note: ContextItem = { role: "custom", customType: "editable_note", content: "n", display: false, timestamp: 1 };
	const r = recorder();
	const kept = async (items: ContextItem[]) =>
		(await compactWorking(items, context(), { keepRecentTokens: 1, summarize: r.summarize }, true))?.slice(1);
	// The overflow retry: the note after the current prompt is not the cut.
	const prompt = [user(pad("old", 600)), user("big"), note];
	assert.deepEqual(await kept(prompt), prompt.slice(1));
	// A current turn over the keep budget stays whole, its tool pair included; history before the prompt goes.
	const turn = [user(pad("old", 600)), user("now"), reply("calling", ["c1"]), result("c1", pad("r", 300))];
	assert.deepEqual(await kept(turn), turn.slice(1));
	// No user message: the newest non-custom item bounds the cut, the tool pair kept with the note.
	const bare = [reply(pad("old", 600)), reply("calling", ["c1"]), result("c1", "r"), note];
	assert.deepEqual(await kept(bare), bare.slice(1));
	assert.deepEqual(r.seen, [prompt.slice(0, 1), turn.slice(0, 1), bare.slice(0, 1)]);
	// The prompt first: nothing before it to summarize.
	assert.equal(await compactWorking([user("big"), note], context(), { summarize: r.summarize }, true), undefined);
	assert.equal(r.seen.length, 3);
});

test("forced with no safe cut makes no progress and returns undefined", async () => {
	const items: ContextItem[] = [reply("calling", ["c1"]), result("c1", pad("r", 500))];
	const r = recorder();
	assert.equal(await compactWorking(items, context(), { summarize: r.summarize }, true), undefined);
	assert.equal(r.seen.length, 0);
});

test("opt-in rolling threshold without a known window", async () => {
	const r = recorder();
	const budget = { summarize: r.summarize, thresholdTokens: 1000, keepRecentTokens: 300 };
	const next = await compactWorking(working(), context(), budget, false);
	assert.ok(next);
	assert.equal(r.seen.length, 1);
	assert.equal(await compactWorking(working(), context(), { ...budget, thresholdTokens: 10_000 }, false), undefined);
});

test("failed summaries: empty, not shrinking, thrown", async () => {
	const ctx = context();
	const keep = { keepRecentTokens: 1 };
	await assert.rejects(compactWorking(working(), ctx, { ...keep, summarize: async () => "  " }, true), {
		code: "compaction_failed",
	});
	await assert.rejects(compactWorking(working(), ctx, { ...keep, summarize: async () => pad("huge", 5000) }, true), {
		code: "compaction_failed",
	});
	const boom = new TauError("stream_error", "network down");
	await assert.rejects(
		compactWorking(working(), ctx, { ...keep, summarize: async () => Promise.reject(boom) }, true),
		(error) => error === boom,
	);
});

test("an aborted operation does not summarize", async () => {
	const abort = new AbortHandle();
	abort.abort();
	const r = recorder();
	await assert.rejects(compactWorking(working(), context({ signal: abort.signal }), { summarize: r.summarize }, true), {
		code: "aborted",
	});
	assert.equal(r.seen.length, 0);
});

test("an abort during the summary discards it", async () => {
	const abort = new AbortHandle();
	const summarize = async () => {
		abort.abort();
		return "S";
	};
	await assert.rejects(compactWorking(working(), context({ signal: abort.signal }), { summarize }, true), {
		code: "aborted",
	});
});

/** An agent channel whose transport records each request and answers with a summary. */
function channel(contextWindow: number) {
	const requests: TransportRequest[] = [];
	const nextOptions: unknown[] = [];
	const usages: UsageEntryInput[] = [];
	const usage = { ...emptyUsage(), input: 7, output: 3 };
	const transport: ChatTransport = (request) =>
		(async function* () {
			requests.push(request);
			const text = `## Goal\nship it ${requests.length}`;
			yield { type: "response_end", message: { ...reply(text), usage } } as never;
		})();
	const ctx = context({
		messages: [user("removed-by-the-model")],
		modelInfo: { id: "m", contextWindow, maxOutputTokens: 50 },
		nextRequest: async (options) => {
			nextOptions.push(options);
			return { transport, request: { messages: [], model: "m1" }, labels: { provider: "prov", api: "x" } };
		},
		appendUsage: async (entry) => {
			usages.push(entry);
		},
	});
	const prompts = () =>
		requests.map((request) => {
			assert.deepEqual(
				request.messages.map((m) => m.role),
				["system", "user"],
			);
			const message = request.messages[1];
			return message.role === "user" ? String(message.content) : "";
		});
	return { ctx, requests, nextOptions, usages, usage, prompts };
}

test("default summary: one context-free request over the agent's channel, usage recorded", async () => {
	const c = channel(8000);
	const next = await compactWorking(working(), c.ctx, {}, true);
	assert.ok(next);
	assert.deepEqual(c.nextOptions, [{ context: false }]);
	assert.equal(c.requests.length, 1);
	assert.equal(c.requests[0].cacheRetention, "none");
	assert.equal(c.requests[0].maxTokens, 50);
	const [prompt] = c.prompts();
	assert.match(prompt, /old-1[\s\S]*old-2[\s\S]*r2/);
	assert.doesNotMatch(prompt, /latest|system rules|removed-by-the-model/);
	assert.match(String(next[0].role === "custom" && next[0].content), /ship it 1/);
	assert.deepEqual(c.usages, [{ kind: EDITABLE_SUMMARY_TYPE, provider: "prov", model: "m1", usage: c.usage }]);
	// A zero reserve still asks for at least one output token.
	const zero = channel(8000);
	assert.ok(await compactWorking(working(), zero.ctx, { reserveTokens: 0 }, true));
	assert.equal(zero.requests[0].maxTokens, 1);
});

test("default summary: a prefix too large for one request is folded in order, nothing dropped", async () => {
	// 2000-token window: 1500 tokens of request room; old-1 and old-2 (600 each) cannot share one.
	const c = channel(2000);
	const items = working();
	const next = await compactWorking(items, c.ctx, {}, false);
	assert.ok(next);
	assert.deepEqual(next.slice(1), items.slice(2));
	const [first, second] = c.prompts();
	assert.equal(c.requests.length, 2);
	assert.match(first, /old-1/);
	assert.doesNotMatch(first, /old-2|previous-summary/);
	assert.match(second, /old-2[\s\S]*<previous-summary>\n## Goal\nship it 1/);
	assert.match(String(next[0].role === "custom" && next[0].content), /ship it 2/);
	assert.equal(c.usages.length, 2);
});

test("default summary: an item no request can carry fails without sending anything", async () => {
	const c = channel(2000);
	const items = [user(pad("huge", 1400)), user("latest")];
	await assert.rejects(compactWorking(items, c.ctx, {}, true), { code: "compaction_failed" });
	assert.equal(c.requests.length, 0);
});

test("isOverflow reads the turn's failure", () => {
	const failed = (errorMessage: string, outcome = "error") =>
		({ outcome, message: { ...reply(""), stopReason: "error", errorMessage } }) as unknown as TurnEndEvent;
	assert.equal(isOverflow(failed("prompt is too long: 300000 tokens")), true);
	assert.equal(isOverflow(failed("fetch failed")), false);
	assert.equal(isOverflow(failed("prompt is too long", "completed")), false);
});
