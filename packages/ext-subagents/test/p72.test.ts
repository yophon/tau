// P72 (D72): what a subagent is moved here from the kernel — runSubagent, and the lifecycle events
// this package defines (P71's non-kernel events). The first test is the kernel's former P44 case
// (test/p44.test.ts), its assertions unchanged. P73: the child comes from createAgent (childAgents).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, type ExtensionContext, ExtensionRegistry, type Tool } from "@yophon/tau-kernel";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import {
	childAgents,
	createSubagentsExtension,
	runSubagent,
	type SubagentLifecycle,
	type SubagentStopEvent,
	subagentEvents,
	subagentLifecycle,
} from "../src/index.ts";

test("subagent_start adds context to the child; subagent_stop keeps it going (Claude Code's SubagentStart/Stop)", async () => {
	const stops: SubagentStopEvent[] = [];
	const starts: Array<{ agentType?: string; prompt: string }> = [];
	let lifecycle: SubagentLifecycle | undefined;
	const extensions = await ExtensionRegistry.load([
		subagentEvents(),
		(api) => {
			lifecycle = subagentLifecycle(api.events);
			api.on("subagent_start", (event) => {
				starts.push({ ...(event.agentType ? { agentType: event.agentType } : {}), prompt: event.prompt });
				return { context: "Remember: be brief." };
			});
			api.on("subagent_stop", (event) => {
				stops.push(event);
				return event.stopHookActive ? undefined : { continue: "Now double-check." };
			});
		},
	]);
	const taskTool: Tool = {
		name: "task",
		description: "Delegate",
		parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
		execute: async (args, signal, _onUpdate, ctx) => {
			const result = ctx
				? await runSubagent(
						ctx,
						String(args.prompt),
						{ createAgent: children.createAgent, label: "scout", ...(lifecycle ? { lifecycle } : {}) },
						signal,
					)
				: undefined;
			return { content: [{ type: "text", text: result?.text ?? "missing" }] };
		},
	};
	const requests: unknown[] = [];
	const children = childAgents();
	const options = withCompat({
		config: { baseUrl: "https://fake.test/v1", model: "fake-model" },
		platform: fakePlatform(
			[
				makeSseResponse(toolCallTurn("task", { prompt: "look around" })),
				makeSseResponse(textTurn("first look")),
				makeSseResponse(textTurn("checked")),
				makeSseResponse(textTurn("parent done")),
			],
			requests,
		),
		systemPrompt: "base",
		tools: [taskTool],
		extensions,
	});
	const agent = new Agent(options);
	children.attach(agent, options);
	for await (const _event of agent.prompt("go")) {
		// drain
	}
	assert.deepEqual(starts, [{ agentType: "scout", prompt: "look around" }]);
	const first = requests[1] as { messages: Array<{ role: string; content: string }> };
	assert.equal(first.messages[0]?.content, "base\n\nRemember: be brief.");
	const second = requests[2] as { messages: Array<{ role: string; content: string }> };
	assert.equal(second.messages.at(-1)?.content, "Now double-check.");
	assert.deepEqual(
		stops.map((event) => [event.agentType, event.lastAssistantMessage, event.stopHookActive]),
		[
			["scout", "first look", false],
			["scout", "checked", true],
		],
	);
	assert.equal(stops[0]?.agentId, stops[1]?.agentId);
});

test("the lifecycle events belong to this package: defined once per registry, found by its event bus", async () => {
	let bus: Parameters<typeof subagentLifecycle>[0] | undefined;
	const registry = await ExtensionRegistry.load([
		createSubagentsExtension(),
		subagentEvents(),
		(api) => {
			bus = api.events;
			api.on("subagent_start", () => undefined);
		},
	]);
	assert.equal(registry.eventOwner("subagent_start"), "extension #1");
	assert.equal(registry.eventOwner("subagent_stop"), "extension #1");
	assert.deepEqual(registry.undefinedEvents(), []);
	assert.deepEqual(registry.warnings, [], "the second definer in one registry reuses the first's channels");
	assert.ok(bus);
	const lifecycle = subagentLifecycle(bus);
	assert.ok(lifecycle?.start && lifecycle.stop);
	// A registry without the package has no lifecycle; the events are not the kernel's (P72).
	const bare = await ExtensionRegistry.load([(api) => void api.on("subagent_start", () => undefined)]);
	assert.equal(bare.eventOwner("subagent_start"), undefined);
	assert.deepEqual(bare.undefinedEvents(), ["subagent_start"]);
});

test("runSubagent without a lifecycle fires no events; without createAgent it says subagents are unavailable", async () => {
	const starts: string[] = [];
	const extensions = await ExtensionRegistry.load([
		subagentEvents(),
		(api) => void api.on("subagent_start", (event) => void starts.push(event.prompt)),
	]);
	const children = childAgents();
	const options = withCompat({
		config: { baseUrl: "https://fake.test/v1", model: "fake-model" },
		platform: fakePlatform([makeSseResponse(textTurn("child answer"))]),
		extensions,
	});
	const agent = new Agent(options);
	children.attach(agent, options);
	const result = await runSubagent(agent.extensionContext(), "work", { createAgent: children.createAgent });
	assert.equal(result.text, "child answer");
	assert.deepEqual(starts, []);
	const noSpawn = { messages: [] } satisfies ExtensionContext;
	await assert.rejects(runSubagent(noSpawn, "work"), /Subagents are not available in this host\./);
});
