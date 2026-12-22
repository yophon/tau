// P124: extensions that go away while something of theirs is still under way.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type ExtensionAPI,
	ExtensionRegistry,
	type ExtensionTaskHandle,
	type Tool,
	textResult,
} from "../src/index.ts";
import { scriptedTransport } from "../src/testing.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const agentOn = (extensions: ExtensionRegistry, replies: Parameters<typeof scriptedTransport>[0] = []) =>
	new Agent({ model: { id: "m" }, transport: scriptedTransport(replies), extensions });

describe("unload", () => {
	it("resources left at the drain deadline are released with the registry, once", async () => {
		let released = 0;
		let task: ExtensionTaskHandle | undefined;
		const registry = await ExtensionRegistry.load([
			{
				name: "a",
				factory: (api) => {
					api.on("session_start", (_event, ctx) => {
						task = ctx.tasks?.register("job", () => {});
					});
					api.onDispose(() => void released++);
				},
			},
		]);
		registry.setErrorSink(() => {});
		await registry.notifySessionStart("startup", agentOn(registry).extensionContext());
		await registry.unload("a", { drainDeadline: Promise.resolve() });
		assert.equal(released, 0);
		task?.finish();
		assert.equal((await registry.close()).state, "closed");
		assert.equal(released, 1);
	});

	it("close() waits for an unload in progress and reports what it failed to release", async () => {
		const registry = await ExtensionRegistry.load([
			{
				name: "a",
				factory: (api) =>
					void api.onDispose(async () => {
						await sleep(20);
						throw new Error("socket stuck");
					}),
			},
		]);
		registry.setErrorSink(() => {});
		const unloading = registry.unload("a");
		await sleep(5);
		const report = await registry.close();
		await unloading;
		assert.equal(report.dispose, "failed");
		assert.match(report.errors[0]?.message ?? "", /socket stuck/);
	});

	it("a task of a tool that was replaced while it ran is still the extension's", async () => {
		const log: string[] = [];
		const start = (description: string): Tool => ({
			name: "start",
			description,
			parameters: { type: "object", properties: {} },
			execute: async (_args, _signal, _update, ctx) => {
				const task = ctx?.tasks?.register("job", () => {
					log.push("cancelled");
					task?.finish();
				});
				return textResult("ok");
			},
		});
		const registry = await ExtensionRegistry.load([
			{
				name: "a",
				factory: (api) => {
					api.registerTool(start("v1"));
					api.on("tool_execution_start", () => api.replaceTools([start("v2")]));
					api.onDispose(() => void log.push("disposed"));
				},
			},
		]);
		for await (const _event of agentOn(registry, [{ toolCalls: [{ name: "start" }] }, "ok"]).prompt("go"));
		await registry.unload("a");
		assert.deepEqual(log, ["cancelled", "disposed"]);
	});
});

describe("a setup that failed", () => {
	it("an optional child's events never go out; its siblings' and its parent's do", async () => {
		const got: unknown[] = [];
		await ExtensionRegistry.load([
			(api) => void api.events.on("jobs", (data) => void got.push(data)),
			async (api) => {
				api.events.emit("jobs", "parent");
				await api.plugin(
					(child) => {
						child.events.emit("jobs", "failed child");
						throw new Error("boom");
					},
					{ optional: true },
				);
				await api.plugin((child: ExtensionAPI) => child.events.emit("jobs", "child"));
			},
		]);
		assert.deepEqual(got, ["parent", "child"]);
	});
});

describe("handover", () => {
	it("one that fails keeps the host actions attached meanwhile, and none of the agent that was not taken", async () => {
		const registry = await ExtensionRegistry.load([]);
		const agent = agentOn(registry);
		const flush = agent.flush.bind(agent);
		agent.flush = async () => {
			await sleep(10);
			await flush();
		};
		const moving = registry.handover(() => {
			agentOn(registry);
			throw new Error("cannot build");
		});
		const shutdown = () => {};
		registry.attachHostActions({ shutdown });
		const send = registry.hostAction("sendMessage");
		await assert.rejects(moving, /cannot build/);
		assert.equal(registry.hostAction("shutdown"), shutdown);
		assert.equal(registry.hostAction("sendMessage"), send);
	});

	it("an api kept by an extension works again after a handover failed", async () => {
		let api: ExtensionAPI | undefined;
		const registry = await ExtensionRegistry.load([
			(given) => {
				api = given;
			},
		]);
		agentOn(registry);
		const moving = registry.handover(() => {
			throw new Error("cannot build");
		});
		assert.throws(() => api?.getAllTools(), { code: "stale_extension", message: /being handed over/ });
		await assert.rejects(moving);
		assert.deepEqual(api?.getAllTools(), []);
	});
});
