// P97: an agent is built from its parts (loop, session log, tool execution) and bound to its registry.
// Binding another agent to the registry makes the earlier one's binding stale: its ctx can no longer
// command the host on the new agent's behalf, while the registry's actions follow the new agent. A
// composition with noToolExecution runs the standard loop without bundling the tool batch scheduler.
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { AgentCore, createNestedCalls, createSessionLog, NO_TOOLS_TEXT, noToolExecution } from "../src/compose.ts";
import {
	Agent,
	type AgentEvent,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	type ExtensionContext,
	ExtensionRegistry,
	emptyUsage,
	TauError,
	type Tool,
	type ToolCall,
	type ToolResultMessage,
	type TransportRequest,
	textResult,
} from "../src/index.ts";
import { batchToolExecution, createTurnLoop } from "../src/standard.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");

interface Reply {
	text: string;
	toolCalls?: ToolCall[];
}

function scripted(replies: Reply[], seen: TransportRequest[] = []): ChatTransport {
	const transport = async function* (request: TransportRequest): AsyncGenerator<ChatStreamEvent> {
		seen.push(request);
		const reply = replies.shift();
		if (!reply) throw new TauError("stream_error", "no scripted reply left");
		yield { type: "text_delta", delta: reply.text };
		for (const toolCall of reply.toolCalls ?? []) yield { type: "tool_call", toolCall };
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: reply.text }, ...(reply.toolCalls ?? [])],
			api: "script",
			provider: "script",
			model: request.model ?? "unknown",
			usage: emptyUsage(),
			stopReason: reply.toolCalls?.length ? "toolUse" : "stop",
			timestamp: Date.now(),
		};
		yield { type: "response_end", message };
	} as ChatTransport;
	transport.provider = "script";
	transport.api = "script";
	return transport;
}

async function collect(run: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

const isStale = (error: unknown): boolean => error instanceof TauError && error.code === "stale_extension";

test("P97: a second agent on the registry takes the binding; the first one's ctx cannot command the host", async () => {
	const registry = await ExtensionRegistry.load([]);
	const host = { submitted: [] as unknown[], resumed: 0, shutdowns: 0, aborts: 0 };
	// The host attaches its actions once (as the CLI does) and reuses the registry for each agent in turn.
	registry.attachHostActions({
		submitPrompt: (content) => host.submitted.push(content),
		resumeTurn: () => host.resumed++,
		shutdown: () => host.shutdowns++,
		abort: () => host.aborts++,
	});
	const first = new Agent({ model: { id: "m" }, transport: scripted([{ text: "one" }]), extensions: registry });
	const oldCtx: ExtensionContext = first.extensionContext();
	oldCtx.shutdown?.();
	assert.equal(host.shutdowns, 1, "the bound agent's ctx reaches the host");

	const build = () => new Agent({ model: { id: "m" }, transport: scripted([]), extensions: registry });
	assert.throws(build, { code: "busy" });
	const second = await registry.handover(build);
	assert.throws(() => oldCtx.shutdown?.(), isStale);
	assert.throws(() => oldCtx.abort?.(), isStale);
	assert.throws(() => first.extensionContext().shutdown?.(), isStale, "every ctx of the old agent is stale");
	assert.equal(host.shutdowns, 1);
	assert.equal(host.aborts, 0);

	// The new agent's ctx and the registry's actions reach the host and the new agent.
	second.extensionContext().shutdown?.();
	assert.equal(host.shutdowns, 2);
	await second.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	registry.hostAction("sendMessage")?.({ customType: "note", content: "to the second" });
	await second.flush();
	assert.ok(second.messages.some((message) => message.role === "custom"));
	assert.ok(!first.messages.some((message) => message.role === "custom"), "the old agent's log is not written");

	await assert.rejects(collect(first.prompt("stale")), isStale);
	assert.throws(
		() => oldCtx.appendUsage?.({ kind: "test", usage: emptyUsage(), model: "m", provider: "script" }),
		isStale,
	);
	assert.equal(host.submitted.length, 0);
});

test("P107: navigation prevents rebinding and releases its held messages", async () => {
	const registry = await ExtensionRegistry.load([]);
	let resumed = 0;
	registry.attachHostActions({ resumeTurn: () => resumed++ });
	const errors: string[] = [];
	registry.setErrorSink(({ event, error }) => errors.push(`${event}: ${error.message}`));
	const first = new Agent({ model: { id: "m" }, transport: scripted([]), extensions: registry });
	await first.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
	const move = first.moveLeaf(() => {
		// While the first agent navigates, an extension sends a message that asks for a turn, then a
		// host builds the next agent on the same registry before the navigation ends.
		registry.hostAction("sendMessage")?.({ customType: "held", content: "after the move" }, { triggerTurn: true });
		assert.throws(() => new Agent({ model: { id: "m" }, transport: scripted([]), extensions: registry }), {
			code: "busy",
		});
		return undefined;
	});
	await move;
	await first.flush();
	assert.ok(
		first.messages.some((message) => message.role === "custom"),
		"the held message lands where it was sent",
	);
	assert.equal(resumed, 1);
	assert.deepEqual(errors, []);
});

test("P97: two agents on their own registries interleave without sharing actions, queues or logs", async () => {
	const registries = [await ExtensionRegistry.load([]), await ExtensionRegistry.load([])];
	const submitted: string[][] = [[], []];
	registries.forEach((registry, index) => {
		registry.attachHostActions({ submitPrompt: (content) => submitted[index].push(String(content)) });
	});
	const agents = registries.map(
		(registry, index) =>
			new Agent({ model: { id: `m${index}` }, transport: scripted([{ text: `a${index}` }]), extensions: registry }),
	);
	registries[1].hostAction("sendUserMessage")?.("to the second");
	registries[0].hostAction("sendUserMessage")?.("to the first");
	assert.deepEqual(submitted, [["to the first"], ["to the second"]]);
	await Promise.all(agents.map((agent, index) => collect(agent.prompt(`q${index}`))));
	assert.deepEqual(
		agents.map((agent) => agent.messages.filter((message) => message.role !== "system").length),
		[2, 2],
	);
	assert.equal(agents[0].extensionContext().model, "m0");
	assert.equal(agents[1].extensionContext().model, "m1");
});

test("P97: the standard loop composed with noToolExecution declares no tools and answers calls with errors", async () => {
	let ran = 0;
	const echo: Tool = {
		name: "echo",
		description: "echo",
		parameters: { type: "object", properties: {} },
		execute: async () => {
			ran++;
			return textResult("ran");
		},
	};
	const seen: TransportRequest[] = [];
	const call: ToolCall = { type: "toolCall", id: "c1", name: "echo", arguments: {} };
	const parts = { loop: createTurnLoop, session: createSessionLog, tools: noToolExecution };
	// P108: tools passed in the options would never be declared, so the agent refuses them; an
	// extension's tool stays registered and undeclared.
	assert.throws(
		() => new AgentCore({ model: { id: "m" }, transport: scripted([]), tools: [echo] }, parts),
		(error: unknown) => error instanceof TauError && error.code === "unsupported",
	);
	const registry = await ExtensionRegistry.load([(api) => api.registerTool(echo)]);
	const agent = new AgentCore(
		{
			model: { id: "m" },
			transport: scripted([{ text: "calling", toolCalls: [call] }, { text: "done" }], seen),
			extensions: registry,
		},
		parts,
	);
	assert.deepEqual(agent.getDeclaredTools(), []);
	const events = await collect(agent.prompt("go"));
	assert.equal(ran, 0, "the tool never runs");
	const result = agent.messages.find((message) => message.role === "toolResult") as ToolResultMessage;
	assert.equal(result.toolCallId, "c1");
	assert.equal(result.isError, true);
	assert.match(JSON.stringify(result.content), new RegExp(NO_TOOLS_TEXT));
	assert.deepEqual(
		events.filter((event) => event.type === "tool_start" || event.type === "tool_result").map((event) => event.type),
		["tool_start", "tool_result"],
	);
	assert.equal(seen.length, 2, "the loop goes on after the refused call");
	for (const request of seen) {
		for (const message of request.messages) {
			if (message.role === "system") assert.equal(message.toolsAdded, undefined, "no tool is declared");
		}
	}
	assert.equal(events.at(-1)?.type, "agent_settled");
});

test("P97: the same composition with batchToolExecution runs the tool", async () => {
	let ran = 0;
	const echo: Tool = {
		name: "echo",
		description: "echo",
		parameters: { type: "object", properties: {} },
		execute: async () => {
			ran++;
			return textResult("ran");
		},
	};
	const call: ToolCall = { type: "toolCall", id: "c1", name: "echo", arguments: {} };
	const agent = new AgentCore(
		{
			model: { id: "m" },
			transport: scripted([{ text: "calling", toolCalls: [call] }, { text: "done" }]),
			tools: [echo],
		},
		{ loop: createTurnLoop, session: createSessionLog, tools: batchToolExecution },
	);
	await collect(agent.prompt("go"));
	assert.equal(ran, 1);
	assert.deepEqual(
		agent.getDeclaredTools().map((tool) => tool.name),
		["echo"],
	);
});

test("P110: a custom execution explicitly opts in to nested tools and records their results", async () => {
	const options = {
		model: { id: "m" },
		transport: scripted([
			{ text: "call", toolCalls: [{ type: "toolCall", id: "c", name: "outer", arguments: {} }] },
			{ text: "done" },
		]),
	};
	assert.throws(
		() =>
			new AgentCore(options, {
				loop: createTurnLoop,
				session: createSessionLog,
				// @ts-expect-error A JS host can omit the nested call factory. Reject it at construction too.
				tools: (host) => ({ ...noToolExecution(host), runsTools: true }),
			}),
		/createNestedCalls/,
	);
	const outer: Tool = {
		name: "outer",
		description: "outer",
		parameters: { type: "object", properties: {} },
		async execute(_args, _signal, _update, ctx) {
			assert.ok(ctx?.executeTool);
			const nested = await ctx.executeTool("inner", {});
			return nested.result;
		},
	};
	const agent = new AgentCore(
		{ ...options, tools: [outer] },
		{
			loop: createTurnLoop,
			session: createSessionLog,
			tools: (host) => ({
				...batchToolExecution(host),
				createNestedCalls,
				runNested: async (call) => textResult(call.name),
			}),
		},
	);
	await collect(agent.prompt("go"));
	const result = agent.messages.find((message) => message.role === "toolResult");
	assert.deepEqual(result?.content, [{ type: "text", text: "inner" }]);
	assert.equal(result?.nestedCalls?.calls[0]?.name, "inner");
});

async function bundle(contents: string): Promise<Record<string, number>> {
	const output = await build({
		stdin: { contents, resolveDir: join(ROOT, "packages", "kernel", "src") },
		bundle: true,
		write: false,
		metafile: true,
		format: "esm",
		platform: "neutral",
		target: "es2020",
		minify: true,
		legalComments: "none",
	});
	const inputs = Object.values(output.metafile.outputs)[0].inputs;
	return Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.bytesInOutput]));
}

const bytesOf = (inputs: Record<string, number>, file: string): number =>
	Object.entries(inputs)
		.filter(([name]) => name.endsWith(`/${file}`) || name === file)
		.reduce((sum, [, bytes]) => sum + bytes, 0);

test("P97: a composition without tools bundles no tool batch scheduler", async () => {
	const noTools = await bundle(`
import { AgentCore, createSessionLog, noToolExecution } from "./compose.ts";
import { createTurnLoop } from "./standard.ts";
export const make = (options) => new AgentCore(options, { loop: createTurnLoop, session: createSessionLog, tools: noToolExecution });
`);
	const withTools = await bundle(`
import { AgentCore, createSessionLog } from "./compose.ts";
import { batchToolExecution, createTurnLoop } from "./standard.ts";
export const make = (options) => new AgentCore(options, { loop: createTurnLoop, session: createSessionLog, tools: batchToolExecution });
`);
	for (const file of ["tool-batch.ts", "tool-scheduling.ts", "batch-tools.ts"]) {
		assert.equal(bytesOf(noTools, file), 0, `the tool-free composition carries ${file}`);
		assert.ok(bytesOf(withTools, file) > 0, `the tool composition carries ${file}`);
	}
	assert.ok(bytesOf(noTools, "turn-loop.ts") > 0, "the standard loop is the one composed");
	assert.equal(bytesOf(await bundle('export { Agent } from "./index.ts";'), "tool-batch.ts") > 0, true);
});
