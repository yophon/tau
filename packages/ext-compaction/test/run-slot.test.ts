// Compaction's run slot (P23a; P74: moved from the kernel's run-slot tests): abort races around a
// loop compaction, summaries that fail closed, a manual compaction that no longer holds the agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AgentMessage,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	type Extension,
	emptyUsage,
	type StopReason,
	TauError,
	type TransportRequest,
} from "@yophon/tau-kernel";
// P78: /tree's navigation is @yophon/tau-sessions' (was Agent.navigateTo).
import { createTreeNavigation } from "@yophon/tau-sessions";
import { fakePlatform, makeSseResponse, TestAbortController, textTurn } from "../../kernel/test/helpers.ts";
import type { CompactionEvent } from "../src/index.ts";
import { compactionSettingsForWindow, DEFAULT_COMPACTION_SETTINGS } from "../src/index.ts";
import { type CompactingAgent, compactingAgent, drain } from "./agents.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake" };

function reply(text: string, stopReason: StopReason = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: text === "" ? [] : [{ type: "text", text }],
		api: "openai-completions",
		provider: "openai-compat",
		model: "fake",
		usage: emptyUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}

type Step = (request: TransportRequest) => AsyncGenerator<ChatStreamEvent>;

/** Transport answering each call with the next step; records every request. */
function scripted(steps: Step[], requests: TransportRequest[] = []): ChatTransport {
	let call = 0;
	return (request) => {
		requests.push(request);
		const step = steps[call++];
		if (!step) throw new Error(`transport ran out of steps (call ${call})`);
		return step(request);
	};
}

const answer = (text: string, stopReason: StopReason = "stop"): Step =>
	async function* () {
		yield { type: "response_end", message: reply(text, stopReason) };
	};

const fail = (message: string): Step =>
	// biome-ignore lint/correctness/useYield: a stream that fails before its first event
	async function* () {
		throw new TauError("network_error", message);
	};

/** A request that never answers; it ends when its signal aborts. `onStart` fires when it is sent. */
const hang = (onStart?: () => void): Step =>
	async function* (request) {
		onStart?.();
		await new Promise<never>((_resolve, reject) => {
			request.signal?.addEventListener("abort", () => reject(new TauError("aborted", "Request aborted")));
		});
	};

const history: AgentMessage[] = [
	{ role: "user", content: "q1 ".repeat(50), timestamp: 1 },
	reply("a1 ".repeat(50)),
	{ role: "user", content: "q2 ".repeat(50), timestamp: 2 },
	reply("a2 ".repeat(50)),
];

const sleepNow = async (): Promise<void> => {};

/** An agent with compaction (pi's policy, keeping almost nothing) and the given extensions after it. */
async function agentWith(transport: ChatTransport, extensions: Extension[] = []): Promise<CompactingAgent> {
	return compactingAgent({
		config,
		transport,
		platform: { ...fakePlatform([]), sleep: sleepNow },
		initialMessages: history,
		compaction: { settings: { keepRecentTokens: 1 } },
		after: extensions,
	});
}

/** An extension that requests a compaction before the run's first turn (was ctx.compact). */
const compactOnStart =
	(request: () => void): Extension =>
	(api) => {
		api.on("before_agent_start", () => {
			request();
		});
	};

test("abort while a loop compaction summarizes: agent_end, no throw, no further request (race A)", async () => {
	const controller = new TestAbortController();
	const failed: unknown[] = [];
	const ends: string[] = [];
	let requestCompaction = (): void => undefined;
	const requests: TransportRequest[] = [];
	const {
		agent,
		compaction,
		events: log,
	} = await agentWith(scripted([hang(() => controller.abort())], requests), [
		compactOnStart(() => requestCompaction()),
		(api) => {
			api.on("session_compact_failed", (event) => {
				failed.push(event);
			});
			api.on("agent_end", () => {
				ends.push("agent_end");
			});
		},
	]);
	requestCompaction = () => compaction.request();
	const events = await drain(agent.prompt("q3", controller.signal), log);
	assert.deepEqual(ends, ["agent_end"]);
	assert.equal(requests.length, 1, "only the summary request went out");
	assert.deepEqual(failed, [
		{
			type: "session_compact_failed",
			reason: "manual",
			errorMessage: undefined,
			aborted: true,
			willRetry: false,
			fromExtension: false,
		},
	]);
	assert.ok(events.some((event) => event.type === "compaction_failed" && event.aborted));
	assert.equal(events.at(-2)?.type, "agent_end");
	assert.ok(!agent.messages.some((message) => message.role === "compactionSummary"));
});

test("an abort landing in a before_agent_start handler does not start a compaction (race C)", async () => {
	const controller = new TestAbortController();
	const beforeCompact: string[] = [];
	let requestCompaction = (): void => undefined;
	const requests: TransportRequest[] = [];
	const {
		agent,
		compaction,
		events: log,
	} = await agentWith(scripted([], requests), [
		compactOnStart(() => requestCompaction()),
		(api) => {
			api.on("before_agent_start", async () => {
				controller.abort();
			});
			api.on("session_before_compact", () => {
				beforeCompact.push("called");
			});
		},
	]);
	requestCompaction = () => compaction.request();
	const events = await drain(agent.prompt("go", controller.signal), log);
	assert.deepEqual(beforeCompact, []);
	assert.equal(requests.length, 0);
	assert.equal(events.at(-2)?.type, "agent_end");
});

test("session_before_compact always receives a signal, aborted with the compaction", async () => {
	let seen: { aborted: boolean } | undefined;
	// The cut splits the last turn: a history summary plus a turn-prefix summary.
	const { agent, compaction } = await agentWith(scripted([answer("SUMMARY"), answer("PREFIX")]), [
		(api) => {
			api.on("session_before_compact", (event) => {
				seen = event.signal;
			});
		},
	]);
	await compaction.compact(agent);
	assert.ok(seen, "signal present without a caller signal");
	assert.equal(seen.aborted, false);
});

test("a manual compaction does not hold the agent; its own signal cancels it (P74)", async () => {
	let started!: () => void;
	const summarizing = new Promise<void>((resolve) => {
		started = resolve;
	});
	const failed: unknown[] = [];
	const { agent, compaction } = await agentWith(scripted([hang(() => started())]), [
		(api) => {
			api.on("session_compact_failed", (event) => {
				failed.push(event.aborted);
			});
		},
	]);
	const controller = new TestAbortController();
	const compacting = compaction.compact(agent, { signal: controller.signal });
	await summarizing;
	assert.equal(agent.isIdle, true, "the agent is not held");
	controller.abort();
	await assert.rejects(compacting, (error: unknown) => error instanceof TauError && error.code === "aborted");
	assert.deepEqual(failed, [true]);
	assert.ok(!agent.messages.some((message) => message.role === "compactionSummary"));
});

test("a run holds the agent: compact() rejects busy while prompt() streams", async () => {
	let started!: () => void;
	const streaming = new Promise<void>((resolve) => {
		started = resolve;
	});
	const { agent, compaction } = await agentWith(scripted([hang(() => started())]));
	const run = drain(agent.prompt("go"));
	await streaming;
	await assert.rejects(
		compaction.compact(agent),
		(error: unknown) => error instanceof TauError && error.code === "busy",
	);
	agent.abort();
	await run;
});

test("a compaction cancelled by session_before_compact rejects cancelled, unlike nothing-to-compact", async () => {
	const failed: unknown[] = [];
	const { agent, compaction } = await agentWith(scripted([]), [
		(api) => {
			api.on("session_before_compact", () => ({ cancel: true }));
			api.on("session_compact_failed", (event) => {
				failed.push({ aborted: event.aborted, errorMessage: event.errorMessage });
			});
		},
	]);
	await assert.rejects(
		compaction.compact(agent),
		(error: unknown) => error instanceof TauError && error.code === "cancelled",
	);
	assert.deepEqual(failed, [{ aborted: true, errorMessage: undefined }]);
	const empty = await compactingAgent({ config, transport: scripted([]), platform: fakePlatform([]) });
	assert.equal(await empty.compaction.compact(empty.agent), undefined);
});

test("a truncated summary fails the compaction and leaves history in place (debt #16)", async () => {
	const failed: (string | undefined)[] = [];
	// A reasoning model spent the whole cap: no text, stopReason length.
	const { agent, compaction } = await agentWith(scripted([answer("", "length")]), [
		(api) => {
			api.on("session_compact_failed", (event) => {
				failed.push(event.errorMessage);
			});
		},
	]);
	await assert.rejects(
		compaction.compact(agent),
		(error: unknown) => error instanceof TauError && error.code === "compaction_failed",
	);
	assert.deepEqual(failed, [
		"Compaction failed: Summarization failed: generation hit the token cap and the summary is incomplete",
	]);
	await agent.flush();
	assert.ok(!agent.messages.some((message) => message.role === "compactionSummary"));
	assert.equal(agent.messages.filter((message) => message.role === "user").length, 2);
});

test("a transient summary failure is retried under the agent's retry settings", async () => {
	const events: CompactionEvent[] = [];
	const { agent, compaction } = await agentWith(
		scripted([fail("503 Service Unavailable"), answer("SUMMARY"), answer("PREFIX")]),
	);
	const result = await compaction.compact(agent, { onEvent: (event) => events.push(event) });
	assert.ok(result);
	assert.match(result.summary, /^SUMMARY/);
	assert.deepEqual(
		events.map((event) => event.type),
		[
			"summarization_retry_scheduled",
			"summarization_retry_attempt_start",
			"summarization_retry_finished",
			"compaction",
		],
	);
});

test("a branch summary asks for 4096 tokens and a truncated one fails the navigation", async () => {
	const requests: TransportRequest[] = [];
	const { agent, compaction } = await agentWith(scripted([answer("a3"), answer("", "length")], requests));
	await drain(agent.prompt("q3"));
	await agent.flush();
	const target = agent
		.sessionManager()
		.getEntries()
		.find((entry) => entry.type === "message")?.id;
	assert.ok(target);
	await assert.rejects(
		createTreeNavigation().navigate(agent, target, { summarizer: compaction.summarizer(agent) }),
		(error: unknown) => error instanceof TauError && error.code === "compaction_failed",
	);
	assert.equal(requests[1]?.maxTokens, 4096);
	assert.equal(agent.isIdle, true);
});

test("sendMessage during a compaction lands at once, after the kept history (P74: it is not held)", async () => {
	let started!: () => void;
	const summarizing = new Promise<void>((resolve) => {
		started = resolve;
	});
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let api!: Parameters<Extension>[0];
	const { agent, compaction } = await agentWith(
		scripted([
			async function* () {
				started();
				await gate;
				yield { type: "response_end", message: reply("SUMMARY") };
			},
			answer("PREFIX"),
		]),
		[
			(extensionApi) => {
				api = extensionApi;
			},
		],
	);
	const compacting = compaction.compact(agent);
	await summarizing;
	api.sendMessage({ customType: "note", content: "during", display: true });
	release();
	await compacting;
	await agent.flush();
	const roles = agent.messages.map((message) => message.role);
	assert.equal(roles.at(-1), "custom");
	assert.ok(roles.indexOf("compactionSummary") < roles.indexOf("custom"));
});

test("compaction budgets scale down on small windows and stay put from 80K up", () => {
	const small = compactionSettingsForWindow(DEFAULT_COMPACTION_SETTINGS, 8192);
	assert.equal(small.reserveTokens, 2048);
	assert.equal(small.keepRecentTokens, 2048);
	assert.deepEqual(compactionSettingsForWindow(DEFAULT_COMPACTION_SETTINGS, 131072), DEFAULT_COMPACTION_SETTINGS);
	assert.deepEqual(compactionSettingsForWindow(DEFAULT_COMPACTION_SETTINGS, undefined), DEFAULT_COMPACTION_SETTINGS);
});

test("a failing threshold compaction is reported and the turn still runs to agent_end (HF-9)", async () => {
	const failed: string[] = [];
	const ends: string[] = [];
	const observer: Extension = (api) => {
		api.on("session_compact_failed", (event) => {
			failed.push(`${event.reason}:${event.errorMessage}`);
		});
		api.on("turn_end", () => {
			ends.push("turn_end");
		});
		api.on("agent_end", () => {
			ends.push("agent_end");
		});
	};
	const bigUsageTurn = [
		{ choices: [{ delta: { content: "big answer" }, finish_reason: "stop" }] },
		{ choices: [], usage: { prompt_tokens: 60000, completion_tokens: 10, total_tokens: 60010 } },
	];
	const { agent, events: log } = await compactingAgent({
		config: { ...config, contextWindow: 50000 },
		platform: fakePlatform([
			makeSseResponse(bigUsageTurn),
			{ ok: false, status: 500, text: async () => "summarizer down", body: null },
			makeSseResponse(textTurn("answered anyway")),
		]),
		after: [observer],
		compaction: { settings: { keepRecentTokens: 1 } },
		retry: { enabled: false },
	});
	await drain(agent.prompt("first"), log);
	ends.length = 0;
	const events = await drain(agent.prompt("second"), log);
	const failure = events.find((event) => event.type === "compaction_failed");
	assert.ok(failure && failure.type === "compaction_failed");
	assert.equal(failure.reason, "threshold");
	assert.equal(failed.length, 1);
	assert.match(failed[0], /^threshold:.*500/);
	assert.deepEqual(ends, ["turn_end", "agent_end"]);
	assert.equal(events.at(-2)?.type, "agent_end");
	const last = agent.messages.at(-1);
	assert.ok(last && last.role === "assistant");
	assert.match(JSON.stringify(last.content), /answered anyway/);
});

test("compact() called directly still rethrows provider failures (HF-9)", async () => {
	const { agent, compaction } = await compactingAgent({
		config,
		platform: fakePlatform([
			makeSseResponse(textTurn("a")),
			{ ok: false, status: 500, text: async () => "down", body: null },
		]),
		compaction: { settings: { keepRecentTokens: 1 } },
	});
	await drain(agent.prompt("hello there, this is long enough to compact"));
	await assert.rejects(compaction.compact(agent));
});
