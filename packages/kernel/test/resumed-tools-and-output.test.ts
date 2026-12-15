// P48a: pi 1.3/1.4 kernel fixes — summaries use the model's output limit, /compact instructions
// reach a split turn, malformed tool-call arguments, `\u` repair, whitespace tool output,
// reasoning before content. P76: the retry and overflow tables' cases are providers' (test/classification.test.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOpenAICompatTransport } from "../../providers/src/index.ts";
import { InMemorySessionRepo } from "../../sessions/src/index.ts";
import {
	Agent,
	type AgentMessage,
	type AssistantMessage,
	type Extension,
	ExtensionRegistry,
	emptyUsage,
	type InMemorySessionStore,
	SessionRecorder,
	type Tool,
	textResult,
} from "../src/index.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, textTurn } from "./helpers.ts";

const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });
const assistant = (text: string): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-completions",
	provider: "p",
	model: "m",
	usage: emptyUsage(),
	stopReason: "stop",
	timestamp: 1,
});
const toolCall = (): AgentMessage => ({
	...assistant(""),
	content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }],
	stopReason: "toolUse",
});
const toolResult = (text: string): AgentMessage => ({
	role: "toolResult",
	toolCallId: "t1",
	toolName: "read",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 1,
});

// --- summaries use the model's output limit ---
// P67: the two algorithm cases (a split turn's requests, branch summaries) moved to
// ext-compaction/test/compaction.test.ts; P74: the agent's compaction case to agent-compaction.test.ts there.

// --- tool-call arguments ---
// P76: the `\u` repair and parseToolCallArguments cases moved with json.ts to providers (test/json.test.ts).

// --- Chat Completions wire ---

test("whitespace-only tool output goes out as the no-output placeholder (pi 1.4)", async () => {
	const requests: { messages: { role: string; content: unknown }[] }[] = [];
	const transport = createOpenAICompatTransport(
		{
			baseUrl: "https://fake.test/v1",
			model: "m",
			stallTimeoutMs: 0,
		},
		fakePlatform([makeSseResponse(textTurn("ok"))], requests),
	);
	for await (const _event of transport({ messages: [user("go"), toolCall(), toolResult("  \n\t")] })) {
		// drain
	}
	const tool = requests[0].messages.find((message) => message.role === "tool");
	assert.equal(tool?.content, "(no tool output)");
});

test("reasoning and content in one delta keep the thinking first (pi 1.3)", async () => {
	const transport = createOpenAICompatTransport(
		{ baseUrl: "https://fake.test/v1", model: "m", stallTimeoutMs: 0 },
		fakePlatform([
			makeSseResponse([
				{ choices: [{ delta: { content: "answer", reasoning_content: "think" } }] },
				{ choices: [{ delta: {}, finish_reason: "stop" }] },
			]),
		]),
	);
	const deltas: string[] = [];
	let final: AssistantMessage | undefined;
	for await (const event of transport({ messages: [user("go")] })) {
		if (event.type === "reasoning_delta" || event.type === "text_delta") deltas.push(event.type);
		if (event.type === "response_end") final = event.message;
	}
	assert.deepEqual(deltas, ["reasoning_delta", "text_delta"]);
	assert.deepEqual(
		final?.content.map((block) => block.type),
		["thinking", "text"],
	);
});

// --- tools on resume (pi 1.4 #10785, #11062) ---

function namedTool(name: string, extra: Partial<Tool> = {}): Tool {
	return {
		name,
		description: `${name} tool`,
		parameters: { type: "object", properties: {} },
		execute: async () => textResult(`${name} ran`),
		...extra,
	};
}

async function openAgent(store: InMemorySessionStore, extensions: Extension[], responses = 0): Promise<Agent> {
	return new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "m" },
			platform: fakePlatform(Array.from({ length: responses }, () => makeSseResponse(textTurn("ok")))),
			session: await SessionRecorder.open(store),
			extensions: await ExtensionRegistry.load(extensions),
		}),
	);
}

async function run(agent: Agent, text: string): Promise<void> {
	for await (const _event of agent.prompt(text)) {
		// drain
	}
}

test("default tools yield to a resumed session's tools, with +name/-name applied to them (#10785)", async () => {
	const store = (await new InMemorySessionRepo(fakePlatform([]), "/test").create()) as InMemorySessionStore;
	const tools: Extension = (api) => {
		api.registerTool(namedTool("a"));
		api.registerTool(namedTool("b"));
		api.registerTool(namedTool("lazy", { defaultActive: false }));
	};
	const first = await openAgent(store, [tools], 2);
	await run(first, "one");
	// Activated during the session: the resume keeps it.
	first.setActiveTools(["a", "b", "lazy"]);
	await run(first, "two");

	const resumed = await openAgent(store, [tools]);
	resumed.setDefaultTools(["a", "b"], ["-b"]);
	await resumed.flush();
	assert.deepEqual(resumed.getActiveTools(), ["a", "lazy"]);

	// Tool names choose outright (the host calls setActiveTools).
	const explicit = await openAgent(store, [tools]);
	explicit.setActiveTools(["b"]);
	await explicit.flush();
	assert.deepEqual(explicit.getActiveTools(), ["b"]);

	// After the restore ran, setDefaultTools still lets the session's tools win.
	const late = await openAgent(store, [tools]);
	await late.flush();
	late.setDefaultTools(["b"], []);
	assert.deepEqual(late.getActiveTools(), ["a", "b", "lazy"]);
});

test("extension tools the session never added or removed are active on resume (#11062)", async () => {
	const store = (await new InMemorySessionRepo(fakePlatform([]), "/test").create()) as InMemorySessionStore;
	const first = await openAgent(
		store,
		[
			(api) => {
				api.registerTool(namedTool("a"));
				api.registerTool(namedTool("dropped"));
			},
		],
		2,
	);
	await run(first, "one");
	first.setActiveTools(["a"]);
	await run(first, "two");

	const resumed = await openAgent(store, [
		(api) => {
			api.registerTool(namedTool("a"));
			api.registerTool(namedTool("dropped"));
			api.registerTool(namedTool("installed-later"));
			api.registerTool(namedTool("opt-in", { defaultActive: false }));
		},
	]);
	await resumed.flush();
	assert.deepEqual(resumed.getActiveTools(), ["a", "installed-later"]);
});
