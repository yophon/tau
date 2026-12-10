// createCompactor (P67): pi's settings, the window scaling, the summary model's route and
// output cap, the branch summary's reserve.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AgentMessage,
	type AssistantMessage,
	type ChatTransport,
	emptyUsage,
	type SessionEntry,
	type TransportRequest,
} from "@yophon/tau-kernel";
import { type CompleteRequest, completeOver } from "@yophon/tau-providers";
import { compactionSettingsForWindow, createCompactor, DEFAULT_COMPACTION_SETTINGS } from "../src/index.ts";

const assistant = (text: string): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-completions",
	provider: "p",
	model: "m",
	usage: emptyUsage(),
	stopReason: "stop",
	timestamp: 1,
});
const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });

function chain(items: AgentMessage[]): SessionEntry[] {
	return items.map(
		(message, i) =>
			({
				type: "message",
				id: `e${i + 1}`,
				parentId: i === 0 ? null : `e${i}`,
				timestamp: "2026-12-09T00:00:00.000Z",
				message,
			}) as SessionEntry,
	);
}

function scripted(text: string, requests: TransportRequest[]): ChatTransport {
	return async function* (request) {
		requests.push(request);
		yield { type: "response_end", message: assistant(text) };
	};
}

test("defaults are pi's; the threshold needs a window and scales with it", () => {
	const compactor = createCompactor();
	assert.equal(compactor.reserveTokens?.(200_000), DEFAULT_COMPACTION_SETTINGS.reserveTokens);
	assert.equal(
		compactor.reserveTokens?.(8192),
		compactionSettingsForWindow(DEFAULT_COMPACTION_SETTINGS, 8192).reserveTokens,
	);
	const usage = { tokens: 190_000, usageTokens: 0, trailingTokens: 190_000, lastUsageIndex: null };
	assert.equal(compactor.shouldCompact?.(usage), false, "no window, no threshold");
	assert.equal(compactor.shouldCompact?.({ ...usage, contextWindow: 200_000 }), true);
	assert.equal(compactor.shouldCompact?.({ ...usage, tokens: 100_000, contextWindow: 200_000 }), false);
	assert.equal(
		createCompactor({ settings: { enabled: false } }).shouldCompact?.({ ...usage, contextWindow: 200_000 }),
		false,
	);
});

test("prepare uses the window-scaled settings and finds nothing to compact inside the keep budget", () => {
	const compactor = createCompactor();
	const short = chain([user("q"), assistant("a")]);
	assert.equal(compactor.prepare(short, { contextWindow: 200_000 }), undefined);
	const keepOne = createCompactor({ settings: { keepRecentTokens: 1 } });
	const preparation = keepOne.prepare(chain([user("q1"), assistant("a1"), user("q2"), assistant("a2")]), {
		contextWindow: 8192,
	});
	assert.ok(preparation);
	assert.deepEqual(preparation.settings, {
		...compactionSettingsForWindow(DEFAULT_COMPACTION_SETTINGS, 8192),
		keepRecentTokens: 1,
	});
});

test("a summary model routes every summary request and sets their output cap", async () => {
	const own: TransportRequest[] = [];
	const cheap: TransportRequest[] = [];
	const routes: CompleteRequest["route"][] = [];
	const compactor = createCompactor({
		settings: { keepRecentTokens: 1 },
		summaryModel: { transport: scripted("CHEAP", cheap), model: "cheap-model", maxOutputTokens: 777 },
	});
	const preparation = compactor.prepare(chain([user("q1"), assistant("a1"), user("q2"), assistant("a2")]), {});
	assert.ok(preparation);
	const base = completeOver(scripted("OWN", own));
	const result = await compactor.compact(preparation, {
		reason: "manual",
		complete: (request) => {
			routes.push(request.route);
			return base(request);
		},
		maxOutputTokens: 50_000,
	});
	assert.match(result.summary, /^CHEAP/);
	assert.equal(own.length, 0);
	assert.equal(cheap[0]?.model, "cheap-model");
	assert.equal(cheap[0]?.maxTokens, 777, "the summary model's cap, not the agent model's");
	assert.equal(routes[0]?.model, "cheap-model");
});

test("without a summary model the agent model's output cap applies", async () => {
	const own: TransportRequest[] = [];
	const compactor = createCompactor({ settings: { keepRecentTokens: 1 } });
	const preparation = compactor.prepare(chain([user("q1"), assistant("a1"), user("q2"), assistant("a2")]), {});
	assert.ok(preparation);
	await compactor.compact(preparation, {
		reason: "manual",
		complete: completeOver(scripted("OWN", own)),
		maxOutputTokens: 4321,
	});
	assert.equal(own[0]?.maxTokens, 4321);
});

test("branch summaries: the branch reserve bounds the selection; details carry the file lists", async () => {
	const requests: TransportRequest[] = [];
	const big = "x".repeat(4000); // ~1000 tokens each
	const entries = chain([user(big), assistant(big), user("recent")]);
	// Window 3000, reserve 1500: the budget of 1500 tokens keeps the newest messages only.
	const narrow = createCompactor({ branchSummary: { reserveTokens: 1500 } });
	const summary = await narrow.summarizeBranch?.({
		entries,
		signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
		complete: completeOver(scripted("BRANCH", requests)),
		contextWindow: 3000,
	});
	assert.ok(summary?.summary.includes("BRANCH"));
	assert.deepEqual(summary?.details, { readFiles: [], modifiedFiles: [] });
	const prompt = requests[0]?.messages.at(-1);
	assert.ok(prompt?.role === "user" && typeof prompt.content === "string");
	assert.ok(prompt.content.includes("recent"));
	assert.equal(prompt.content.split(big).length - 1, 1, "only one of the two big messages fits");
	assert.equal(requests[0]?.maxTokens, 4096);
});
