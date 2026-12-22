// P77a (D77a): the kernel has no protocol callbacks, prices or image processing. Its request carries
// messages, model, thinking level and the like — headers, provider callbacks and prices are a host's
// wrapped transport's (@yophon/tau-providers createProviderEvents, withPricing); tool result images are
// @yophon/tau-tools' createToolResultImages. What stays here: the tool_result event shows the result as
// logged (after message_end handlers), and usage is recorded as the transport reported it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, type AgentEvent } from "../src/agent.ts";
import { ExtensionRegistry } from "../src/extensions.ts";
import { type AssistantMessage, emptyUsage, type ToolResultMessage } from "../src/messages.ts";
import type { Tool } from "../src/tools.ts";
import type { ChatTransport, TransportRequest } from "../src/transport.ts";

/** Scripted replies: a tool call first when asked, then text; usage with whatever cost the script gives. */
function scripted(replies: Array<{ toolCall?: string; text?: string; cost?: number }>): ChatTransport {
	return async function* (request: TransportRequest) {
		const reply = replies.shift() ?? { text: "" };
		const usage = { ...emptyUsage(), input: 10, output: 5, totalTokens: 15 };
		if (reply.cost !== undefined) usage.cost = { ...usage.cost, input: reply.cost, total: reply.cost };
		const message: AssistantMessage = {
			role: "assistant",
			content: reply.toolCall
				? [{ type: "toolCall", id: "call_1", name: reply.toolCall, arguments: {} }]
				: [{ type: "text", text: reply.text ?? "" }],
			api: "test-api",
			provider: "test",
			model: request.model ?? "unknown",
			usage,
			stopReason: reply.toolCall ? "toolUse" : "stop",
			timestamp: Date.now(),
		};
		if (reply.toolCall) yield { type: "tool_call", toolCall: message.content[0] as never };
		yield { type: "response_end", message };
	};
}

const echo: Tool = {
	name: "echo",
	description: "echo",
	parameters: { type: "object", properties: {} },
	execute: async () => ({ content: [{ type: "text", text: "raw" }], details: { from: "tool" } }),
};

async function run(agent: Agent, prompt: string): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt(prompt)) events.push(event);
	return events;
}

describe("P77a: the tool_result event shows the logged result", () => {
	it("after message_end handlers changed it, as assistant_message does", async () => {
		const extensions = await ExtensionRegistry.load([
			(api) => {
				api.on("message_end", (event) => {
					const message = event.message;
					if (message.role !== "toolResult") return undefined;
					return {
						message: { ...message, content: [{ type: "text", text: "shrunk" }], details: { from: "message_end" } },
					};
				});
			},
		]);
		const agent = new Agent({
			model: { id: "m" },
			transport: scripted([{ toolCall: "echo" }, { text: "done" }]),
			tools: [echo],
			extensions,
		});
		const events = await run(agent, "go");
		const shown = events.find((event) => event.type === "tool_result");
		assert.ok(shown?.type === "tool_result");
		const logged = agent.messages.find((message): message is ToolResultMessage => message.role === "toolResult");
		assert.deepEqual(shown.result.content, logged?.content);
		assert.deepEqual(shown.result.content, [{ type: "text", text: "shrunk" }]);
		assert.deepEqual(shown.result.details, { from: "message_end" });
	});

	it("unchanged by message_end: the tool's own result, shape kept", async () => {
		const agent = new Agent({
			model: { id: "m" },
			transport: scripted([{ toolCall: "echo" }, { text: "done" }]),
			tools: [echo],
		});
		const events = await run(agent, "go");
		const shown = events.find((event) => event.type === "tool_result");
		assert.ok(shown?.type === "tool_result");
		assert.deepEqual(shown.result, {
			content: [{ type: "text", text: "raw" }],
			details: { from: "tool" },
			isError: false,
		});
	});
});

describe("P77a: usage as the transport reported it", () => {
	it("a reply's cost is the transport's: filled when it priced, zero when it did not", async () => {
		const agent = new Agent({ model: { id: "m" }, transport: scripted([{ text: "a", cost: 0.25 }, { text: "b" }]) });
		await run(agent, "one");
		await run(agent, "two");
		const replies = agent.messages.filter((message): message is AssistantMessage => message.role === "assistant");
		assert.deepEqual(
			replies.map((message) => message.usage.cost.total),
			[0.25, 0],
		);
		assert.equal(agent.getSessionUsage().cost.total, 0.25);
	});
});

describe("P77a: no protocol fields in the kernel's channel", () => {
	it("TransportRequest and ChatTransport carry no headers, provider callbacks or capability flags", () => {
		const request: TransportRequest = {
			messages: [],
			// @ts-expect-error P77a: headers are @yophon/tau-providers' ProviderRequest
			headers: {},
		};
		const transport: ChatTransport = scripted([]);
		// @ts-expect-error P77a: supportsHeaders is @yophon/tau-providers' ProviderTransport
		assert.equal(transport.supportsHeaders, undefined);
		// @ts-expect-error P77a: onPayload is @yophon/tau-providers' ProviderRequest
		assert.equal(request.onPayload, undefined);
	});
});
