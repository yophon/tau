// P11 Block 3/4:停滞超时、ctx.abort、sendMessage/sendUserMessage、session_before_switch。
// P76:重试离开内核,重试用例搬到 packages/ext-retry/test/retry.test.ts(断言不动),分类用例搬到
// packages/providers/test/classification.test.ts。
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "../src/agent.ts";
import { ExtensionRegistry } from "../src/extensions.ts";
import { type AssistantMessage, userContentText } from "../src/messages.ts";
import type { Platform } from "../src/platform.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "./helpers.ts";

// stallTimeoutMs 0:动作测试里关掉停滞钟。
const CONFIG = { baseUrl: "https://fake.test/v1", apiKey: "test-key", model: "fake-model", stallTimeoutMs: 0 };

test("a stalled stream times out via Platform.sleep and becomes a timeout error message", async () => {
	const platform: Platform = {
		...fakePlatform([
			{
				ok: true,
				status: 200,
				text: async () => "",
				body: {
					getReader: () => ({
						read: () => new Promise(() => {}), // never resolves: a dry-hanging server
						cancel: () => undefined,
					}),
				},
			},
		]),
		// The stall clock fires immediately; no retry extension (P76), so the timeout path is isolated.
		sleep: () => Promise.resolve(),
	};
	const agent = new Agent(withCompat({ config: { ...CONFIG, stallTimeoutMs: 50 }, platform }));
	const events: string[] = [];
	for await (const event of agent.prompt("hi")) events.push(event.type);
	assert.equal(events.at(-2), "agent_end");
	const last = agent.messages.at(-1) as AssistantMessage;
	assert.equal(last.stopReason, "error");
	assert.ok(last.errorMessage?.includes("timed out: no data for 50ms"), last.errorMessage);
});

test("ctx.abort() from an extension aborts the running prompt", async () => {
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("turn_start", (_event, ctx) => {
				ctx.abort?.();
			});
		},
	]);
	const requests: unknown[] = [];
	const agent = new Agent(
		withCompat({
			config: CONFIG,
			platform: fakePlatform([makeSseResponse(textTurn("never"))], requests),
			extensions: registry,
		}),
	);
	const events: string[] = [];
	for await (const event of agent.prompt("hi")) events.push(event.type);
	assert.equal(events.at(-2), "agent_end");
	// P23b: an abort landing in turn_start ends the run before the request goes out.
	assert.equal(requests.length, 0);
	assert.equal(agent.messages.at(-1)?.role, "user");
});

test("sendMessage deliverAs steer/followUp/nextTurn queue as in pi", async () => {
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("tool_execution_start", () => {
				api.sendMessage({ customType: "note", content: "steered note" });
				api.sendMessage({ customType: "note", content: "followup note" }, { deliverAs: "followUp" });
				api.sendMessage({ customType: "note", content: "held note" }, { deliverAs: "nextTurn" });
			});
		},
	]);
	const echoTool = {
		name: "echo",
		description: "echo",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text" as const, text: "done" }] }),
	};
	const requests: { messages?: { role: string; content: string | null }[] }[] = [];
	const agent = new Agent(
		withCompat({
			config: CONFIG,
			platform: fakePlatform(
				[makeSseResponse(toolCallTurn("echo", {})), makeSseResponse(textTurn("mid")), makeSseResponse(textTurn("end"))],
				requests,
			),
			tools: [echoTool],
			extensions: registry,
		}),
	);
	for await (const _event of agent.prompt("hi")) {
		// drain
	}
	// steered note enters right after the tool turn; followup note triggers the third turn.
	const wireContents = requests.map((r) => (r.messages ?? []).map((m) => `${m.role}:${m.content ?? ""}`));
	assert.ok(wireContents[1]?.includes("user:steered note"), JSON.stringify(wireContents[1]));
	assert.ok(wireContents[2]?.includes("user:followup note"), JSON.stringify(wireContents[2]));
	assert.ok(!JSON.stringify(wireContents).includes("held note"), "nextTurn message must not enter this run");
});

test("sendMessage nextTurn enters the following prompt's context", async () => {
	const registry = await ExtensionRegistry.load([]);
	const requests: { messages?: { role: string; content: string | null }[] }[] = [];
	const agent = new Agent(
		withCompat({
			config: CONFIG,
			platform: fakePlatform([makeSseResponse(textTurn("one")), makeSseResponse(textTurn("two"))], requests),
			extensions: registry,
		}),
	);
	for await (const _event of agent.prompt("first")) {
		// drain
	}
	// Idle: deliverAs nextTurn holds the message.
	registry.hostAction("sendMessage")?.({ customType: "note", content: "held for second" }, { deliverAs: "nextTurn" });
	assert.ok(!agent.messages.some((m) => m.role === "custom"), "not committed while idle");
	for await (const _event of agent.prompt("second")) {
		// drain
	}
	const secondWire = (requests[1]?.messages ?? []).map((m) => `${m.role}:${m.content ?? ""}`);
	assert.ok(secondWire.includes("user:held for second"), JSON.stringify(secondWire));
});

test("sendUserMessage steers while running and submits via the host while idle", async () => {
	const submitted: string[] = [];
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("tool_execution_start", () => {
				api.sendUserMessage("mid-run user note");
			});
		},
	]);
	registry.attachHostActions({ submitPrompt: (content) => submitted.push(userContentText(content)) });
	const echoTool = {
		name: "echo",
		description: "echo",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text" as const, text: "done" }] }),
	};
	const requests: { messages?: { role: string; content: string | null }[] }[] = [];
	const agent = new Agent(
		withCompat({
			config: CONFIG,
			platform: fakePlatform([makeSseResponse(toolCallTurn("echo", {})), makeSseResponse(textTurn("done"))], requests),
			tools: [echoTool],
			extensions: registry,
		}),
	);
	for await (const _event of agent.prompt("hi")) {
		// drain
	}
	const secondWire = (requests[1]?.messages ?? []).map((m) => `${m.role}:${m.content ?? ""}`);
	assert.ok(secondWire.includes("user:mid-run user note"), JSON.stringify(secondWire));

	// Idle: routed to the host.
	registry.hostAction("sendUserMessage")?.("fresh prompt");
	assert.deepEqual(submitted, ["fresh prompt"]);
});

test("session_before_switch: first cancel wins, no handlers means proceed", async () => {
	const seen: string[] = [];
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("session_before_switch", (event) => {
				seen.push(`${event.reason}:${event.targetSessionFile ?? ""}`);
				return event.targetSessionFile === "/blocked.jsonl" ? { cancel: true } : undefined;
			});
		},
	]);
	const agent = new Agent(withCompat({ config: CONFIG, platform: fakePlatform([]), extensions: registry }));
	const ctx = agent.extensionContext();
	const allowed = await registry.runSessionBeforeSwitch({ reason: "resume", targetSessionFile: "/ok.jsonl" }, ctx);
	assert.equal(allowed.cancelled, false);
	const blocked = await registry.runSessionBeforeSwitch({ reason: "resume", targetSessionFile: "/blocked.jsonl" }, ctx);
	assert.equal(blocked.cancelled, true);
	assert.deepEqual(seen, ["resume:/ok.jsonl", "resume:/blocked.jsonl"]);
});

test("resume() runs a turn without new user input (triggerTurn backing)", async () => {
	const registry = await ExtensionRegistry.load([]);
	const requests: { messages?: { role: string; content: string | null }[] }[] = [];
	const agent = new Agent(
		withCompat({
			config: CONFIG,
			platform: fakePlatform([makeSseResponse(textTurn("one")), makeSseResponse(textTurn("resumed"))], requests),
			extensions: registry,
		}),
	);
	for await (const _event of agent.prompt("first")) {
		// drain
	}
	// Idle sendMessage lands immediately; resume() answers it without a new user message.
	registry.hostAction("sendMessage")?.({ customType: "note", content: "please react" });
	let text = "";
	for await (const event of agent.resume()) {
		if (event.type === "text_delta") text += event.delta;
	}
	assert.equal(text, "resumed");
	const secondWire = (requests[1]?.messages ?? []).map((m) => `${m.role}:${m.content ?? ""}`);
	assert.equal(secondWire.filter((m) => m === "user:first").length, 1, "no duplicated user input");
	assert.ok(secondWire.includes("user:please react"));
});
