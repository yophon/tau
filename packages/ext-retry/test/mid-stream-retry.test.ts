// P76 (D76): what ext-retry adds or must keep beyond the kernel's former retry tests — a stream that
// breaks mid-reply (after some text, after a half tool call, after a whole one) is retried without
// running or keeping what the failed attempt streamed; the server's Retry-After and its ceiling;
// the success reported at message_end, after every earlier extension's handlers; a child given the
// host's createRetry({ retry }) retries on its own model and never switches.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	type Extension,
	emptyUsage,
	type Platform,
	type PlatformResponse,
	restoreSession,
	SessionRecorder,
	TauError,
	type Tool,
	type ToolCall,
	type TransportRequest,
} from "@yophon/tau-kernel";
import { createChildAgent, parentAgentConfig } from "../../ext-subagents/src/spawn.ts";
import { fakePlatform, makeBrokenStreamResponse, makeSseResponse, textTurn } from "../../kernel/test/helpers.ts";
import { InMemorySessionRepo } from "../../sessions/src/index.ts";
import { createRetry } from "../src/index.ts";
import { type AnyEvent, drain, retryingAgent } from "./agents.ts";

const CONFIG = { baseUrl: "https://fake.test/v1", apiKey: "test-key", model: "fake-model", stallTimeoutMs: 0 };

function withSleep(platform: Platform, sleeps: number[] = []): Platform {
	return {
		...platform,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	};
}

/** A tool whose every run is counted: a failed attempt's calls must never run. */
function countingTool(): { tool: Tool; runs: () => number } {
	let runs = 0;
	return {
		tool: {
			name: "touch",
			description: "Has an effect",
			parameters: { type: "object", properties: { path: { type: "string" } } },
			execute: async () => {
				runs++;
				return { content: [{ type: "text", text: "touched" }] };
			},
		},
		runs: () => runs,
	};
}

const retryPairs = (events: AnyEvent[]): unknown[] =>
	events.flatMap((event) =>
		event.type === "auto_retry_start"
			? [["start", event.attempt]]
			: event.type === "auto_retry_end"
				? [["end", event.attempt, event.success]]
				: [],
	);

const hasToolCall = (message: { role: string; content?: unknown }): boolean =>
	message.role === "assistant" &&
	Array.isArray(message.content) &&
	message.content.some((block: { type?: string }) => block.type === "toolCall");

/** After the retried run: nothing failed stays in context or in a resumed session; the log keeps it, omitted. */
async function assertCleanAfterRetry(
	agent: { messages: readonly { role: string; stopReason?: string }[] },
	store: Awaited<ReturnType<InMemorySessionRepo["create"]>>,
): Promise<void> {
	assert.equal(
		agent.messages.some((m) => m.role === "assistant" && m.stopReason === "error"),
		false,
	);
	const restored = await restoreSession(store);
	assert.equal(
		restored.messages.some((m) => m.role === "assistant" && m.stopReason === "error"),
		false,
		"a resumed session does not replay the failed attempt",
	);
	assert.equal(restored.messages.some(hasToolCall), false, "nor its tool call");
	const entries = await store.getEntries();
	const failed = entries.filter(
		(entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error",
	);
	assert.equal(failed.length, 1, "the log keeps the failed attempt");
	assert.ok(
		entries.some(
			(entry) => entry.type === "context_edit" && entry.replacement === null && entry.targetId === failed[0]?.id,
		),
	);
}

describe("P76: a stream that breaks mid-reply is retried cleanly", () => {
	it("after some text: the partial reply leaves the context, the retry answers", async () => {
		const requests: unknown[] = [];
		const platform = withSleep(
			fakePlatform(
				[
					makeBrokenStreamResponse([{ choices: [{ delta: { content: "Half a sen" } }] }], new Error("terminated")),
					makeSseResponse(textTurn("RECOVERED")),
				],
				requests,
			),
		);
		const store = await new InMemorySessionRepo(platform, "/test").create();
		const { agent, events } = await retryingAgent({
			config: CONFIG,
			platform,
			session: await SessionRecorder.open(store),
		});
		await drain(agent.prompt("hi"), events);
		const text = events.map((event) => (event.type === "text_delta" ? event.delta : "")).join("");
		assert.equal(text, "Half a senRECOVERED", "the host saw the half sentence, then the retry");
		assert.deepEqual(retryPairs(events), [
			["start", 1],
			["end", 1, true],
		]);
		const second = requests[1] as { messages: { role: string; content?: unknown }[] };
		assert.equal(
			JSON.stringify(second.messages).includes("Half a sen"),
			false,
			"the retried request has no partial reply",
		);
		assert.equal((agent.messages.at(-1) as AssistantMessage).stopReason, "stop");
		await assertCleanAfterRetry(agent, store);
	});

	it("after a tool call's arguments only began (deltas): nothing runs, nothing stays", async () => {
		const { tool, runs } = countingTool();
		const requests: unknown[] = [];
		const platform = withSleep(
			fakePlatform(
				[
					makeBrokenStreamResponse(
						[
							{
								choices: [
									{
										delta: {
											tool_calls: [{ index: 0, id: "call_1", function: { name: "touch", arguments: '{"pa' } }],
										},
									},
								],
							},
						],
						new Error("terminated"),
					),
					makeSseResponse(textTurn("RECOVERED")),
				],
				requests,
			),
		);
		const store = await new InMemorySessionRepo(platform, "/test").create();
		const { agent, events } = await retryingAgent({
			config: CONFIG,
			platform,
			tools: [tool],
			session: await SessionRecorder.open(store),
		});
		await drain(agent.prompt("hi"), events);
		assert.ok(
			events.some((event) => event.type === "tool_call_delta"),
			"the host saw the half call stream",
		);
		assert.equal(runs(), 0);
		assert.ok(!events.some((event) => event.type === "tool_result"));
		assert.deepEqual(retryPairs(events), [
			["start", 1],
			["end", 1, true],
		]);
		const second = requests[1] as { messages: { role: string; tool_calls?: unknown }[] };
		assert.equal(
			second.messages.some((message) => message.tool_calls !== undefined),
			false,
		);
		await assertCleanAfterRetry(agent, store);
	});

	it("after a whole tool call streamed, then the stream broke: the call never runs", async () => {
		const { tool, runs } = countingTool();
		const requests: TransportRequest[] = [];
		const call: ToolCall = { type: "toolCall", id: "c1", name: "touch", arguments: { path: "a" } };
		let attempt = 0;
		const transport: ChatTransport = async function* (request): AsyncGenerator<ChatStreamEvent> {
			requests.push(request);
			if (attempt++ === 0) {
				yield { type: "tool_call_delta", index: 0, id: "c1", name: "touch", argumentsText: '{"path":"a"}' };
				yield { type: "tool_call", toolCall: call };
				throw new TauError("network_error", "Stream read failed: terminated (other side closed)");
			}
			const message: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "RECOVERED" }],
				api: "x",
				provider: "x",
				model: request.model ?? "fake-model",
				usage: emptyUsage(),
				stopReason: "stop",
				timestamp: Date.now(),
			};
			yield { type: "text_delta", delta: "RECOVERED" };
			yield { type: "response_end", message };
		};
		const platform = withSleep(fakePlatform([]));
		const store = await new InMemorySessionRepo(platform, "/test").create();
		const { agent, events } = await retryingAgent({
			config: CONFIG,
			transport,
			platform,
			tools: [tool],
			session: await SessionRecorder.open(store),
		});
		await drain(agent.prompt("hi"), events);
		assert.equal(runs(), 0, "a failed attempt's tool calls never run");
		assert.ok(!events.some((event) => event.type === "tool_result"));
		assert.equal(requests.length, 2);
		assert.equal(requests[1]?.messages.some(hasToolCall), false, "the retried request has no dangling call");
		assert.deepEqual(retryPairs(events), [
			["start", 1],
			["end", 1, true],
		]);
		await assertCleanAfterRetry(agent, store);
	});
});

const limited = (seconds: string): PlatformResponse => ({
	ok: false,
	status: 429,
	text: async () => "rate limited",
	body: null,
	headers: { get: (name: string) => (name === "retry-after" ? seconds : null) },
});

describe("P76: the server's Retry-After", () => {
	it("is waited for instead of the backoff", async () => {
		const sleeps: number[] = [];
		const platform = withSleep(fakePlatform([limited("1"), makeSseResponse(textTurn("ok"))]), sleeps);
		const { agent, events } = await retryingAgent({ config: CONFIG, platform });
		await drain(agent.prompt("hi"), events);
		assert.deepEqual(sleeps, [1000]);
		const start = events.find((event) => event.type === "auto_retry_start");
		assert.equal(start?.delayMs, 1000);
	});

	it("longer than maxAgentDelayMs is not waited for: the cycle ends with pi's words", async () => {
		const sleeps: number[] = [];
		const requests: unknown[] = [];
		const platform = withSleep(
			fakePlatform(
				[
					{ ok: false, status: 503, text: async () => "overloaded", body: null },
					limited("120"),
					makeSseResponse(textTurn("x")),
				],
				requests,
			),
			sleeps,
		);
		const { agent, events } = await retryingAgent({ config: CONFIG, platform });
		await drain(agent.prompt("hi"), events);
		assert.equal(requests.length, 2, "no third request");
		assert.deepEqual(sleeps, [2000]);
		const end = events.find((event) => event.type === "auto_retry_end");
		assert.equal(end?.success, false);
		assert.equal(end?.finalError, "Server requested 120s retry delay (max: 60s)");
		assert.equal((agent.messages.at(-1) as AssistantMessage).stopReason, "error");
	});
});

describe("P125: a first failure whose Retry-After is too long", () => {
	it("says so in an auto_retry_end with attempt 0", async () => {
		const requests: unknown[] = [];
		const platform = withSleep(fakePlatform([limited("120"), makeSseResponse(textTurn("x"))], requests));
		const { agent, events } = await retryingAgent({ config: CONFIG, platform });
		await drain(agent.prompt("hi"), events);
		assert.equal(requests.length, 1);
		assert.equal(events.filter((event) => event.type === "auto_retry_start").length, 0);
		const ends = events.filter((event) => event.type === "auto_retry_end");
		assert.equal(ends.length, 1);
		assert.equal(ends[0]?.success, false);
		assert.equal(ends[0]?.attempt, 0);
		assert.equal(ends[0]?.finalError, "Server requested 120s retry delay (max: 60s)");
	});
});

describe("P76: registered last, its events come where the kernel's came", () => {
	it("auto_retry_start after every turn_end handler; the success at message_end, after the others'", async () => {
		const order: string[] = [];
		const listener: Extension = (api) => {
			api.on("message_end", (event) => {
				if (event.message.role === "assistant") order.push(`message_end:${event.message.stopReason}`);
				return undefined;
			});
			api.on("turn_end", (event) => {
				order.push(`turn_end:${event.outcome}`);
				return undefined;
			});
			api.on("auto_retry_start", (event) => {
				order.push(`auto_retry_start:${event.attempt}`);
			});
			api.on("auto_retry_end", (event) => {
				order.push(`auto_retry_end:${event.success}`);
			});
		};
		const platform = withSleep(
			fakePlatform([
				{ ok: false, status: 503, text: async () => "overloaded", body: null },
				makeSseResponse(textTurn("ok")),
			]),
		);
		const { agent } = await retryingAgent({ config: CONFIG, platform, before: [listener] });
		await drain(agent.prompt("hi"));
		assert.deepEqual(order, [
			"message_end:error",
			"turn_end:error",
			"auto_retry_start:1",
			"message_end:stop",
			"auto_retry_end:true",
			"turn_end:completed",
		]);
	});
});

describe("P76: a child retries with the host's createRetry({ retry }), never switching", () => {
	it("the parent's fallback is not the child's", async () => {
		const seen: string[] = [];
		let calls = 0;
		const main: ChatTransport = async function* (request) {
			seen.push(`main:${request.model}`);
			if (calls++ === 0) throw new TauError("network_error", "HTTP 503: overloaded");
			const message: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "child ok" }],
				api: "x",
				provider: "x",
				model: request.model ?? "fake-model",
				usage: emptyUsage(),
				stopReason: "stop",
				timestamp: Date.now(),
			};
			yield { type: "response_end", message };
		};
		const spare: ChatTransport = async function* () {
			seen.push("spare");
			yield* [];
			throw new Error("the spare must not be asked");
		};
		const sleeps: number[] = [];
		const platform = withSleep(fakePlatform([]), sleeps);
		const { agent } = await retryingAgent({
			config: { baseUrl: "https://unused.test/v1", model: "big" },
			transport: main,
			platform,
			retry: { fallback: { routes: [{ transport: spare, model: "s", label: "q/s" }] } },
		});
		// What the CLI does (ParentAgentConfig.childExtensions): a retry of its own, without the routes.
		const child = await createChildAgent(
			parentAgentConfig(
				agent,
				{ model: agent.modelInfo, transport: agent.transport, platform },
				{ childExtensions: () => [createRetry({ retry: { maxRetries: 2 } }).extension] },
			),
			{},
		);
		await drain(child.prompt("child work"));
		assert.deepEqual(seen, ["main:big", "main:big"]);
		assert.deepEqual(sleeps, [2000]);
		assert.equal((child.messages.at(-1) as AssistantMessage).stopReason, "stop");
	});
});
