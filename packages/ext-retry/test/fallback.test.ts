// P54c (yo-agent's fallback chain, Claude Code's --fallback-model): model fallback. P70 made it a
// per-run router the kernel asked (AgentOptions.fallback, the chain in @yophon/tau-providers); P76
// (D76) moved the chain and the switching here: createRetry({ fallback }) routes each request through
// prepare_request. The kernel's providers.test.ts and p70.test.ts router case and providers' chain cases
// moved here, assertions unchanged.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type Agent,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	emptyUsage,
	HttpError,
	messageText,
	type Platform,
	type TauError,
	type Tool,
	type ToolCall,
	type TransportRequest,
} from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { fakePlatform } from "../../kernel/test/helpers.ts";
import { createFallbackChain, type FallbackSwitch, type RetryOptions } from "../src/index.ts";
import { type AnyEvent, retryingAgent } from "./agents.ts";

function reply(text: string, model = "m", toolCall?: ToolCall): ChatStreamEvent[] {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }, ...(toolCall ? [toolCall] : [])],
		api: "fake",
		provider: "fake",
		model,
		usage: emptyUsage(),
		stopReason: toolCall ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
	return [
		{ type: "text_delta", delta: text },
		...(toolCall ? [{ type: "tool_call" as const, toolCall }] : []),
		{ type: "response_end", message },
	];
}

/** A transport that fails with what `behavior` returns (thrown before anything), or answers. Records the models asked for. */
function route(label: string, behavior: () => ChatStreamEvent[] | Error, seen: string[]): ChatTransport {
	return async function* (request: TransportRequest) {
		seen.push(`${label}:${request.model}`);
		const result = behavior();
		if (result instanceof Error) throw result;
		yield* result;
	};
}

const noop: Tool = {
	name: "noop",
	description: "Does nothing",
	parameters: { type: "object", properties: {} },
	execute: async () => ({ content: [{ type: "text", text: "done" }] }),
};

/** An agent over `main` with `fallback` (createRetry's); retries as given (each backoff sleep recorded). */
async function agentWith(
	main: ChatTransport,
	fallback: NonNullable<RetryOptions["fallback"]>,
	maxRetries = 0,
	sleeps: number[] = [],
	events: AnyEvent[] = [],
): Promise<Agent> {
	const platform: Platform = {
		...fakePlatform([]),
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	};
	const { agent } = await retryingAgent({
		config: { baseUrl: "https://unused.test/v1", model: "big" },
		transport: main,
		platform,
		tools: [noop],
		retry: {
			retry: { enabled: maxRetries > 0, maxRetries },
			fallback,
			onEvent: (event) => events.push(event),
		},
	});
	return agent;
}

async function drain(agent: Agent, prompt: string, events: AnyEvent[] = []): Promise<string[]> {
	for await (const event of agent.prompt(prompt)) events.push(event);
	return events.map((event) => event.type);
}

const replies = (agent: Agent): string[] =>
	agent.messages.filter((m) => m.role === "assistant").map((m) => messageText(m as AssistantMessage));

describe("P54c model fallback", () => {
	it("retries its own model first, then falls back; the next run starts on its own model again", async () => {
		let mainUp = false;
		const seen: string[] = [];
		const sleeps: number[] = [];
		const switches: FallbackSwitch[] = [];
		const log: AnyEvent[] = [];
		const agent = await agentWith(
			route("main", () => (mainUp ? reply("from main", "big") : new HttpError(503, "busy")), seen),
			{
				routes: [
					{ transport: route("spare", () => reply("from spare", "small"), seen), model: "small", label: "q/small" },
				],
				onSwitch: (event) => switches.push(event),
			},
			2,
			sleeps,
			log,
		);
		const types = await drain(agent, "first", log);
		assert.deepEqual(seen, ["main:big", "main:big", "main:big", "spare:small"], "two retries on main, then the spare");
		assert.equal(sleeps.length, 2);
		assert.deepEqual(
			switches.map((s) => [s.from, s.to, s.reason]),
			[["openai-compat/big", "q/small", "overloaded"]],
		);
		assert.ok(
			types.indexOf("auto_retry_end") < types.lastIndexOf("text_delta"),
			"the retry cycle closes before the spare answers",
		);
		assert.deepEqual(
			agent.messages.filter((m) => m.role === "assistant" && m.stopReason === "error").length,
			0,
			"failed attempts leave the context",
		);
		mainUp = true;
		await drain(agent, "second");
		assert.deepEqual(replies(agent), ["from spare", "from main"]);
		assert.equal(seen.at(-1), "main:big");
	});

	it("an auth failure (not retried) switches at once", async () => {
		const seen: string[] = [];
		const agent = await agentWith(
			route("main", () => new HttpError(401, "bad key"), seen),
			{
				routes: [{ transport: route("spare", () => reply("spare key"), seen), model: "big", label: "p2/big" }],
			},
			3,
		);
		await drain(agent, "hi");
		assert.deepEqual(seen, ["main:big", "spare:big"]);
		assert.deepEqual(replies(agent), ["spare key"]);
	});

	it("does not switch once the run has an answer, nor for failures it was not told to switch on", async () => {
		const seen: string[] = [];
		const spare = { transport: route("spare", () => reply("x"), seen), model: "s", label: "q/s" };
		// Half a reply, then a failure.
		const midway: ChatTransport = async function* () {
			seen.push("midway");
			yield { type: "text_delta", delta: "half" };
			throw new HttpError(503, "busy");
		};
		await drain(await agentWith(midway, { routes: [spare] }), "hi");
		// A first turn that went through (a tool call), a second that fails.
		let turn = 0;
		const call: ToolCall = { type: "toolCall", id: "c1", name: "noop", arguments: {} };
		const answered = route(
			"main",
			() => (++turn === 1 ? reply("calling", "big", call) : new HttpError(503, "busy")),
			seen,
		);
		await drain(await agentWith(answered, { routes: [spare] }), "hi");
		const limited = route("main", () => new HttpError(429, "slow"), seen);
		await drain(await agentWith(limited, { routes: [spare], on: ["overloaded"] }), "hi");
		assert.deepEqual(seen, ["midway", "main:big", "main:big", "main:big"], "the spare was never asked");
	});
});

describe("P70 → P76: the chain is made once per run, from the run's own transport and model", () => {
	it("fallBack only once retries are spent; the next run starts on the primary", async () => {
		const failures: TauError[] = [];
		let calls = 0;
		const main: ChatTransport = async function* () {
			calls++;
			yield* [];
			throw new HttpError(503, "busy");
		};
		main.provider = "p";
		const spare: ChatTransport = async function* () {
			yield* reply("from spare", "big");
		};
		const sleeps: number[] = [];
		const switches: FallbackSwitch[] = [];
		const { agent } = await retryingAgent({
			config: { baseUrl: "https://unused.test/v1", model: "big", provider: "p" },
			transport: main,
			platform: {
				...fakePlatform([]),
				sleep: async (ms) => {
					sleeps.push(ms);
				},
			},
			retry: {
				retry: { enabled: true, maxRetries: 1 },
				fallback: {
					routes: [{ transport: spare, model: "big", label: "s/big" }],
					onSwitch: (event) => switches.push(event),
				},
			},
			before: [
				(api) => {
					api.on("turn_end", (event) => {
						if (event.failure) failures.push(event.failure);
						return undefined;
					});
				},
			],
		});
		await drain(agent, "first");
		assert.equal(calls, 2, "one retry on the primary before falling back");
		assert.equal(sleeps.length, 1);
		assert.equal(failures.length, 2);
		assert.equal(failures[1] instanceof HttpError && failures[1].status, 503);
		await drain(agent, "second");
		assert.equal(calls, 4, "a new run starts on the primary again");
		assert.deepEqual(
			switches.map((event) => [event.from, event.to]),
			[
				["p/big", "s/big"],
				["p/big", "s/big"],
			],
			"one chain per run, each from the agent's own transport and model",
		);
		assert.equal(agent.transport, main, "routing never changes the agent's transport");
	});
});

describe("P70 createFallbackChain (moved from packages/providers/test/fallback.test.ts)", () => {
	const answer: ChatTransport = async function* () {
		yield { type: "text_delta", delta: "x" };
	};
	answer.provider = "p";
	answer.api = "a";

	it("without routes, the run never falls back", () => {
		const chain = createFallbackChain({ transport: answer, model: "m", label: "p/m" }, { routes: [] });
		assert.equal(chain.transport.provider, "p");
		assert.equal(chain.fallBack(new HttpError(503, "busy")), false);
	});

	it("each run gets a fresh chain that keeps the primary's labels", () => {
		const spare: ChatTransport = async function* () {
			yield { type: "text_delta", delta: "y" };
		};
		const options = { routes: [{ transport: spare, model: "s", label: "q/s" }] };
		const first = createFallbackChain({ transport: answer, model: "m", label: "p/m" }, options);
		assert.equal(first.transport.provider, "p");
		assert.equal(first.transport.api, "a");
		assert.equal(first.fallBack(new HttpError(503, "busy")), true);
		assert.equal(first.fallBack(new HttpError(503, "busy")), false, "no third route");
		const second = createFallbackChain({ transport: answer, model: "m", label: "p/m" }, options);
		assert.equal(second.fallBack(new HttpError(503, "busy")), true, "a new run starts on the primary again");
	});
});

describe("server failures switch however they are reported", () => {
	for (const [title, main] of [
		["a real 500 response", () => route("main", () => new HttpError(500, "internal"), [])],
		["a real 502 response", () => route("main", () => new HttpError(502, "bad gateway"), [])],
		["a scripted HTTP 502", () => scriptedTransport([{ error: "HTTP 502: bad gateway" }])],
		["a scripted HTTP 500", () => scriptedTransport([{ error: "HTTP 500: upstream down" }])],
	] as const) {
		it(title, async () => {
			const switches: FallbackSwitch[] = [];
			const spare = { transport: route("spare", () => reply("from spare"), []), model: "small", label: "q/small" };
			const agent = await agentWith(main(), { routes: [spare], onSwitch: (event) => switches.push(event) });
			await drain(agent, "hi");
			assert.deepEqual(replies(agent), ["from spare"]);
			assert.deepEqual(
				switches.map((s) => s.reason),
				["overloaded"],
			);
		});
	}
});

it("a bare ECONNRESET is retried before it switches", async () => {
	const seen: string[] = [];
	const sleeps: number[] = [];
	const spare = { transport: route("spare", () => reply("from spare"), seen), model: "small", label: "q/small" };
	const main = route("main", () => new Error("ECONNRESET"), seen);
	const agent = await agentWith(main, { routes: [spare] }, 1, sleeps);
	await drain(agent, "hi");
	assert.deepEqual(seen, ["main:big", "main:big", "spare:small"]);
	assert.equal(sleeps.length, 1);
});
