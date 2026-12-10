// P23a: one operation holds the agent (prompt/resume/navigateTo), abort reaches whichever it is,
// cancellation races end the run cleanly. P74: compaction left the kernel — its races and its
// summaries' failures are ext-compaction's tests (test/run-slot.test.ts there).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, type AgentEvent } from "../src/agent.ts";
import { TauError } from "../src/errors.ts";
import { ExtensionRegistry } from "../src/extensions.ts";
import { type AgentMessage, type AssistantMessage, emptyUsage, type StopReason } from "../src/messages.ts";
import { retryDelayMs } from "../src/retry.ts";
import type { ChatStreamEvent, ChatTransport, TransportRequest } from "../src/transport.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, TestAbortController } from "./helpers.ts";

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

async function drain(run: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

const sleepNow = async (): Promise<void> => {};

function agentWith(
	transport: ChatTransport,
	extensions?: ExtensionRegistry,
	extra: Partial<ConstructorParameters<typeof Agent>[0]> = {},
): Agent {
	return new Agent(
		withCompat({
			config,
			transport,
			platform: { ...fakePlatform([]), sleep: sleepNow },
			initialMessages: history,
			extensions,
			...extra,
		}),
	);
}

test("an aborted retry closes its cycle: auto_retry_end pairs auto_retry_start (race B)", async () => {
	const controller = new TestAbortController();
	const retry: string[] = [];
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("auto_retry_start", (event) => {
				retry.push(`start:${event.attempt}`);
			});
			api.on("auto_retry_end", (event) => {
				retry.push(`end:${event.attempt}:${event.success}:${event.finalError}`);
			});
		},
	]);
	const agent = agentWith(scripted([fail("503 Service Unavailable"), hang(() => controller.abort())]), registry);
	const events = await drain(agent.prompt("go", controller.signal));
	assert.deepEqual(retry, ["start:1", "end:1:false:Retry cancelled"]);
	assert.equal(events.at(-2)?.type, "agent_end");
});

test("a run holds the agent: navigateTo() rejects busy while prompt() streams", async () => {
	let started!: () => void;
	const streaming = new Promise<void>((resolve) => {
		started = resolve;
	});
	const agent = agentWith(scripted([hang(() => started())]));
	const run = drain(agent.prompt("go"));
	await streaming;
	assert.equal(agent.isIdle, false);
	assert.ok(agent.signal);
	await assert.rejects(
		agent.navigateTo("whatever"),
		(error: unknown) => error instanceof TauError && error.code === "busy",
	);
	agent.abort();
	const events = await run;
	assert.equal(events.at(-2)?.type, "agent_end");
	assert.equal(agent.isIdle, true);
	assert.equal(agent.signal, undefined);
});

test("clearQueue() returns what an aborted run left queued, and the next prompt does not replay it", async () => {
	let started!: () => void;
	const streaming = new Promise<void>((resolve) => {
		started = resolve;
	});
	const requests: TransportRequest[] = [];
	const agent = agentWith(scripted([hang(() => started()), answer("fresh")], requests));
	const run = drain(agent.prompt("first"));
	await streaming;
	agent.steer("stale steer");
	agent.followUp("stale follow-up");
	agent.abort();
	await run;
	const cleared = agent.clearQueue();
	assert.deepEqual(
		[...cleared.steering, ...cleared.followUp].map((message) => message.content),
		["stale steer", "stale follow-up"],
	);
	assert.equal(agent.hasQueuedMessages(), false);
	await drain(agent.prompt("second"));
	assert.equal(requests.length, 2);
	assert.doesNotMatch(JSON.stringify(requests[1].messages), /stale/);
});

test("ctx exposes isIdle, signal and hasPendingMessages", async () => {
	const seen: unknown[] = [];
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("turn_start", (_event, ctx) => {
				seen.push(ctx.isIdle?.(), ctx.signal !== undefined, ctx.hasPendingMessages?.());
			});
		},
	]);
	const agent = agentWith(scripted([answer("ok")]), registry);
	await drain(agent.prompt("go"));
	assert.deepEqual(seen, [false, true, false]);
	assert.equal(agent.extensionContext().isIdle?.(), true);
	assert.equal(agent.extensionContext().signal, undefined);
});

test("retry backoff is capped (pi maxAgentDelayMs, default 60s)", () => {
	assert.equal(retryDelayMs({ baseDelayMs: 2000 }, 1), 2000);
	assert.equal(retryDelayMs({ baseDelayMs: 2000 }, 3), 8000);
	assert.equal(retryDelayMs({ baseDelayMs: 2000 }, 30), 60_000);
	assert.equal(retryDelayMs({ baseDelayMs: 2000, maxAgentDelayMs: 5000 }, 3), 5000);
	assert.equal(retryDelayMs({ baseDelayMs: 2000 }, 2000), 60_000);
});
