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

describe("an extension unloaded while something of it was on its way", () => {
	it("its handler is skipped; one of an extension that stays, and one after the registry closed, run", async () => {
		const log: string[] = [];
		let step = async () => {};
		const registry = await ExtensionRegistry.load([
			{ name: "first", factory: (api) => void api.on("agent_start", () => step()) },
			{
				name: "leaving",
				factory: async (api) => {
					api.on("agent_start", () => void log.push("leaving"));
					await api.plugin((child: ExtensionAPI) => void child.on("agent_start", () => void log.push("child")));
				},
			},
			{ name: "staying", factory: (api) => void api.on("agent_start", () => void log.push("staying")) },
		]);
		const ctx = agentOn(registry).extensionContext();
		step = () => registry.unload("leaving");
		await registry.notifyAgentStart(ctx);
		assert.deepEqual(log, ["staying"]);
		step = async () => void (await registry.close());
		await registry.notifyAgentStart(ctx);
		assert.deepEqual(log, ["staying", "staying"]);
	});

	it("a cancel callback whose promise rejects is reported, once", async () => {
		const seen: string[] = [];
		let task: ExtensionTaskHandle | undefined;
		const registry = await ExtensionRegistry.load([
			{
				name: "a",
				factory: (api) =>
					void api.on("session_start", (_event, ctx) => {
						task = ctx.tasks.register("job", () => {
							setTimeout(() => task?.finish(), 5);
							return Promise.reject(new Error("no answer")) as never;
						});
					}),
			},
		]);
		registry.setErrorSink((failure) => void seen.push(`${failure.event}: ${failure.error.message}`));
		await registry.notifySessionStart("startup", agentOn(registry).extensionContext());
		await registry.unload("a");
		assert.deepEqual(seen, ['extension_unload: Cancelling task "job" failed; it may still be running: no answer']);
		assert.equal((await registry.close()).state, "closed");
	});

	/** Runs `start`, unloading "a" when its call was approved and had not started. */
	async function unloadBeforeItRuns(others: (tool: Tool) => Parameters<typeof ExtensionRegistry.load>[0]) {
		const outcome: string[] = [];
		const start: Tool = {
			name: "start",
			description: "",
			parameters: { type: "object", properties: {} },
			execute: async (_args, _signal, _update, ctx) => {
				try {
					const task = ctx?.tasks?.register("job", () => {
						outcome.push("cancelled");
						task?.finish();
					});
					outcome.push("registered");
				} catch (error) {
					outcome.push((error as { code?: string }).code ?? String(error));
				}
				return textResult("ok");
			},
		};
		let unloaded = false;
		const registry: ExtensionRegistry = await ExtensionRegistry.load([
			{ name: "a", factory: (api) => api.registerTool(start) },
			{
				name: "host",
				factory: (api) =>
					void api.on("before_tool_execution", async () => {
						if (!unloaded) await registry.unload("a");
						unloaded = true;
						return undefined;
					}),
			},
			...others(start),
		]);
		for await (const _event of agentOn(registry, [{ toolCalls: [{ name: "start" }] }, "ok"]).prompt("go"));
		return { outcome, registry };
	}

	it("its tool cannot register a task nobody would cancel", async () => {
		const { outcome, registry } = await unloadBeforeItRuns(() => []);
		assert.deepEqual(outcome, ["stale_extension"]);
		assert.equal((await registry.close()).state, "closed");
	});

	it("the same tool object that another extension provides too belongs to that one", async () => {
		const { outcome, registry } = await unloadBeforeItRuns((tool) => [
			{ name: "b", factory: (api) => api.registerTool(tool) },
		]);
		assert.deepEqual(outcome, ["registered"]);
		await registry.unload("b");
		assert.deepEqual(outcome, ["registered", "cancelled"]);
	});
});
