// How full the context is (P74: moved with Agent.getContextUsage from the kernel's compaction-log
// tests): usage from before a compaction is not trusted afterwards (pi estimateProjectedContextTokens),
// and summary usage is billed.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AgentMessage,
	buildSessionProjection,
	emptyUsage,
	type SessionEntry,
	type Usage,
} from "@yophon/tau-kernel";
import { createOpenAICompatTransport, withPricing } from "@yophon/tau-providers";
import { fakePlatform, makeSseResponse, textTurn } from "../../kernel/test/helpers.ts";
import { contextUsage, estimateProjectedContextTokens } from "../src/index.ts";
import { compactingAgent, drain } from "./agents.ts";

function usage(total: number, cost = 0): Usage {
	return { ...emptyUsage(), input: total, totalTokens: total, cost: { ...emptyUsage().cost, total: cost } };
}

const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });
const assistant = (text: string, u = emptyUsage()): AgentMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-completions",
	provider: "p",
	model: "m",
	usage: u,
	stopReason: "stop",
	timestamp: 1,
});

function chain(items: (AgentMessage | Record<string, unknown>)[]): SessionEntry[] {
	return items.map((item, i) => {
		const base = { id: `e${i + 1}`, parentId: i === 0 ? null : `e${i}`, timestamp: "2026-10-16T00:00:00.000Z" };
		return ("role" in item ? { ...base, type: "message", message: item } : { ...base, ...item }) as SessionEntry;
	});
}

test("usage captured before a compaction is not trusted afterwards (pi estimateProjectedContextTokens)", () => {
	const entries = chain([
		user("q1"),
		assistant("a1", usage(90000)),
		user("q2"),
		assistant("a2", usage(95000)),
		{ type: "compaction", summary: "short", firstKeptEntryId: "e3", tokensBefore: 95000 },
	]);
	const estimate = estimateProjectedContextTokens(buildSessionProjection(entries), entries);
	assert.equal(estimate.lastUsageIndex, null);
	assert.ok(estimate.tokens < 1000, `estimate ${estimate.tokens} should reflect the compacted context`);
});

test("after /compact, stale usage in the kept tail no longer triggers a second compaction; summary usage is billed", async () => {
	const requests: unknown[] = [];
	const withUsage = (text: string, prompt: number, completion: number) => [
		{ choices: [{ delta: { content: text }, finish_reason: "stop" }] },
		{ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } },
	];
	const config = { baseUrl: "https://fake.test/v1", model: "fake", contextWindow: 70000 };
	const platform = fakePlatform(
		[
			makeSseResponse(withUsage("one", 100, 10)),
			makeSseResponse(withUsage("two", 60000, 10)),
			makeSseResponse(withUsage("## Goal\nsummary", 700, 50)), // history summary
			makeSseResponse(withUsage("## Original Request\nprefix", 300, 20)), // split-turn prefix
			makeSseResponse(textTurn("three")),
		],
		requests,
	);
	const {
		agent,
		compaction,
		events: log,
	} = await compactingAgent({
		// Threshold: 70000 - 16384 = 53616. Turn two reports 60010 and stays in the kept tail.
		config,
		compaction: { settings: { keepRecentTokens: 1 } },
		platform,
		// P77a: prices are the transport's (summary requests go through it too).
		transport: withPricing(createOpenAICompatTransport(config, platform), { inputPerMTok: 1, outputPerMTok: 1 }),
	});
	await drain(agent.prompt("first"), log);
	await drain(agent.prompt("second"), log);
	const before = agent.getSessionUsage().totalTokens;
	const result = await compaction.compact(agent);
	assert.ok(result?.usage);
	assert.equal(result.usage.totalTokens, 750 + 320, "both summarization calls are summed");
	assert.ok(result.usage.cost.total > 0, "pricing applies to summary calls");
	assert.equal(agent.getSessionUsage().totalTokens, before + 1070, "compaction never shrinks the session total");
	assert.ok(compaction.usage(agent).tokens < 1000, "the pre-compaction usage is no longer trusted");
	let compactedAgain = false;
	for (const event of await drain(agent.prompt("third"), log)) if (event.type === "compaction") compactedAgain = true;
	assert.equal(compactedAgain, false);
	assert.equal(requests.length, 5);
});

test("the context estimate carries the compaction reserve when the agent has a window (P49)", async () => {
	const { agent, compaction } = await compactingAgent({
		config: { baseUrl: "https://fake.test/v1", model: "m", contextWindow: 200_000 },
		platform: fakePlatform([makeSseResponse(textTurn("x"))]),
	});
	assert.equal(compaction.usage(agent).reserveTokens, 16_384);
	assert.equal(compaction.usage(agent).contextWindow, 200_000);
	const without = await compactingAgent({
		config: { baseUrl: "https://fake.test/v1", model: "m" },
		platform: fakePlatform([]),
	});
	assert.equal(without.compaction.usage(without.agent).reserveTokens, undefined);
	assert.equal(contextUsage(agent).reserveTokens, undefined, "the bare estimate has no reserve");
});
