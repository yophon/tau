import assert from "node:assert/strict";
import { test } from "node:test";
// Compaction on an agent (moved from the kernel's tests in P74: the kernel no longer compacts) and
// the kernel's token estimation it reads.
import {
	type AgentMessage,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	type Extension,
	emptyUsage,
	estimateContextTokens,
	estimateStringTokens,
	estimateTokens,
	getCurrentSystemPrompt,
	messageText,
	restoreSession,
	SessionRecorder,
	type TransportRequest,
	type Usage,
} from "@yophon/tau-kernel";
import { fakePlatform, makeSseResponse, textTurn } from "../../kernel/test/helpers.ts";
import { InMemorySessionRepo } from "../../sessions/src/index.ts";
import { type CompactionPreparation, SUMMARIZATION_SYSTEM_PROMPT, shouldCompact } from "../src/index.ts";
import { compactingAgent, drain } from "./agents.ts";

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
	const { agent, events: log } = await compactingAgent({
		config: { baseUrl: "https://fake.test/v1", model: "fake", contextWindow: 50000 },
		platform,
		compaction: { settings: { keepRecentTokens: 1 } },
	});
	await drain(agent.prompt("first question"), log);
	const events = (await drain(agent.prompt("second question"), log)).map((event) => event.type);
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
	const { agent, events: log } = await compactingAgent({
		config: { baseUrl: "https://fake.test/v1", model: "fake", contextWindow: 500 },
		platform: fakePlatform(responses, requests),
		compaction: { settings: { reserveTokens: 200, keepRecentTokens: 1 } },
	});
	let compaction: { tokensBefore: number } | undefined;
	for (const event of await drain(agent.prompt("你".repeat(400)), log)) {
		if (event.type === "compaction") compaction ??= event.result;
	}
	for (const event of await drain(agent.prompt("第二个问题"), log)) {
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
	const cancelling_ = await compactingAgent({
		config: { baseUrl: "https://fake.test/v1", model: "fake" },
		platform,
		after: [cancelling],
	});
	const cancelAgent = cancelling_.agent;
	await drain(cancelAgent.prompt("hi"));
	assert.equal(await cancelling_.compaction.compact(cancelAgent), undefined);

	const seen: { fromExtension: boolean }[] = [];
	const takeover: Extension = (api) => {
		api.on("session_before_compact", (event) => ({
			result: {
				summary: "EXT-SUMMARY",
				// P67: the preparation is the policy's own (createCompactor's CompactionPreparation).
				firstKeptEntryId: (event.preparation as CompactionPreparation).firstKeptEntryId,
				tokensBefore: 42,
			},
		}));
		api.on("session_compact", (event) => {
			seen.push({ fromExtension: event.fromExtension });
		});
	};
	const takeoverPlatform = fakePlatform([makeSseResponse(bigTextTurn())]);
	const takingOver = await compactingAgent({
		config: { baseUrl: "https://fake.test/v1", model: "fake" },
		platform: takeoverPlatform,
		after: [takeover],
		compaction: { settings: { keepRecentTokens: 1 } },
	});
	const takeoverAgent = takingOver.agent;
	await drain(takeoverAgent.prompt("hi"));
	const result = await takingOver.compaction.compact(takeoverAgent);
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
	const { agent, compaction } = await compactingAgent({
		config: { baseUrl: "https://fake.test/v1", model: "fake" },
		platform,
		session: await SessionRecorder.open(store),
		compaction: { settings: { keepRecentTokens: 1 } },
	});
	await drain(agent.prompt("question one"));
	const result = await compaction.compact(agent);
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

// P48a (pi 1.4; moved from the kernel's p48 tests in P74): summaries use the model's output limit.
test("the agent's compaction uses config.maxOutputTokens and follows setModel", async () => {
	const requests: { max_tokens?: number; messages: { content: unknown }[] }[] = [];
	// Summary requests answer with a summary, turns with text, however many each compaction makes.
	const reply = async (init?: { body?: string }) =>
		makeSseResponse(
			textTurn(String(init?.body).includes(SUMMARIZATION_SYSTEM_PROMPT.slice(0, 40)) ? "SUMMARY" : "answer"),
		);
	const platform = fakePlatform(
		Array.from({ length: 12 }, () => reply),
		requests,
	);
	const { agent, compaction } = await compactingAgent({
		config: { baseUrl: "https://fake.test/v1", model: "m1", maxOutputTokens: 32000 },
		platform,
		compaction: { settings: { keepRecentTokens: 1 } },
	});
	const drain = async (text: string) => {
		for await (const _event of agent.prompt(text)) {
			// drain
		}
	};
	const summaryCaps = () =>
		requests.filter((request) => request.messages[0]?.content === SUMMARIZATION_SYSTEM_PROMPT).map((r) => r.max_tokens);
	await drain("first");
	await drain("second");
	assert.ok(await compaction.compact(agent));
	const first = summaryCaps();
	assert.ok(first.length > 0);
	assert.ok(
		first.every((cap) => cap === 32000),
		JSON.stringify(first),
	);

	// A switch to a model whose limit is unknown clears it: the reserveTokens shares again.
	agent.setModel("m2", { maxOutputTokens: undefined });
	await drain("third");
	await drain("fourth");
	assert.ok(await compaction.compact(agent));
	const later = summaryCaps().slice(first.length);
	assert.ok(later.length > 0);
	assert.ok(
		later.every((cap) => cap !== undefined && cap < 32000),
		JSON.stringify(later),
	);
});

/** An assistant message for the scripted transport below. */
function assistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "fake-protocol",
		provider: "fake-provider",
		model: "fake-model",
		usage: emptyUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}

// Moved from the kernel's transport tests (P74).
test("manual compaction issues its summarization request through the same transport", async () => {
	const requests: TransportRequest[] = [];
	const chatTurn: ChatStreamEvent[] = [
		{ type: "text_delta", delta: "reply" },
		{ type: "response_end", message: assistantMessage([{ type: "text", text: "reply" }], "stop") },
	];
	const summaryTurn: ChatStreamEvent[] = [
		{ type: "response_end", message: assistantMessage([{ type: "text", text: "## Goal\nsummarized" }], "stop") },
	];
	const turns = [chatTurn, summaryTurn];
	const transport: ChatTransport = async function* (request) {
		requests.push(request);
		yield* turns[requests.length - 1] ?? [];
	};
	const { agent, compaction } = await compactingAgent({
		config: { baseUrl: "https://unused.test/v1", model: "fake-model" },
		transport,
		platform: fakePlatform([]),
		// Keep almost nothing, so the single exchange has something to summarize: with
		// everything inside the keep budget, compaction is a no-op (pi 0.86.0 guard).
		compaction: { settings: { keepRecentTokens: 1 } },
	});
	await drain(agent.prompt("hello"));
	const result = await compaction.compact(agent);
	assert.ok(result, "compaction should run");
	assert.ok(result.summary.includes("summarized"));

	// The summarization request went through the transport with the verbatim
	// pi system prompt and an explicit output cap.
	assert.equal(requests.length, 2);
	assert.equal(getCurrentSystemPrompt(requests[1].messages), SUMMARIZATION_SYSTEM_PROMPT);
	assert.ok(typeof requests[1].maxTokens === "number" && requests[1].maxTokens > 0);
});
