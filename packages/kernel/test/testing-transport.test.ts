// @yophon/tau-kernel/testing: the scripted model channel drives the default Agent and the lightweight
// loop alike (text, a tool call, a failed request, a cancellation, a reply computed from the request,
// a script that ran out), and no other kernel module imports it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
	AbortHandle,
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AssistantMessage,
	type ChatTransport,
	messageText,
	TauError,
	type Tool,
	textResult,
} from "../src/index.ts";
import { runLoop } from "../src/loop.ts";
import { fixedTools } from "../src/loop-tools.ts";
import { assistantMessage, type ScriptedReply, type ScriptedTransport, scriptedTransport } from "../src/testing.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const KERNEL = join(ROOT, "packages", "kernel");

function lookup(ran: unknown[]): Tool {
	return {
		name: "lookup",
		description: "look a city up",
		parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
		execute: async (args) => {
			ran.push(args);
			return textResult(`${String(args.city)}: sunny`);
		},
	};
}

interface Run {
	events: AgentEvent[];
	messages: readonly AgentMessage[];
	/** The last assistant message. */
	reply: AssistantMessage | undefined;
	deltas: string[];
}

interface Driver {
	name: string;
	/** Run one prompt to the end; `onEvent` may cancel through `abort`. */
	run(
		transport: ChatTransport,
		options?: { tools?: Tool[]; onEvent?: (event: AgentEvent, abort: () => void) => void },
	): Promise<Run>;
}

function summary(events: AgentEvent[], messages: readonly AgentMessage[]): Run {
	return {
		events,
		messages,
		reply: messages.filter((message): message is AssistantMessage => message.role === "assistant").at(-1),
		deltas: events.flatMap((event) => (event.type === "text_delta" ? [event.delta] : [])),
	};
}

const DRIVERS: Driver[] = [
	{
		name: "Agent",
		async run(transport, options = {}) {
			const agent = new Agent({ model: { id: "m" }, transport, tools: options.tools ?? [] });
			const events: AgentEvent[] = [];
			try {
				for await (const event of agent.prompt("hi")) {
					events.push(event);
					options.onEvent?.(event, () => agent.abort());
				}
			} finally {
				// A run that threw leaves an idle agent behind.
				assert.equal(agent.isIdle, true);
			}
			return summary(events, agent.messages);
		},
	},
	{
		name: "runLoop",
		async run(transport, options = {}) {
			const abort = new AbortHandle();
			const stored: AgentMessage[] = [];
			const events: AgentEvent[] = [];
			const loop = runLoop({
				model: "m",
				input: "hi",
				transport,
				signal: abort.signal,
				...(options.tools ? { tools: fixedTools(options.tools) } : {}),
				append: (message) => void stored.push(message),
			});
			for await (const event of loop) {
				events.push(event);
				options.onEvent?.(event, () => abort.abort());
			}
			return summary(events, stored);
		},
	},
];

for (const driver of DRIVERS) {
	describe(`scriptedTransport with ${driver.name}`, () => {
		it("streams a text in chunks and ends with the whole message", async () => {
			const transport = scriptedTransport(["你好，世界 ☀️"], { chunkSize: 3 });
			assert.equal(transport.remaining, 1);
			const run = await driver.run(transport);
			assert.deepEqual(run.deltas, ["你好，", "世界 ", "☀️"]);
			assert.equal(messageText(run.reply as AssistantMessage), "你好，世界 ☀️");
			assert.equal(run.reply?.stopReason, "stop");
			assert.equal(run.reply?.provider, "scripted");
			assert.equal(run.reply?.api, "scripted");
			assert.equal(run.reply?.model, "m");
			assert.equal(transport.requests.length, 1);
			assert.equal(transport.requests[0].messages.at(-1)?.role, "user");
			assert.equal(transport.remaining, 0);
			assert.deepEqual(run.events.at(-1), { type: "agent_settled", aborted: false });
		});

		it("sends a whole text as one delta by default", async () => {
			const run = await driver.run(scriptedTransport(["one piece"]));
			assert.deepEqual(run.deltas, ["one piece"]);
		});

		it("makes tool calls, then answers the request that carries their results", async () => {
			const ran: unknown[] = [];
			const args = { city: "北京" };
			const transport = scriptedTransport([
				{
					text: "checking",
					toolCalls: [
						{ name: "lookup", arguments: args },
						{ name: "lookup", id: "mine" },
					],
				},
				"sunny in 北京",
			]);
			const run = await driver.run(transport, { tools: [lookup(ran)] });
			assert.deepEqual(ran[0], { city: "北京" });
			// The second call lacks the required argument: the kernel answers it, the tool does not run.
			assert.equal(ran.length, 1);
			const results = run.messages.filter((message) => message.role === "toolResult");
			assert.deepEqual(
				results.map((result) => result.toolCallId),
				["call_1", "mine"],
			);
			assert.equal(results[0].isError, false);
			assert.equal(results[1].isError, true);
			assert.equal(transport.requests.length, 2);
			assert.equal(transport.requests[1].messages.at(-1)?.role, "toolResult");
			assert.equal(messageText(run.reply as AssistantMessage), "sunny in 北京");
			assert.deepEqual(
				run.messages
					.filter((message): message is AssistantMessage => message.role === "assistant")
					.map((message) => message.stopReason),
				["toolUse", "stop"],
			);
			// The script's own objects are not the ones the kernel froze.
			assert.equal(Object.isFrozen(args), false);
		});

		it("fails a request: the run ends with an error reply, not a throw", async () => {
			const run = await driver.run(scriptedTransport([{ error: "HTTP 503: overloaded" }]));
			assert.equal(run.reply?.stopReason, "error");
			assert.equal(run.reply?.errorMessage, "HTTP 503: overloaded");
			assert.deepEqual(run.events.at(-1), { type: "agent_settled", aborted: false });
		});

		it("stops between two deltas once the request is cancelled", async () => {
			const transport = scriptedTransport(["abcdef"], { chunkSize: 2 });
			const run = await driver.run(transport, {
				onEvent: (event, abort) => {
					if (event.type === "text_delta") abort();
				},
			});
			assert.deepEqual(run.deltas, ["ab"]);
			assert.equal(run.reply?.stopReason, "aborted");
			assert.equal(messageText(run.reply as AssistantMessage), "ab");
			assert.deepEqual(run.events.at(-1), { type: "agent_settled", aborted: true });
		});

		it("computes a reply from the request, also asynchronously", async () => {
			const seen: string[] = [];
			const echo: ScriptedReply = async (request) => {
				const last = request.messages.at(-1);
				seen.push(last?.role ?? "none");
				return () => `echo: ${last?.role === "user" ? messageText(last) : "?"}`;
			};
			const run = await driver.run(scriptedTransport([echo]));
			assert.deepEqual(seen, ["user"]);
			assert.equal(messageText(run.reply as AssistantMessage), "echo: hi");
		});

		it("fails a request with an error of the test's own", async () => {
			const failure = new TauError("http_error", "HTTP 429: slow down");
			const run = await driver.run(scriptedTransport([() => ({ error: failure })]));
			assert.equal(run.reply?.stopReason, "error");
			assert.equal(run.reply?.errorMessage, "HTTP 429: slow down");
		});

		it("a reply function's throw rejects the run, as thrown, sync or async (P122)", async () => {
			const failure = new Error("expected 2 messages, got 1");
			const sync: ScriptedReply = () => {
				throw failure;
			};
			for (const reply of [sync, async () => sync({ messages: [] })] as ScriptedReply[]) {
				await assert.rejects(driver.run(scriptedTransport([reply])), (error: unknown) => error === failure);
			}
			const notAReply = (() => 42) as unknown as ScriptedReply;
			await assert.rejects(driver.run(scriptedTransport([notAReply])), { code: "invalid_options" });
		});

		it("a reply the output limit cut off (P122)", async () => {
			const run = await driver.run(scriptedTransport([{ text: "half of", stopReason: "length" }]));
			assert.equal(run.reply?.stopReason, "length");
			assert.equal(messageText(run.reply as AssistantMessage), "half of");
		});

		it("rejects the run when the script ran out, naming the request", async () => {
			const transport = scriptedTransport([{ toolCalls: [{ name: "lookup", arguments: { city: "x" } }] }]);
			await assert.rejects(driver.run(transport, { tools: [lookup([])] }), (error: unknown) => {
				assert.ok(error instanceof TauError);
				assert.equal(error.code, "invalid_state");
				assert.match(error.message, /request 2 has no scripted reply \(the script has 1\)/);
				return true;
			});
			assert.equal(transport.requests.length, 2);
			assert.equal(transport.remaining, 0);
		});
	});
}

describe("the testing entry", () => {
	it("assistantMessage fills in the required fields of each kind of reply", () => {
		const text = assistantMessage("hello");
		assert.deepEqual(
			{ ...text, timestamp: 0 },
			{
				role: "assistant",
				api: "scripted",
				provider: "scripted",
				model: "scripted",
				usage: text.usage,
				content: [{ type: "text", text: "hello" }],
				stopReason: "stop",
				timestamp: 0,
			},
		);
		assert.equal(text.usage.input + text.usage.output, 0);
		assert.equal(typeof text.timestamp, "number");
		const calls = assistantMessage({ text: "t", toolCalls: [{ name: "a" }, { name: "b", arguments: { n: 1 } }] });
		assert.equal(calls.stopReason, "toolUse");
		assert.deepEqual(calls.content, [
			{ type: "text", text: "t" },
			{ type: "toolCall", id: "call_1", name: "a", arguments: {} },
			{ type: "toolCall", id: "call_2", name: "b", arguments: { n: 1 } },
		]);
		const failed = assistantMessage({ error: "boom" });
		assert.equal(failed.stopReason, "error");
		assert.equal(failed.errorMessage, "boom");
		assert.deepEqual(failed.content, []);
		assert.deepEqual(assistantMessage("").content, []);
	});

	it("numbers default call ids across the whole script and refuses a bad chunkSize", async () => {
		const ids: string[] = [];
		const transport: ScriptedTransport = scriptedTransport([
			{ toolCalls: [{ name: "lookup", arguments: { city: "a" } }] },
			{ toolCalls: [{ name: "lookup", arguments: { city: "b" } }] },
			"done",
		]);
		for await (const event of runLoop({ model: "m", input: "go", transport, tools: fixedTools([lookup([])]) })) {
			if (event.type === "tool_start") ids.push(event.toolCall.id);
		}
		assert.deepEqual(ids, ["call_1", "call_2"]);
		for (const chunkSize of [0, 1.5, -1, Number.NaN]) {
			assert.throws(() => scriptedTransport([], { chunkSize }), { code: "invalid_options" });
		}
	});

	it("is exported as ./testing, published from dist, and imported by no other kernel module", async () => {
		const pkg = JSON.parse(readFileSync(join(KERNEL, "package.json"), "utf8"));
		assert.equal(pkg.exports["./testing"], "./src/testing.ts");
		const lib = await import(pathToFileURL(join(ROOT, "scripts", "release-lib.mjs")).href);
		assert.deepEqual(lib.toPublishManifest(pkg, "kernel").exports["./testing"], {
			types: "./dist/testing.d.ts",
			default: "./dist/testing.js",
		});
		const src = join(KERNEL, "src");
		// Type imports included: nothing in the kernel is written against its test helper.
		const importers = readdirSync(src).filter(
			(file) => file !== "testing.ts" && /["']\.\/testing\.ts["']/.test(readFileSync(join(src, file), "utf8")),
		);
		assert.deepEqual(importers, []);
	});
});
