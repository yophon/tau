import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type CompactionPreparation,
	createCompactor,
	SUMMARIZATION_SYSTEM_PROMPT,
	shouldCompact,
} from "../../ext-compaction/src/index.ts";
import { InMemorySessionRepo } from "../../sessions/src/index.ts";
import { Agent } from "../src/agent.ts";
import { estimateContextTokens, estimateStringTokens, estimateTokens } from "../src/context-usage.ts";
import { type Extension, ExtensionRegistry } from "../src/extensions.ts";
import { type AgentMessage, emptyUsage, messageText, type Usage } from "../src/messages.ts";
import { restoreSession, SessionRecorder } from "../src/session.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, textTurn } from "./helpers.ts";

function usageOf(totalTokens: number): Usage {
	return { ...emptyUsage(), input: totalTokens, totalTokens };
}

function userMsg(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 0 };
}

function assistantMsg(text: string, usage = emptyUsage(), stopReason: "stop" | "aborted" = "stop"): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "test",
		model: "m",
		usage,
		stopReason,
		timestamp: 0,
	};
}

test("token estimation: CJK-aware weighting (P14 deviation from pi's chars/4)", () => {
	assert.equal(estimateStringTokens(""), 0);
	assert.equal(estimateStringTokens("abcd"), 1); // ASCII keeps chars/4
	assert.equal(estimateStringTokens("你好世界"), 4); // 1 token per CJK char
	assert.equal(estimateStringTokens("こんにちは"), 5); // kana counts as CJK
	assert.equal(estimateStringTokens("한국어"), 3); // hangul counts as CJK
	assert.equal(estimateStringTokens("你好, world!"), 2 + Math.ceil(8 / 4)); // mixed: 2 CJK + 8 ASCII
	assert.equal(estimateStringTokens("👍"), 1); // surrogate pair: 2 units → non-CJK bucket, no throw
	assert.equal(estimateTokens(userMsg("你".repeat(400))), 400);

	// The point of the deviation: a 400-char Chinese message estimates 400 tokens,
	// not 100 — under chars/4 this window would NOT trigger compaction (100 < 300)
	// and the context would silently overflow.
	const settings = { enabled: true, reserveTokens: 200, keepRecentTokens: 1 };
	assert.equal(shouldCompact(estimateContextTokens([userMsg("你".repeat(400))]).tokens, 500, settings), true);
	assert.equal(shouldCompact(100, 500, settings), false);
});

test("token estimation: weighted heuristic, last valid usage wins, aborted usage skipped", () => {
	assert.equal(estimateTokens(userMsg("a".repeat(400))), 100);
	const messages = [
		userMsg("x".repeat(400)),
		assistantMsg("ok", usageOf(5000)),
		assistantMsg("bad", usageOf(9999), "aborted"),
		userMsg("y".repeat(40)),
	];
	const estimate = estimateContextTokens(messages);
	assert.equal(estimate.usageTokens, 5000);
	assert.equal(estimate.lastUsageIndex, 1);
	// Trailing: aborted assistant ("bad" ≈ 1) + user (40/4 = 10).
	assert.equal(estimate.tokens, 5000 + estimate.trailingTokens);
	assert.ok(estimate.trailingTokens >= 11);
	assert.equal(
		shouldCompact(estimate.tokens, 30000, { enabled: true, reserveTokens: 16384, keepRecentTokens: 1 }),
		false,
	);
	assert.equal(
		shouldCompact(estimate.tokens, 20000, { enabled: true, reserveTokens: 16384, keepRecentTokens: 1 }),
		true,
	);
	assert.equal(
		shouldCompact(estimate.tokens, 20000, { enabled: false, reserveTokens: 16384, keepRecentTokens: 1 }),
		false,
	);
});

test("agent auto-compacts between turns when the threshold is exceeded", async () => {
	const requests: unknown[] = [];
	const bigUsageTurn = [
		{ choices: [{ delta: { content: "big answer" }, finish_reason: "stop" }] },
		{ choices: [], usage: { prompt_tokens: 60000, completion_tokens: 10, total_tokens: 60010 } },
	];
	const platform = fakePlatform(
		[
			makeSseResponse(bigUsageTurn), // prompt 1 turn
			makeSseResponse(textTurn("MOCK-SUMMARY")), // summarization call
			makeSseResponse(textTurn("after compaction")), // prompt 2 turn
		],
		requests,
	);
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake", contextWindow: 50000 },
			platform,
			compactor: createCompactor({ settings: { keepRecentTokens: 1 } }),
		}),
	);
	for await (const _event of agent.prompt("first question")) {
		// drain
	}
	const events: string[] = [];
	for await (const event of agent.prompt("second question")) {
		events.push(event.type);
	}
	assert.ok(events.includes("compaction"), events.join(","));

	// Request 2 is the summarization call with pi's verbatim system prompt.
	const summarizationRequest = requests[1] as { messages: { role: string; content: string }[] };
	assert.equal(summarizationRequest.messages[0].role, "system");
	assert.equal(summarizationRequest.messages[0].content, SUMMARIZATION_SYSTEM_PROMPT);
	assert.ok(summarizationRequest.messages[1].content.includes("<conversation>"));
	// P14: identifier-preservation clause appended to pi's verbatim prompt.
	assert.ok(summarizationRequest.messages[1].content.includes("Preserve all opaque identifiers exactly as written"));

	// Request 3 carries the summary instead of the old history.
	const finalRequest = requests[2] as { messages: { role: string; content: string | null }[] };
	assert.ok(finalRequest.messages.some((m) => m.role === "user" && m.content?.includes("MOCK-SUMMARY")));
	assert.ok(!finalRequest.messages.some((m) => m.content === "first question"));
	assert.equal(agent.messages[0].role, "compactionSummary");
});

// P14: a Chinese-heavy conversation must trigger auto-compaction at the weighted
// estimate (1 token/CJK char). Under pi's chars/4 the same window would not
// trigger (400 chars → ~100 tokens < threshold of 300) and the context would
// silently overflow. tokensBefore ≥ 400 is the decisive assertion: chars/4
// could never report that number for this conversation.
test("auto-compaction triggers on CJK-weighted estimate where chars/4 would not", async () => {
	const requests: { messages?: { role: string; content: string }[] }[] = [];
	const responses = [
		makeSseResponse(textTurn("MOCK-RESPONSE-1")),
		makeSseResponse(textTurn("MOCK-RESPONSE-2")),
		makeSseResponse(textTurn("MOCK-RESPONSE-3")),
		makeSseResponse(textTurn("MOCK-RESPONSE-4")),
	];
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake", contextWindow: 500 },
			platform: fakePlatform(responses, requests),
			compactor: createCompactor({ settings: { reserveTokens: 200, keepRecentTokens: 1 } }),
		}),
	);
	let compaction: { tokensBefore: number } | undefined;
	for await (const event of agent.prompt("你".repeat(400))) {
		if (event.type === "compaction") compaction ??= event.result;
	}
	for await (const event of agent.prompt("第二个问题")) {
		if (event.type === "compaction") compaction ??= event.result;
	}
	assert.ok(compaction, "expected auto-compaction to trigger on CJK-weighted estimate");
	assert.ok(compaction.tokensBefore >= 400, `tokensBefore ${compaction.tokensBefore} should reflect 1 token/CJK char`);
	// The big message can stay in the kept tail and re-trip the threshold next turn;
	// since P22 a turn with nothing left to summarize skips compaction instead of
	// sending an empty summary request (pi 0.86.0 guard).
	const summaryRequests = requests.filter((r) => r.messages?.[0]?.content === SUMMARIZATION_SYSTEM_PROMPT);
	assert.ok(summaryRequests.length >= 1);
});

test("session_before_compact can cancel or take over compaction", async () => {
	const cancelling: Extension = (api) => {
		api.on("session_before_compact", () => ({ cancel: true }));
	};
	const platform = fakePlatform([makeSseResponse(textTurn("ok"))]);
	const cancelAgent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake" },
			platform,
			extensions: await ExtensionRegistry.load([cancelling]),
			compactor: createCompactor(),
		}),
	);
	for await (const _event of cancelAgent.prompt("hi")) {
		// drain
	}
	assert.equal(await cancelAgent.compact(), undefined);

	const seen: { fromExtension: boolean }[] = [];
	const takeover: Extension = (api) => {
		api.on("session_before_compact", (event) => ({
			result: {
				summary: "EXT-SUMMARY",
				// P67: the preparation is the compactor's own (createCompactor's CompactionPreparation).
				firstKeptEntryId: (event.preparation as CompactionPreparation).firstKeptEntryId,
				tokensBefore: 42,
			},
		}));
		api.on("session_compact", (event) => {
			seen.push({ fromExtension: event.fromExtension });
		});
	};
	const takeoverPlatform = fakePlatform([makeSseResponse(bigTextTurn())]);
	const takeoverAgent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake" },
			platform: takeoverPlatform,
			extensions: await ExtensionRegistry.load([takeover]),
			compactor: createCompactor({ settings: { keepRecentTokens: 1 } }),
		}),
	);
	for await (const _event of takeoverAgent.prompt("hi")) {
		// drain
	}
	const result = await takeoverAgent.compact();
	assert.equal(result?.summary, "EXT-SUMMARY");
	assert.deepEqual(seen, [{ fromExtension: true }]); // no summarization request was made
	assert.equal(takeoverAgent.messages[0].role, "compactionSummary");
});

function bigTextTurn(): unknown[] {
	return textTurn("x".repeat(200));
}

test("compaction entry persists and --continue-style restore rebuilds summary + kept", async () => {
	const requests: unknown[] = [];
	const platform = fakePlatform(
		[makeSseResponse(textTurn("answer one")), makeSseResponse(textTurn("MOCK-SUMMARY"))],
		requests,
	);
	const repo = new InMemorySessionRepo(platform, "/test");
	const store = await repo.create();
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake" },
			platform,
			session: await SessionRecorder.open(store),
			compactor: createCompactor({ settings: { keepRecentTokens: 1 } }),
		}),
	);
	for await (const _event of agent.prompt("question one")) {
		// drain
	}
	const result = await agent.compact();
	assert.ok(result);

	const restored = await restoreSession(store);
	assert.equal(restored.messages[0].role, "compactionSummary");
	assert.ok(messageText(restored.messages[0]).includes("MOCK-SUMMARY"));
	// Kept segment follows the summary; roles align with the in-memory rewrite.
	assert.deepEqual(
		restored.messages.map((m) => m.role),
		agent.messages.map((m) => m.role),
	);
});
