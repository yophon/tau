// pi's compaction algorithm (P67: moved here from the kernel's compaction.test.ts,
// compaction-log.test.ts and p48.test.ts; the assertions are unchanged, the calls take a
// Complete instead of a transport).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AgentMessage,
	type AssistantMessage,
	type ChatTransport,
	emptyUsage,
	type JsonObject,
	messageText,
	type SessionEntry,
	type TransportRequest,
	type Usage,
} from "@yophon/tau-kernel";
import { completeOver } from "@yophon/tau-providers";
import {
	findCutPoint,
	generateBranchSummary,
	prepareCompaction,
	runCompaction,
	serializeConversation,
} from "../src/index.ts";

const SETTINGS = { enabled: true, reserveTokens: 16384, keepRecentTokens: 1 };

const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });
const assistant = (
	text: string,
	usage: Usage = emptyUsage(),
	stopReason: "stop" | "aborted" = "stop",
): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-completions",
	provider: "p",
	model: "m",
	usage,
	stopReason,
	timestamp: 1,
});
const toolCall = (args: JsonObject = { path: "big.txt" }): AgentMessage => ({
	...assistant(""),
	content: [{ type: "toolCall", id: "t1", name: "read", arguments: args }],
	stopReason: "toolUse",
});
const toolResult = (text: string): AgentMessage => ({
	role: "toolResult",
	toolCallId: "t1",
	toolName: "read",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 1,
});

/** Messages (and raw entries) as a parent chain e1, e2, … */
function chain(items: (AgentMessage | Record<string, unknown>)[]): SessionEntry[] {
	return items.map((item, i) => {
		const base = { id: `e${i + 1}`, parentId: i === 0 ? null : `e${i}`, timestamp: "2026-10-16T00:00:00.000Z" };
		return ("role" in item ? { ...base, type: "message", message: item } : { ...base, ...item }) as SessionEntry;
	});
}

function scripted(texts: string[], requests: TransportRequest[] = []): ChatTransport {
	let i = 0;
	return async function* (request) {
		requests.push(request);
		yield { type: "response_end", message: assistant(texts[i++] ?? "extra") };
	};
}

// --- from the kernel's compaction.test.ts ---

test("findCutPoint keeps recent budget and detects split turns", () => {
	const entries = chain([
		user("q1"),
		assistant("a1".repeat(2000)), // ~1000 tokens
		user("q2"),
		assistant("a2".repeat(2000)),
		toolResult("r".repeat(4000)), // ~1000 tokens, not a valid cut point
		assistant("a3"),
	]);
	// Tiny keep-budget: cut lands at the last valid cut point (assistant a3).
	const cut = findCutPoint(entries, 0, entries.length, 1);
	assert.equal(cut.firstKeptEntryIndex, 5);
	// a3 is not a user message → the turn starts at q2 (index 2) → split turn.
	assert.equal(cut.isSplitTurn, true);
	assert.equal(cut.turnStartIndex, 2);
	// Large keep-budget: everything is kept from the earliest cut point (q1), no split.
	const keepAll = findCutPoint(entries, 0, entries.length, 1_000_000);
	assert.equal(keepAll.firstKeptEntryIndex, 0);
	assert.equal(keepAll.isSplitTurn, false);
});

test("prepareCompaction uses the previous compaction summary for iterative updates", () => {
	const base = chain([user("old1"), assistant("olda")]);
	const compactionEntry: SessionEntry = {
		type: "compaction",
		id: "comp1",
		parentId: "e2",
		timestamp: "",
		summary: "OLD SUMMARY",
		firstKeptEntryId: "e2",
		tokensBefore: 123,
	};
	const later = chain([user("new1"), assistant("newa"), user("new2")]).map((entry, i) => ({
		...entry,
		id: `n${i + 1}`,
		parentId: i === 0 ? "comp1" : `n${i}`,
	}));
	const path = [...base, compactionEntry, ...later];
	const preparation = prepareCompaction(path, { enabled: true, reserveTokens: 16384, keepRecentTokens: 1 });
	assert.ok(preparation);
	assert.equal(preparation.previousSummary, "OLD SUMMARY");
	// Boundary starts at the previous firstKeptEntryId (e2), so old1 is not re-summarized.
	assert.ok(!preparation.messagesToSummarize.some((m) => messageText(m) === "old1"));
	assert.ok(preparation.messagesToSummarize.some((m) => messageText(m) === "new1"));
});

// --- from the kernel's compaction-log.test.ts (P22d: compaction runs on the session projection) ---

test("custom messages and branch summaries count toward the keep budget (pi 0.80.4)", () => {
	const big = "x".repeat(4000); // ~1000 tokens
	const entries = chain([
		user("q1"),
		assistant("a1"),
		{ type: "custom_message", customType: "note", content: big, display: true },
		user("q2"),
		assistant("a2"),
	]);
	// The custom message alone covers a 500-token budget: the cut lands on it, not before q1.
	const cut = findCutPoint(entries, 0, entries.length, 500);
	assert.equal(cut.firstKeptEntryIndex, 2);
});

test("an oversized tool-result tail keeps its tool call instead of summarizing nothing (pi 0.86.0, #9740)", () => {
	const entries = chain([user("q1"), assistant("a1"), user("q2"), toolCall(), toolResult("r".repeat(40000))]);
	const cut = findCutPoint(entries, 0, entries.length, 100);
	assert.equal(cut.firstKeptEntryIndex, 3, "cut at the tool call, not back at q1");
	assert.equal(cut.isSplitTurn, true);
	// Everything already inside the budget: nothing to summarize, no empty request.
	assert.equal(
		prepareCompaction(chain([user("q"), assistant("a")]), { ...SETTINGS, keepRecentTokens: 1e6 }),
		undefined,
	);
});

test("a split turn without earlier history carries the previous summary forward (pi 0.86.0)", async () => {
	// C1 cut exactly at the run's user message; the same run kept growing, and C2 splits it.
	const entries = chain([
		user("old"),
		assistant("old answer"),
		user("long task"),
		{ type: "compaction", summary: "SUMMARY-ONE", firstKeptEntryId: "e3", tokensBefore: 10 },
		toolCall(),
		toolResult("done"),
		assistant("step two"),
	]);
	const preparation = prepareCompaction(entries, SETTINGS);
	assert.ok(preparation);
	assert.equal(preparation.isSplitTurn, true);
	assert.equal(preparation.messagesToSummarize.length, 0);
	const requests: TransportRequest[] = [];
	const result = await runCompaction(completeOver(scripted(["PREFIX"], requests)), preparation);
	assert.equal(requests.length, 1, "only the turn-prefix call");
	assert.ok(result.summary.startsWith("SUMMARY-ONE"), result.summary);
	// pi 0.87.1 prompt structure.
	const prompt = requests[0].messages.at(-1);
	assert.ok(prompt?.role === "user" && typeof prompt.content === "string");
	assert.ok(prompt.content.startsWith("# Conversation\n"));
	assert.ok(prompt.content.includes("\n\n# Instructions\nThe messages above are earlier context"));
});

test("summary serialization omits thinking and system messages (pi 1.2.0)", () => {
	const text = serializeConversation([
		{ role: "system", content: "", sections: { prompt: "SECRET PROMPT" }, timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "long private reasoning" },
				{ type: "text", text: "visible" },
			],
			api: "a",
			provider: "p",
			model: "m",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: 1,
		},
	]);
	assert.equal(text, "[Assistant]: visible");
});

// --- from the kernel's p48.test.ts (P48a: summaries use the model's output limit) ---

test("a split-turn compaction sends the output limit on both requests and /compact's focus to the prefix (pi 1.4)", async () => {
	const entries = chain([
		user("old"),
		assistant("old answer"),
		user("task"),
		toolCall({}),
		toolResult("done"),
		assistant("step"),
	]);
	const preparation = prepareCompaction(entries, SETTINGS);
	assert.ok(preparation?.isSplitTurn);
	assert.ok(preparation.messagesToSummarize.length > 0);

	const requests: TransportRequest[] = [];
	await runCompaction(
		completeOver(scripted(["HISTORY", "PREFIX"], requests)),
		preparation,
		"keep the file names",
		32000,
	);
	assert.equal(requests.length, 2);
	assert.deepEqual(
		requests.map((request) => request.maxTokens),
		[32000, 32000],
	);
	const prefixPrompt = requests[1].messages.at(-1);
	assert.ok(prefixPrompt?.role === "user" && typeof prefixPrompt.content === "string");
	assert.ok(prefixPrompt.content.endsWith("\n\nAdditional focus: keep the file names"), prefixPrompt.content);

	// Unknown output limit: the reserveTokens shares as before (P48 confirm 2a).
	const fallback: TransportRequest[] = [];
	await runCompaction(completeOver(scripted(["HISTORY", "PREFIX"], fallback)), preparation);
	assert.deepEqual(
		fallback.map((request) => request.maxTokens),
		[Math.floor(0.8 * 16384), Math.floor(0.5 * 16384)],
	);
	const plainPrefix = fallback[1].messages.at(-1);
	assert.ok(plainPrefix?.role === "user" && typeof plainPrefix.content === "string");
	assert.ok(!plainPrefix.content.includes("Additional focus"));
});

test("branch summaries use the output limit when known, else 4096", async () => {
	const entries = chain([user("explore"), assistant("found it")]);
	const requests: TransportRequest[] = [];
	await generateBranchSummary(completeOver(scripted(["S1"], requests)), entries, { maxTokens: 64000 });
	await generateBranchSummary(completeOver(scripted(["S2"], requests)), entries);
	assert.deepEqual(
		requests.map((request) => request.maxTokens),
		[64000, 4096],
	);
});
