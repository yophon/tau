// P72 (D72): the kernel keeps two mechanisms — a side request over the next request's prefix, and a
// child Agent derived from its parent — while /btw (packages/cli/src/aside.ts) and what a subagent
// is (packages/ext-subagents/src/run.ts) moved out.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent } from "../src/agent.ts";
import { ExtensionRegistry } from "../src/extensions.ts";
import type { AgentMessage } from "../src/messages.ts";
import type { ApprovalRequest, ToolPolicy } from "../src/policy.ts";
import type { Tool } from "../src/tools.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "./helpers.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake-model" };

type WireRequest = { messages: Array<{ role: string; content: unknown }> };

describe("P72: the side request", () => {
	it("sends the next request's prefix (context hook applied) plus what extend appends, and logs its usage", async () => {
		const requests: unknown[] = [];
		const extensions = await ExtensionRegistry.load([
			(api) =>
				void api.on("context", (event) => ({
					messages: event.messages.map((message) =>
						message.role === "user" && typeof message.content === "string"
							? { ...message, content: `${message.content} [ctx]` }
							: message,
					),
				})),
		]);
		const agent = new Agent(
			withCompat({
				config,
				platform: fakePlatform(
					[
						makeSseResponse(textTurn("hello")),
						makeSseResponse(textTurn("side answer")),
						makeSseResponse(textTurn("next")),
					],
					requests,
				),
				systemPrompt: "base",
				extensions,
			}),
		);
		for await (const _event of agent.prompt("hi")) {
			// drain
		}
		const seen: Array<{ model: string; provider: string; api: string }> = [];
		const streamed: string[] = [];
		const result = await agent.sideRequest({
			extend: (prefix, labels) => {
				seen.push(labels);
				return [...prefix, { role: "user", content: "side?", timestamp: 0 } satisfies AgentMessage];
			},
			onText: (delta) => streamed.push(delta),
			usageKind: "probe",
		});
		assert.equal(result.text, "side answer");
		assert.equal(result.message.stopReason, "stop");
		assert.deepEqual(streamed.join(""), "side answer");
		assert.equal(seen[0]?.model, "fake-model");
		for await (const _event of agent.prompt("again")) {
			// drain
		}
		const side = requests[1] as WireRequest;
		const next = requests[2] as WireRequest;
		// Same prefix as the next request would send: the system prompt and the turn so far, hook applied.
		assert.deepEqual(side.messages.slice(0, -1), next.messages.slice(0, -1));
		assert.equal(side.messages.at(-1)?.content, "side?");
		assert.equal(side.messages.find((message) => message.role === "user")?.content, "hi [ctx]");
		// Nothing joined the conversation; the usage did.
		assert.equal(agent.messages.filter((message) => message.role === "user").length, 2);
		await agent.flush();
		const usage = agent
			.sessionManager()
			.getEntries()
			.filter((entry) => entry.type === "usage");
		assert.deepEqual(
			usage.map((entry) => entry.type === "usage" && entry.kind),
			["probe"],
		);
	});

	it("logs a side_request usage entry by default and is on the extension context", async () => {
		const agent = new Agent(withCompat({ config, platform: fakePlatform([makeSseResponse(textTurn("answer"))]) }));
		const ctx = agent.extensionContext();
		assert.ok(ctx.sideRequest);
		const result = await ctx.sideRequest();
		assert.equal(result.text, "answer");
		await agent.flush();
		const kinds = agent
			.sessionManager()
			.getEntries()
			.flatMap((entry) => (entry.type === "usage" ? [entry.kind] : []));
		assert.deepEqual(kinds, ["side_request"]);
	});
});

describe("P72: spawning a child agent", () => {
	const echo = (name: string): Tool => ({
		name,
		description: name,
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: `${name} ran` }] }),
	});

	it("inherits the parent's system prompt, or gives it to a function; picks and overrides tools by name", async () => {
		const requests: unknown[] = [];
		const override: Tool = {
			...echo("b"),
			execute: async () => ({ content: [{ type: "text", text: "b (override)" }] }),
		};
		const parent = new Agent(
			withCompat({
				config,
				platform: fakePlatform(
					[
						makeSseResponse(textTurn("first child")),
						makeSseResponse(toolCallTurn("b", {})),
						makeSseResponse(textTurn("second child")),
					],
					requests,
				),
				systemPrompt: "base",
				tools: [echo("a"), echo("b")],
			}),
		);
		const first = await parent.spawnAgent();
		for await (const _event of first.prompt("one")) {
			// drain
		}
		assert.equal((requests[0] as WireRequest).messages[0]?.content, "base");
		const second = await parent.spawnAgent({
			systemPrompt: (prompt) => `${prompt}\n\nextra`,
			toolNames: ["b", "missing"],
			toolOverrides: [override],
		});
		assert.deepEqual(
			second.getAllTools().map((tool) => tool.name),
			["b"],
		);
		for await (const _event of second.prompt("two")) {
			// drain
		}
		assert.equal((requests[1] as WireRequest).messages[0]?.content, "base\n\nextra");
		const toolResult = second.messages.find((message) => message.role === "toolResult");
		assert.ok(toolResult && toolResult.role === "toolResult");
		assert.deepEqual(toolResult.content, [{ type: "text", text: "b (override)" }]);
		// The parent is untouched.
		assert.equal(parent.messages.length, 0);
	});

	it("asks through the parent's approval handler, marked with the child", async () => {
		const asked: ApprovalRequest[] = [];
		const askAll: ToolPolicy = { assess: () => ({ action: "ask", risk: "medium" }) };
		const parent = new Agent(
			withCompat({
				config,
				platform: fakePlatform([makeSseResponse(toolCallTurn("a", {})), makeSseResponse(textTurn("done"))]),
				tools: [echo("a")],
				policy: askAll,
				onApproval: async (request) => {
					asked.push(request);
					return true;
				},
			}),
		);
		const child = await parent.extensionContext().spawnAgent?.({ label: "scout", detached: true });
		assert.ok(child);
		for await (const _event of child.prompt("go")) {
			// drain
		}
		assert.deepEqual(
			asked.map((request) => [request.toolName, request.subagent, request.detached]),
			[["a", "scout", true]],
		);
	});

	it("subagent_start and subagent_stop are not kernel events any more; askAside and ctx.runSubagent are gone", async () => {
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.on("subagent_start" as never, () => undefined);
				api.on("subagent_stop" as never, () => undefined);
			},
		]);
		assert.deepEqual(registry.undefinedEvents().sort(), ["subagent_start", "subagent_stop"]);
		const agent = new Agent(withCompat({ config, platform: fakePlatform([]) }));
		assert.equal("askAside" in agent, false);
		assert.equal("runSubagent" in agent.extensionContext(), false);
		assert.equal(typeof agent.extensionContext().spawnAgent, "function");
	});
});
