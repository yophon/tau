// P76: retries left the kernel. The kernel's retry tests (P11 retry-and-actions.test.ts, P23a's race B
// in run-slot.test.ts) moved here with assertions unchanged; the agent gets createRetry() as its last
// extension, and the auto_retry_* events come from the extension (in order with the agent's own).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AgentMessage,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	emptyUsage,
	type Platform,
	restoreSession,
	SessionRecorder,
	type StopReason,
	TauError,
	type TransportRequest,
} from "@yophon/tau-kernel";
import { fakePlatform, makeSseResponse, TestAbortController, textTurn } from "../../kernel/test/helpers.ts";
import { InMemorySessionRepo } from "../../sessions/src/index.ts";
import { type AnyEvent, drain, retryingAgent } from "./agents.ts";

// stallTimeoutMs 0:重试测试里关掉停滞钟,免得它的 sleep 混进退避断言。
const CONFIG = { baseUrl: "https://fake.test/v1", apiKey: "test-key", model: "fake-model", stallTimeoutMs: 0 };

function recordingSleep(sleeps: number[]): NonNullable<Platform["sleep"]> {
	return (ms, signal) => {
		sleeps.push(ms);
		if (signal?.aborted) return Promise.reject(new TauError("aborted", "Sleep aborted"));
		return Promise.resolve();
	};
}

test("a retryable failure backs off exponentially, retries, and resets on success", async () => {
	const sleeps: number[] = [];
	const platform: Platform = {
		...fakePlatform([
			{ ok: false, status: 503, text: async () => "overloaded", body: null },
			{ ok: false, status: 503, text: async () => "overloaded again", body: null },
			makeSseResponse(textTurn("recovered")),
		]),
		sleep: recordingSleep(sleeps),
	};
	const repo = new InMemorySessionRepo(platform, "/test");
	const store = await repo.create();
	const { agent, events: log } = await retryingAgent({
		config: CONFIG,
		platform,
		session: await SessionRecorder.open(store),
	});

	type AgentEventShape = { type: string; attempt?: number; delayMs?: number; success?: boolean };
	const events = (await drain(agent.prompt("hi"), log)) as AgentEventShape[];
	const text = (log as AnyEvent[]).map((event) => (event.type === "text_delta" ? event.delta : "")).join("");

	assert.equal(text, "recovered");
	assert.deepEqual(sleeps, [2000, 4000], "exponential backoff: 2s then 4s");
	const retryEvents = (log as AgentEventShape[]).filter((event) => event.type.startsWith("auto_retry"));
	assert.ok(events.length > 0);
	assert.deepEqual(
		retryEvents.map((event) => [event.type, event.attempt, event.delayMs ?? event.success]),
		[
			["auto_retry_start", 1, 2000],
			["auto_retry_start", 2, 4000],
			["auto_retry_end", 2, true],
		],
	);
	// The failed attempts stay in the log but leave the context through context_edit
	// omissions (pi _omitRecoveryAttempt). Before P22 they were only popped from memory,
	// so a resumed session sent them to the model again.
	const errorInMemory = agent.messages.some((m) => m.role === "assistant" && m.stopReason === "error");
	assert.equal(errorInMemory, false);
	const restored = await restoreSession(store);
	assert.equal(
		restored.messages.some((m) => m.role === "assistant" && m.stopReason === "error"),
		false,
		"a resumed session must not replay abandoned attempts",
	);
	const entries = await store.getEntries();
	const failed = entries.filter(
		(entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error",
	);
	assert.equal(failed.length, 2, "the log keeps both failures");
	const omitted = entries.flatMap((entry) =>
		entry.type === "context_edit" && entry.replacement === null ? [entry.targetId] : [],
	);
	assert.deepEqual(
		omitted,
		failed.map((entry) => entry.id),
	);
});

test("retries exhaust into a final error message and a failure auto_retry_end", async () => {
	const sleeps: number[] = [];
	const failing = { ok: false as const, status: 500, text: async () => "internal", body: null };
	const platform: Platform = {
		...fakePlatform([failing, failing, failing, failing]),
		sleep: recordingSleep(sleeps),
	};
	const { agent, events } = await retryingAgent({ config: CONFIG, platform, retry: { retry: { maxRetries: 3 } } });
	await drain(agent.prompt("hi"), events);

	assert.deepEqual(sleeps, [2000, 4000, 8000]);
	const end = events.findLast((event) => event.type === "auto_retry_end");
	assert.ok(end);
	assert.equal(end.success, false);
	assert.ok(end.finalError?.includes("HTTP 500"));
	assert.equal(events.at(-2)?.type, "agent_end");
	const last = agent.messages.at(-1) as AssistantMessage;
	assert.equal(last.stopReason, "error");
});

test("aborting during backoff cancels the retry and ends the prompt", async () => {
	const controller = new TestAbortController();
	const platform: Platform = {
		...fakePlatform([{ ok: false, status: 503, text: async () => "overloaded", body: null }]),
		sleep: (_ms, signal) =>
			new Promise((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(new TauError("aborted", "Sleep aborted")), { once: true });
			}),
	};
	const { agent, events } = await retryingAgent({
		config: CONFIG,
		platform,
		retry: {
			onEvent: (event) => {
				if (event.type === "auto_retry_start") controller.abort();
			},
		},
	});
	await drain(agent.prompt("hi", controller.signal), events);
	const end = events.find((event) => event.type === "auto_retry_end");
	assert.equal(end?.finalError, "Retry cancelled");
	assert.equal(events.at(-2)?.type, "agent_end");
});

test("aborting while the wait runs cancels it (the sleep's signal)", async () => {
	const controller = new TestAbortController();
	const platform: Platform = {
		...fakePlatform([{ ok: false, status: 503, text: async () => "overloaded", body: null }]),
		sleep: (_ms, signal) =>
			new Promise((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(new TauError("aborted", "Sleep aborted")), { once: true });
				controller.abort();
			}),
	};
	const { agent, events } = await retryingAgent({ config: CONFIG, platform });
	await drain(agent.prompt("hi", controller.signal), events);
	assert.deepEqual(
		events.flatMap((event) =>
			event.type === "auto_retry_start" || event.type === "auto_retry_end"
				? [[event.type, event.attempt, event.type === "auto_retry_end" ? event.finalError : event.delayMs]]
				: [],
		),
		[
			["auto_retry_start", 1, 2000],
			["auto_retry_end", 1, "Retry cancelled"],
		],
	);
	assert.equal(events.at(-2)?.type, "agent_end");
});

test("without Platform.sleep the retry machinery is disabled", async () => {
	const requests: unknown[] = [];
	const { agent, events } = await retryingAgent({
		config: CONFIG,
		platform: fakePlatform([{ ok: false, status: 503, text: async () => "overloaded", body: null }], requests),
	});
	const types = (await drain(agent.prompt("hi"), events)).map((event) => event.type);
	assert.equal(requests.length, 1, "no retry without a sleep seam");
	assert.ok(!types.includes("auto_retry_start"));
	assert.ok(!events.some((event) => event.type === "auto_retry_start"));
});

test("non-retryable failures are final even with sleep available", async () => {
	const sleeps: number[] = [];
	const platform: Platform = {
		...fakePlatform([{ ok: false, status: 402, text: async () => "insufficient_quota", body: null }]),
		sleep: recordingSleep(sleeps),
	};
	const { agent } = await retryingAgent({ config: CONFIG, platform });
	for await (const _event of agent.prompt("hi")) {
		// drain
	}
	assert.deepEqual(sleeps, []);
	assert.equal((agent.messages.at(-1) as AssistantMessage).stopReason, "error");
});

test("retry.enabled false: no retries", async () => {
	const sleeps: number[] = [];
	const requests: unknown[] = [];
	const platform: Platform = {
		...fakePlatform([{ ok: false, status: 503, text: async () => "overloaded", body: null }], requests),
		sleep: recordingSleep(sleeps),
	};
	const { agent, events } = await retryingAgent({ config: CONFIG, platform, retry: { retry: { enabled: false } } });
	await drain(agent.prompt("hi"), events);
	assert.equal(requests.length, 1);
	assert.deepEqual(sleeps, []);
	assert.ok(!events.some((event) => event.type === "auto_retry_start"));
});

// --- P23a race B (moved from packages/kernel/test/run-slot.test.ts) ---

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

test("an aborted retry closes its cycle: auto_retry_end pairs auto_retry_start (race B)", async () => {
	const controller = new TestAbortController();
	const retry: string[] = [];
	const { agent, events } = await retryingAgent({
		config: { baseUrl: "https://fake.test/v1", model: "fake" },
		transport: scripted([fail("503 Service Unavailable"), hang(() => controller.abort())]),
		platform: { ...fakePlatform([]), sleep: sleepNow },
		initialMessages: history,
		// Another extension subscribes to the events by name, as the CLI's hooks do.
		before: [
			(api) => {
				api.on("auto_retry_start", (event) => {
					retry.push(`start:${event.attempt}`);
				});
				api.on("auto_retry_end", (event) => {
					retry.push(`end:${event.attempt}:${event.success}:${event.finalError}`);
				});
			},
		],
	});
	await drain(agent.prompt("go", controller.signal), events);
	assert.deepEqual(retry, ["start:1", "end:1:false:Retry cancelled"]);
	assert.equal(events.at(-2)?.type, "agent_end");
});
