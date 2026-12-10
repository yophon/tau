import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "../src/agent.ts";
import { type AssistantMessage, messageText } from "../src/messages.ts";
import type { PlatformResponse } from "../src/platform.ts";
import type { Tool } from "../src/tools.ts";
import { runSubagent } from "./child.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, textTurn } from "./helpers.ts";

const echoTool: Tool = {
	name: "echo_tool",
	description: "Echo the input back",
	parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	execute: async (args) => ({ content: [{ type: "text", text: `echo: ${String(args.text)}` }] }),
};

test("agent loop executes tool calls and completes with a final message", async () => {
	const toolCallSplitTurn = [
		{
			choices: [
				{
					delta: {
						tool_calls: [{ index: 0, id: "call_1", function: { name: "echo_tool", arguments: '{"te' } }],
					},
				},
			],
		},
		{
			choices: [
				{
					delta: { tool_calls: [{ index: 0, function: { arguments: 'xt":"hi"}' } }] },
					finish_reason: "tool_calls",
				},
			],
		},
	];
	const finalTurn = [
		{ choices: [{ delta: { content: "All " } }] },
		{ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] },
		{ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
	];

	const requests: unknown[] = [];
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", apiKey: "test-key", model: "fake-model" },
			platform: fakePlatform([makeSseResponse(toolCallSplitTurn), makeSseResponse(finalTurn)], requests),
			systemPrompt: "You are a test agent.",
			tools: [echoTool],
		}),
	);

	const events: string[] = [];
	let text = "";
	const streamed: string[] = [];
	for await (const event of agent.prompt("run the echo tool")) {
		events.push(event.type);
		if (event.type === "text_delta") text += event.delta;
		if (event.type === "tool_call_delta") streamed.push(`${event.index} ${event.name} ${event.argumentsText}`);
	}

	assert.equal(text, "All done");
	// The arguments so far, growing with each fragment (P38b).
	assert.deepEqual(streamed, ['0 echo_tool {"te', '0 echo_tool {"text":"hi"}']);
	assert.deepEqual(events, [
		// The call shows while its arguments stream (P38b): one delta per fragment.
		"tool_call_delta",
		"tool_call_delta",
		"assistant_message",
		"tool_start",
		"tool_result",
		"text_delta",
		"text_delta",
		"assistant_message",
		"agent_end",
		"agent_settled",
	]);

	// Conversation state: system (prompt + tools, P22), user, assistant(toolCalls), toolResult, assistant.
	assert.deepEqual(
		agent.messages.map((message) => message.role),
		["system", "user", "assistant", "toolResult", "assistant"],
	);
	const toolResult = agent.messages[3];
	assert.ok(toolResult.role === "toolResult");
	assert.equal(messageText(toolResult), "echo: hi");
	const finalMessage = agent.messages[4] as AssistantMessage;
	assert.equal(finalMessage.usage?.totalTokens, 15);

	// Second request must carry the tool call and its result in wire format.
	const secondRequest = requests[1] as { messages: Record<string, unknown>[]; tools: unknown[] };
	const wireRoles = secondRequest.messages.map((message) => message.role);
	assert.deepEqual(wireRoles, ["system", "user", "assistant", "tool"]);
	assert.equal(secondRequest.tools.length, 1);
});

test("agent surfaces reasoning deltas and handles unknown tools gracefully", async () => {
	const turn1 = [
		{ choices: [{ delta: { reasoning_content: "thinking…" } }] },
		{
			choices: [
				{
					delta: { tool_calls: [{ index: 0, id: "call_x", function: { name: "nope", arguments: "{}" } }] },
					finish_reason: "tool_calls",
				},
			],
		},
	];

	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake-model" },
			platform: fakePlatform([makeSseResponse(turn1), makeSseResponse(textTurn("recovered"))]),
			tools: [echoTool],
		}),
	);

	let reasoning = "";
	let sawToolError = false;
	for await (const event of agent.prompt("go")) {
		if (event.type === "reasoning_delta") reasoning += event.delta;
		if (event.type === "tool_result" && event.result.isError) sawToolError = true;
	}
	assert.equal(reasoning, "thinking…");
	assert.equal(sawToolError, true);
	const finalMessage = agent.messages.at(-1) as AssistantMessage;
	assert.equal(messageText(finalMessage), "recovered");
});

test("http errors carry status and body", async () => {
	const errorResponse: PlatformResponse = {
		ok: false,
		status: 401,
		text: async () => '{"error":{"message":"bad key"}}',
		body: null,
	};
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake-model" },
			platform: fakePlatform([errorResponse]),
		}),
	);
	// P11 语义(照抄 pi):HTTP 错误不再抛出,而是变成 stopReason error 的 assistant 消息。
	const events: string[] = [];
	for await (const event of agent.prompt("hi")) events.push(event.type);
	assert.equal(events.at(-2), "agent_end");
	const last = agent.messages.at(-1) as AssistantMessage;
	assert.equal(last.role, "assistant");
	assert.equal(last.stopReason, "error");
	assert.ok(last.errorMessage?.includes("HTTP 401"), last.errorMessage);
	assert.ok(last.errorMessage?.includes("bad key"), last.errorMessage);
});

test("steering messages are consumed after the turn's tools, follow-ups when the prompt would end", async () => {
	const requests: unknown[] = [];
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake-model" },
			platform: fakePlatform(
				[
					makeSseResponse(toolCallTurnFor("echo_tool")),
					makeSseResponse(textTurn("first answer")),
					makeSseResponse(textTurn("follow-up answer")),
				],
				requests,
			),
			tools: [echoTool],
		}),
	);

	const eventTypes: string[] = [];
	for await (const event of agent.prompt("start")) {
		eventTypes.push(event.type);
		if (event.type === "tool_start") agent.steer("steer me");
		if (event.type === "assistant_message" && messageText(event.message) === "first answer") {
			agent.followUp("one more thing");
		}
	}

	// Steered message appears in the 2nd request, after the tool result.
	const secondRoles = (requests[1] as { messages: { role: string; content: string | null }[] }).messages.map(
		(m) => `${m.role}:${m.content ?? ""}`,
	);
	assert.ok(secondRoles.includes("user:steer me"));
	// Follow-up triggers a 3rd request containing it.
	const thirdRoles = (requests[2] as { messages: { role: string; content: string | null }[] }).messages.map(
		(m) => `${m.role}:${m.content ?? ""}`,
	);
	assert.ok(thirdRoles.includes("user:one more thing"));
	// user_message events surfaced for both queued messages; exactly one agent_end.
	assert.equal(eventTypes.filter((t) => t === "user_message").length, 2);
	assert.equal(eventTypes.filter((t) => t === "agent_end").length, 1);
	assert.equal(messageText(agent.messages.at(-1) as AssistantMessage), "follow-up answer");
});

test("runSubagent facade completes a child run without polluting parent messages", async () => {
	const taskTool: Tool = {
		name: "task",
		description: "Delegate to a child agent",
		parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
		execute: async (args, signal, _onUpdate, ctx) => {
			const result = ctx ? await runSubagent(parent, String(args.prompt), { maxTurnsPerPrompt: 3 }, signal) : undefined;
			return { content: [{ type: "text", text: result?.text ?? "missing subagent" }], isError: result === undefined };
		},
	};
	const requests: unknown[] = [];
	const options = withCompat({
		config: { baseUrl: "https://fake.test/v1", model: "fake-model" },
		platform: fakePlatform(
			[
				makeSseResponse(toolCallTurnForArgs("task", { prompt: "child work" })),
				makeSseResponse(textTurn("child answer")),
				makeSseResponse(textTurn("parent final")),
			],
			requests,
		),
		tools: [taskTool],
	});
	const agent = new Agent(options);
	const parent = () => ({ agent, options });

	for await (const _event of agent.prompt("parent work")) {
		// drain
	}

	assert.deepEqual(
		agent.messages.map((message) => message.role),
		["system", "user", "assistant", "toolResult", "assistant"],
	);
	assert.equal(messageText(agent.messages[3]), "child answer");
	assert.equal(messageText(agent.messages.at(-1) as AssistantMessage), "parent final");
	assert.equal(requests.length, 3);
	const childRequest = requests[1] as { messages: { role: string; content: string | null }[] };
	assert.deepEqual(
		childRequest.messages.map((message) => `${message.role}:${message.content ?? ""}`),
		["user:child work"],
	);
});

function toolCallTurnFor(name: string): unknown[] {
	return [
		{
			choices: [
				{
					delta: { tool_calls: [{ index: 0, id: "call_1", function: { name, arguments: '{"text":"x"}' } }] },
					finish_reason: "tool_calls",
				},
			],
		},
	];
}

function toolCallTurnForArgs(name: string, args: Record<string, unknown>): unknown[] {
	return [
		{
			choices: [
				{
					delta: {
						tool_calls: [{ index: 0, id: "call_1", function: { name, arguments: JSON.stringify(args) } }],
					},
					finish_reason: "tool_calls",
				},
			],
		},
	];
}
