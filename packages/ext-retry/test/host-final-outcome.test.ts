// How a host tells a request that will be retried from a prompt that failed (P117): every failed
// attempt reaches the host as an assistant_message with stopReason "error" before the retry starts,
// so a host that throws on the first one ends the run and nothing is retried. The outcome of a
// prompt is the last assistant_message it emitted, read once the stream has ended (P119: not the
// last message of agent_end, which can be a tool result or a custom message, and a prompt can have
// more than one agent_end). The quickstart is written this way.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentEvent,
	type AssistantMessage,
	defaultPlatform,
	ExtensionRegistry,
	type Platform,
	type Tool,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { createRetry } from "../src/index.ts";

const platform: Platform = { ...defaultPlatform(), sleep: async () => {} };

async function agentWithRetries(replies: readonly ScriptedReply[]) {
	const transport = scriptedTransport(replies);
	const retry = createRetry({ retry: { maxRetries: 3, baseDelayMs: 1 } });
	const agent = new Agent({
		platform,
		model: { id: "scripted" },
		transport,
		extensions: await ExtensionRegistry.load([retry.extension], { strict: true }),
	});
	return { agent, transport };
}

/** The quickstart's loop: print the text, keep the last reply, judge it after the stream ended. */
async function ask(run: AsyncGenerator<AgentEvent>): Promise<{ text: string; final: AssistantMessage | undefined }> {
	let text = "";
	let final: AssistantMessage | undefined;
	for await (const event of run) {
		if (event.type === "text_delta") text += event.delta;
		if (event.type === "assistant_message") final = event.message;
	}
	return { text, final };
}

describe("a host reading the outcome of a prompt over retries", () => {
	it("two failed requests, then an answer: the outcome is the answer", async () => {
		const { agent, transport } = await agentWithRetries([
			{ error: "HTTP 429: rate limit exceeded" },
			{ error: "HTTP 503: service unavailable" },
			"The answer.",
		]);
		const { text, final } = await ask(agent.prompt("question"));
		assert.equal(transport.requests.length, 3);
		assert.equal(final?.stopReason, "stop");
		assert.equal(text, "The answer.");
		// The failed attempts are not part of what the model sees next.
		assert.deepEqual(
			agent.messages.filter((message) => message.role === "assistant").map((message) => message.stopReason),
			["stop"],
		);
	});

	it("every request fails: the outcome is the last failure, after the retries ran out", async () => {
		const failure = { error: "HTTP 503: service unavailable" };
		const { agent, transport } = await agentWithRetries([failure, failure, failure, failure]);
		const { final } = await ask(agent.prompt("question"));
		assert.equal(transport.requests.length, 4);
		assert.equal(final?.stopReason, "error");
		assert.match(final?.errorMessage ?? "", /503/);
		assert.equal(agent.isIdle, true);
	});

	it("a tool that ends the run: agent_end closes on its result, the last reply is still the outcome", async () => {
		const transport = scriptedTransport([{ toolCalls: [{ name: "done" }] }]);
		const done: Tool = {
			name: "done",
			description: "",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: "finished" }], terminate: true }),
		};
		const agent = new Agent({ platform, model: { id: "scripted" }, transport, tools: [done] });
		let closing: string | undefined;
		let final: AssistantMessage | undefined;
		for await (const event of agent.prompt("question")) {
			if (event.type === "assistant_message") final = event.message;
			if (event.type === "agent_end") closing = event.messages.at(-1)?.role;
		}
		assert.equal(closing, "toolResult");
		assert.equal(final?.stopReason, "toolUse");
		assert.equal(transport.requests.length, 1);
	});

	it("throwing on the first failed reply ends the run before anything is retried", async () => {
		const { agent, transport } = await agentWithRetries([{ error: "HTTP 429: rate limit exceeded" }, "The answer."]);
		await assert.rejects(async () => {
			for await (const event of agent.prompt("question")) {
				if (event.type === "assistant_message" && event.message.stopReason === "error") {
					throw new Error(event.message.errorMessage);
				}
			}
		}, /429/);
		assert.equal(transport.requests.length, 1);
		assert.equal(transport.remaining, 1);
	});
});
