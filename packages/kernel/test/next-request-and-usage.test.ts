// P73 (D73): the kernel has no subagents, side requests or text requests outside the conversation.
// It gives neutral reads and a write instead: nextRequest() (what the next request would go out
// with), appendUsage() (a `usage` entry, P77a: written as given, priced by the transport) and the
// modelInfo / transport getters. /btw sends its request in packages/cli/src/aside.ts; children are
// built by @yophon/tau-ext-subagents. The headers a request carries are the host's wrapped
// transport's since P77a (packages/providers/test/provider-events.test.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent } from "../src/agent.ts";
import { ExtensionRegistry } from "../src/extensions.ts";
import { type AssistantMessage, emptyUsage, type Usage } from "../src/messages.ts";
import type { ChatTransport, TransportRequest } from "../src/transport.ts";
import { fakePlatform } from "./helpers.ts";

/** A transport that records every request and answers with the next scripted text. */
function recording(replies: string[], labels: { provider?: string; api?: string } = {}) {
	const requests: TransportRequest[] = [];
	const transport: ChatTransport = async function* (request) {
		requests.push(request);
		const text = replies.shift() ?? "";
		yield { type: "text_delta", delta: text };
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "test-api",
			provider: "test-provider",
			model: request.model ?? "unknown",
			usage: { ...emptyUsage(), input: 1000, output: 100, totalTokens: 1100 },
			stopReason: "stop",
			timestamp: Date.now(),
		};
		yield { type: "response_end", message };
	};
	if (labels.provider) transport.provider = labels.provider;
	if (labels.api) transport.api = labels.api;
	return { transport, requests };
}

async function drain(agent: Agent, prompt: string): Promise<void> {
	for await (const _event of agent.prompt(prompt)) {
		// drain
	}
}

const usageOf = (input: number, output: number): Usage => ({
	...emptyUsage(),
	input,
	output,
	totalTokens: input + output,
});

describe("P73: nextRequest", () => {
	it("is the request the loop sends next: the same messages through the context hook, model, thinking level", async () => {
		let contextCalls = 0;
		const extensions = await ExtensionRegistry.load([
			(api) => {
				api.on("context", (event) => {
					contextCalls++;
					return {
						messages: event.messages.map((message) =>
							message.role === "user" && typeof message.content === "string"
								? { ...message, content: `${message.content} [ctx]` }
								: message,
						),
					};
				});
			},
		]);
		const { transport, requests } = recording(["hello", "next"], { provider: "probe", api: "probe-api" });
		const agent = new Agent({
			model: { id: "fake-model" },
			transport,
			platform: fakePlatform([]),
			systemPrompt: "base",
			extensions,
			thinkingLevel: "high",
		});
		await drain(agent, "hi");
		const before = contextCalls;
		const next = await agent.nextRequest();
		assert.equal(contextCalls, before + 1, "the context hook ran");
		assert.equal(next.transport, transport);
		assert.deepEqual(next.labels, { provider: "probe", api: "probe-api" });
		assert.equal(next.request.model, "fake-model");
		assert.equal(next.request.thinkingLevel, "high");
		// P77a: no protocol fields — headers, provider callbacks — in the kernel's request.
		assert.deepEqual(Object.keys(next.request).sort(), ["messages", "model", "thinkingLevel"]);
		assert.equal("signal" in next.request, false);
		// Nothing was sent or recorded.
		assert.equal(requests.length, 1);
		assert.equal(agent.messages.filter((message) => message.role === "user").length, 1);
		await drain(agent, "again");
		const sent = requests[1];
		assert.ok(sent);
		// The prefix the next request carried, hook applied: what nextRequest gave, plus the new prompt.
		assert.deepEqual(sent.messages.slice(0, -1), next.request.messages);
		assert.equal(
			next.request.messages.find((message) => message.role === "user")?.content,
			"hi [ctx]",
			"the context hook's rewrite",
		);
		assert.equal(sent.model, next.request.model);
		assert.equal(sent.thinkingLevel, next.request.thinkingLevel);
	});

	it("{ context: false } gives the channel only: no messages and no context handler", async () => {
		let contextCalls = 0;
		const extensions = await ExtensionRegistry.load([
			(api) => {
				api.on("context", () => {
					contextCalls++;
					return undefined;
				});
			},
		]);
		const { transport } = recording(["hello"]);
		const agent = new Agent({ model: { id: "m" }, transport, platform: fakePlatform([]), extensions });
		await drain(agent, "hi");
		const before = contextCalls;
		const next = await agent.nextRequest({ context: false });
		assert.equal(contextCalls, before);
		assert.deepEqual(next.request.messages, []);
		assert.equal(next.request.model, "m");
		assert.equal(next.transport, transport);
	});
});

describe("P73: appendUsage", () => {
	it("logs a usage entry as given (P77a: its cost is the transport's), after the writes queued before it", async () => {
		const { transport } = recording([]);
		const agent = new Agent({ model: { id: "m" }, transport, platform: fakePlatform([]) });
		const priced: Usage = {
			...usageOf(1_000_000, 100_000),
			cost: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, total: 3 },
		};
		const first = agent.appendUsage({ kind: "a", provider: "p", model: "priced", usage: priced });
		const second = agent.appendUsage({
			kind: "b",
			provider: "p",
			model: "free",
			usage: usageOf(10, 1),
			note: "unpriced",
		});
		await Promise.all([first, second]);
		const usages = agent
			.sessionManager()
			.getEntries()
			.flatMap((entry) => (entry.type === "usage" ? [entry] : []));
		assert.deepEqual(
			usages.map((entry) => [entry.kind, entry.provider, entry.model, entry.note]),
			[
				["a", "p", "priced", undefined],
				["b", "p", "free", "unpriced"],
			],
		);
		assert.equal(usages[0]?.usage.cost.input, 2);
		assert.equal(usages[0]?.usage.cost.output, 1);
		assert.equal(usages[0]?.usage.cost.total, 3);
		assert.equal(usages[1]?.usage.cost.total, 0, "an unpriced usage: as given");
		// Counted in the session totals, never in the context.
		assert.equal(agent.getSessionUsage().totalTokens, 1_100_011);
		assert.equal(agent.messages.length, 0);
	});
});

describe("P73: modelInfo and transport", () => {
	it("read what the host gave, and what setModel switched to", async () => {
		const first = recording([]);
		const second = recording([], { provider: "other" });
		const agent = new Agent({ model: { id: "a", contextWindow: 1000 }, transport: first.transport });
		assert.deepEqual(agent.modelInfo, { id: "a", contextWindow: 1000 });
		assert.equal(agent.transport, first.transport);
		agent.setModel("b", { transport: second.transport, contextWindow: 2000 });
		assert.deepEqual(agent.modelInfo, { id: "b", contextWindow: 2000 });
		assert.equal(agent.transport, second.transport);
		assert.equal(agent.provider, "other");
	});

	it("the extension context has nextRequest, appendUsage and modelInfo", async () => {
		const { transport } = recording([]);
		const agent = new Agent({ model: { id: "m", contextWindow: 42 }, transport });
		const ctx = agent.extensionContext();
		assert.deepEqual(ctx.modelInfo, { id: "m", contextWindow: 42 });
		const next = await ctx.nextRequest?.();
		assert.equal(next?.transport, transport);
		await ctx.appendUsage?.({ kind: "probe", provider: "p", model: "m", usage: usageOf(1, 1) });
		assert.deepEqual(
			agent
				.sessionManager()
				.getEntries()
				.flatMap((entry) => (entry.type === "usage" ? [entry.kind] : [])),
			["probe"],
		);
	});
});

describe("P73: no subagents, side requests or completeText in the kernel", () => {
	it("Agent and the extension context have none of them; subagent_start/stop are not kernel events", async () => {
		const { transport } = recording([]);
		const agent = new Agent({ model: { id: "m" }, transport });
		for (const name of ["spawnAgent", "sideRequest", "completeText", "askAside"]) {
			assert.equal(name in agent, false, name);
		}
		const ctx = agent.extensionContext();
		for (const name of ["spawnAgent", "sideRequest", "runSubagent"]) {
			assert.equal(name in ctx, false, name);
		}
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.on("subagent_start" as never, () => undefined);
				api.on("subagent_stop" as never, () => undefined);
			},
		]);
		assert.deepEqual(registry.undefinedEvents().sort(), ["subagent_start", "subagent_stop"]);
	});
});
