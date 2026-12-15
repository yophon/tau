// P76 (D76): retries and model fallback left the kernel. What stays is mechanism: prepare_request
// routes one request (transport and model) without touching the agent's own; turn_end carries the
// error a transport threw (`failure`); a reply that ended in error or abort never runs its tool calls;
// an errored turn runs again only once its failed reply has left the context. Without an extension
// nothing retries. Retries themselves are packages/ext-retry/test/.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, type AgentEvent } from "../src/agent.ts";
import { HttpError, TauError } from "../src/errors.ts";
import { type Extension, ExtensionRegistry } from "../src/extensions.ts";
import { type AssistantMessage, emptyUsage, type ToolCall } from "../src/messages.ts";
import type { Tool } from "../src/tools.ts";
import type { ChatStreamEvent, ChatTransport, TransportRequest } from "../src/transport.ts";
import { fakePlatform } from "./helpers.ts";

function reply(
	text: string,
	stopReason: AssistantMessage["stopReason"] = "stop",
	toolCall?: ToolCall,
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }, ...(toolCall ? [toolCall] : [])],
		api: "x",
		provider: "x",
		model: "m",
		usage: emptyUsage(),
		stopReason,
		...(stopReason === "error" ? { errorMessage: "upstream broke" } : {}),
		timestamp: Date.now(),
	};
}

/** A transport running `steps` in turn (each an answer or a thrown error); records requests. */
function scripted(steps: (() => ChatStreamEvent[] | Error)[], requests: TransportRequest[] = []): ChatTransport {
	let call = 0;
	return async function* (request) {
		requests.push(request);
		const step = steps[call++];
		if (!step) throw new Error(`transport ran out of steps (call ${call})`);
		const result = step();
		if (result instanceof Error) throw result;
		yield* result;
	};
}

const answer =
	(text: string): (() => ChatStreamEvent[]) =>
	() => [
		{ type: "text_delta", delta: text },
		{ type: "response_end", message: reply(text) },
	];

async function agentWith(
	transport: ChatTransport,
	extensions: Extension[],
	tools: Tool[] = [],
	maxTurnsPerPrompt?: number,
): Promise<Agent> {
	return new Agent({
		model: { id: "m" },
		transport,
		platform: { ...fakePlatform([]), sleep: async () => {} },
		tools,
		extensions: await ExtensionRegistry.load(extensions),
		...(maxTurnsPerPrompt !== undefined ? { maxTurnsPerPrompt } : {}),
	});
}

async function drain(run: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

describe("P76 prepare_request", () => {
	it("routes this request only: the agent's transport, model and nextRequest stay, no model_change", async () => {
		const mainRequests: TransportRequest[] = [];
		const otherRequests: TransportRequest[] = [];
		const main = scripted([answer("from main")], mainRequests);
		const other = scripted([answer("from other")], otherRequests);
		const seen: string[] = [];
		const agent = await agentWith(main, [
			(api) => {
				api.on("prepare_request", (event) => {
					seen.push(`1:${event.model}:${event.transport === main}:${event.turnIndex}`);
					return { model: "routed" };
				});
			},
			(api) => {
				api.on("prepare_request", (event) => {
					seen.push(`2:${event.model}:${event.transport === main}`);
					return { transport: other };
				});
			},
			(api) => {
				api.on("prepare_request", (event) => {
					seen.push(`3:${event.model}:${event.transport === other}`);
					return undefined;
				});
			},
		]);
		await drain(agent.prompt("hi"));
		assert.deepEqual(seen, ["1:m:true:0", "2:routed:true", "3:routed:true"], "each handler sees the previous choice");
		assert.equal(mainRequests.length, 0);
		assert.deepEqual(
			otherRequests.map((request) => request.model),
			["routed"],
		);
		assert.equal(agent.model, "m");
		assert.equal(agent.transport, main);
		const next = await agent.nextRequest();
		assert.equal(next.transport, main);
		assert.equal(next.request.model, "m");
		const branch = agent.extensionContext().sessionManager?.getBranch() ?? [];
		assert.equal(branch.filter((entry) => entry.type === "model_change").length, 0);
	});
});

describe("P76 turn_end failure", () => {
	it("carries the thrown error; a reply that only says error carries none", async () => {
		const outcomes: [string, unknown][] = [];
		const thrown = new HttpError(503, "busy");
		const record: Extension = (api) => {
			api.on("turn_end", (event) => {
				outcomes.push([event.outcome, event.failure]);
				return undefined;
			});
		};
		await drain((await agentWith(scripted([() => thrown]), [record])).prompt("a"));
		await drain(
			(await agentWith(scripted([() => [{ type: "response_end", message: reply("", "error") }]]), [record])).prompt(
				"b",
			),
		);
		assert.equal(outcomes.length, 2);
		assert.equal(outcomes[0]?.[0], "error");
		assert.equal(outcomes[0]?.[1], thrown);
		assert.deepEqual(outcomes[1], ["error", undefined]);
	});

	it("a reply handed back as error (response_end) never runs its tool calls", async () => {
		let ran = 0;
		const tool: Tool = {
			name: "touch",
			description: "Has an effect",
			parameters: { type: "object", properties: {} },
			execute: async () => {
				ran++;
				return { content: [{ type: "text", text: "touched" }] };
			},
		};
		const call: ToolCall = { type: "toolCall", id: "c1", name: "touch", arguments: {} };
		const agent = await agentWith(
			scripted([
				() => [
					{ type: "tool_call", toolCall: call },
					{ type: "response_end", message: reply("", "error", call) },
				],
			]),
			[],
			[tool],
		);
		const events = await drain(agent.prompt("go"));
		assert.equal(ran, 0);
		assert.ok(!events.some((event) => event.type === "tool_start" || event.type === "tool_result"));
		assert.equal(agent.messages.filter((message) => message.role === "toolResult").length, 0);
		assert.equal((agent.messages.at(-1) as AssistantMessage).stopReason, "error");
	});
});

describe("P76 an errored turn runs again only without its failed reply", () => {
	it("continue with the failed reply still in context is refused; after the omit it runs again", async () => {
		const requests: TransportRequest[] = [];
		const errors: string[] = [];
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.on("turn_end", (event) => (event.outcome === "error" ? { continue: true } : undefined));
			},
		]);
		registry.setErrorSink(({ error }) => errors.push(error instanceof Error ? error.message : String(error)));
		const keep = new Agent({
			model: { id: "m" },
			transport: scripted([() => new TauError("network_error", "down"), answer("never")], requests),
			platform: { ...fakePlatform([]), sleep: async () => {} },
			extensions: registry,
		});
		await drain(keep.prompt("hi"));
		assert.equal(requests.length, 1, "not run again with the failed reply in context");
		assert.ok(errors.some((error) => error.includes("failed reply still in context")));

		// maxTurnsPerPrompt 1 below: the rerun does not count against the turn budget (P74).
		const again: TransportRequest[] = [];
		const omit = await agentWith(
			scripted([() => new TauError("network_error", "down"), answer("second time")], again),
			[
				(api) => {
					api.on("turn_end", async (event, ctx) => {
						if (event.outcome !== "error") return undefined;
						await ctx.appendContextEdit?.(event.messageEntryId, null);
						return { continue: true };
					});
				},
			],
			[],
			1,
		);
		await drain(omit.prompt("hi"));
		assert.equal(again.length, 2);
		assert.equal(
			again[1]?.messages.some((message) => message.role === "assistant"),
			false,
			"the rerun's request has no failed reply",
		);
		assert.equal((omit.messages.at(-1) as AssistantMessage).stopReason, "stop");
	});

	it("without an extension nothing retries, even with sleep and a retryable failure", async () => {
		const requests: TransportRequest[] = [];
		const agent = await agentWith(scripted([() => new HttpError(503, "overloaded"), answer("unused")], requests), []);
		const events = await drain(agent.prompt("hi"));
		assert.equal(requests.length, 1);
		assert.ok(!events.some((event) => (event.type as string).startsWith("auto_retry")));
		assert.equal((agent.messages.at(-1) as AssistantMessage).stopReason, "error");
	});
});
