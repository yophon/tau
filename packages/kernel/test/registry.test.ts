// P23c: extension registration fails closed — staged per extension and rolled back on
// failure, first registration wins, malformed registrations rejected at load, stale
// api/ctx refused; on() unsubscribes; user_bash fails closed. (P77b: ctx.isProjectTrusted is a host
// member now, packages/kernel/test/host-context.test.ts.)

import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "../src/agent.ts";
import { TauError } from "../src/errors.ts";
import { type ExtensionAPI, ExtensionRegistry } from "../src/extensions.ts";
import type { Tool } from "../src/tools.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform } from "./helpers.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake" };
const ctx = { messages: [] };

function tool(name: string): Tool {
	return {
		name,
		description: name,
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: name }] }),
	};
}

const isStale = (error: unknown) => error instanceof TauError && error.code === "stale_extension";

test("a setup that throws is rolled back entirely and the next extension still loads", async () => {
	let failedApi!: ExtensionAPI;
	const seen: string[] = [];
	const registry = await ExtensionRegistry.load([
		{
			name: "guard.ts",
			factory: (api) => {
				failedApi = api;
				api.registerTool(tool("half"));
				api.on("tool_call", () => {
					seen.push("guard");
					return undefined;
				});
				throw new Error("guard misconfigured");
			},
		},
		(api) => {
			api.registerTool(tool("ok"));
		},
	]);
	assert.deepEqual([...registry.tools.keys()], ["ok"]);
	assert.deepEqual(
		registry.loadErrors.map((failure) => `${failure.extension}: ${failure.error.message}`),
		["guard.ts: guard misconfigured"],
	);
	await registry.runToolCall({ type: "tool_call", toolCallId: "1", toolName: "ok", input: {} }, ctx);
	assert.deepEqual(seen, [], "the failed extension's handler is gone");
	assert.throws(() => failedApi.registerTool(tool("late")), isStale);
});

test("same-name tools keep the first registration (P78: commands are host-ext's, packages/host-ext/test)", async () => {
	const registry = await ExtensionRegistry.load([
		{
			name: "a.ts",
			factory: (api) => {
				api.registerTool(tool("dup"));
			},
		},
		{
			name: "b.ts",
			factory: (api) => {
				api.registerTool({ ...tool("dup"), description: "from b" });
			},
		},
	]);
	assert.equal(registry.tools.get("dup")?.description, "dup");
	assert.deepEqual(registry.warnings, ['Tool "dup" conflicts with a.ts']);
	assert.equal(registry.loadErrors.length, 0);
});

test("on() returns an unsubscribe; a dispatch works on a snapshot of the handlers", async () => {
	const seen: string[] = [];
	let api!: ExtensionAPI;
	let unsubscribeB: () => void = () => {};
	const registry = await ExtensionRegistry.load([
		(extensionApi) => {
			api = extensionApi;
			extensionApi.on("agent_start", () => {
				seen.push("a");
				// Added mid-dispatch: runs from the next dispatch on.
				api.on("agent_start", () => {
					seen.push("late");
				});
				unsubscribeB();
			});
			unsubscribeB = extensionApi.on("agent_start", () => {
				seen.push("b");
			});
		},
	]);
	await registry.notifyAgentStart(ctx);
	assert.deepEqual(seen, ["a", "b"], "b was removed during the dispatch but still ran in it");
	seen.length = 0;
	await registry.notifyAgentStart(ctx);
	assert.deepEqual(seen, ["a", "late"]);
});

test("an invalidated registry refuses its old api and the agent's ctx actions", async () => {
	let api!: ExtensionAPI;
	const registry = await ExtensionRegistry.load([
		(extensionApi) => {
			api = extensionApi;
		},
	]);
	const agent = new Agent(withCompat({ config, platform: fakePlatform([]), extensions: registry }));
	const oldCtx = agent.extensionContext();
	registry.invalidate();
	assert.throws(() => api.sendMessage({ customType: "x", content: "y" }), isStale);
	assert.throws(() => oldCtx.appendContextEdit?.("x", null), isStale);
	assert.throws(() => oldCtx.abort?.(), isStale);
});

test("getSessionName mirrors pi (P78: getCommands is host-ext's)", async () => {
	let api!: ExtensionAPI;
	const registry = await ExtensionRegistry.load([
		{
			name: "cmds.ts",
			factory: (extensionApi) => {
				api = extensionApi;
			},
		},
	]);
	const agent = new Agent(withCompat({ config, platform: fakePlatform([]), extensions: registry }));
	api.setSessionName("named");
	await agent.flush();
	assert.equal(api.getSessionName(), "named");
});
