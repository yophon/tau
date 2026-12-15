// TauError("stale_extension") says which case it is (P117): the registry was disposed, the extension
// was unloaded, its setup failed, or — the registry and the extension both still loaded — the api or
// ctx is bound to an agent the host replaced (registry.handover), where the fix is to use the ctx a
// handler receives (ctx.writer). One sentence used to name all of them at once.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, type ExtensionAPI, type ExtensionContext, ExtensionRegistry, TauError } from "../src/index.ts";
import { scriptedTransport } from "../src/testing.ts";

const DISPOSED = /its registry was disposed/;
const UNLOADED = /the extension was unloaded \(registry\.unload\)/;
const FAILED = /the extension's setup failed, so it was never loaded/;
const HANDOVER = /registry\.handover/;
const ALL = [DISPOSED, UNLOADED, FAILED, HANDOVER];

/** The stale_extension error `run` throws, checked to describe `only` and none of the other cases. */
function staleMessage(run: () => unknown, only: RegExp): string {
	let thrown: unknown;
	try {
		run();
	} catch (error) {
		thrown = error;
	}
	assert.ok(thrown instanceof TauError, "expected a TauError");
	assert.equal(thrown.code, "stale_extension");
	assert.match(thrown.message, /^This extension api\/ctx is stale: /);
	for (const pattern of ALL) {
		assert.equal(pattern.test(thrown.message), pattern === only, `${pattern} in: ${thrown.message}`);
	}
	return thrown.message;
}

const agentOn = (registry: ExtensionRegistry) =>
	new Agent({ model: { id: "m" }, transport: scriptedTransport([]), extensions: registry });

describe("stale_extension messages", () => {
	it("a failed setup: the api says the setup failed, for a child of the failed extension too", async () => {
		let api!: ExtensionAPI;
		let childApi!: ExtensionAPI;
		const registry = await ExtensionRegistry.load([
			{
				name: "broken",
				factory: async (own) => {
					api = own;
					await own.plugin((child) => {
						childApi = child;
					});
					throw new Error("no config");
				},
			},
		]);
		assert.equal(registry.loadErrors.length, 1);
		const message = staleMessage(() => api.on("agent_start", () => undefined), FAILED);
		assert.match(message, /registry\.loadErrors/);
		staleMessage(() => childApi.on("agent_start", () => undefined), FAILED);
		staleMessage(() => api.onDispose(() => undefined), FAILED);
		registry.assertActive();
	});

	it("an unloaded extension: the api says it was unloaded", async () => {
		let api!: ExtensionAPI;
		const registry = await ExtensionRegistry.load([
			{
				name: "gone",
				factory: (own) => {
					api = own;
				},
			},
		]);
		await registry.unload("gone");
		staleMessage(() => api.on("agent_start", () => undefined), UNLOADED);
		staleMessage(() => api.events.emit("x", 1), UNLOADED);
		registry.assertActive();
	});

	it("a disposed registry: the api, the registry and the agent's ctx say the registry was disposed", async () => {
		let api!: ExtensionAPI;
		const registry = await ExtensionRegistry.load([
			(own) => {
				api = own;
			},
		]);
		const ctx = agentOn(registry).extensionContext();
		await registry.dispose();
		const message = staleMessage(() => api.on("agent_start", () => undefined), DISPOSED);
		assert.match(message, /reload/);
		staleMessage(() => registry.assertActive(), DISPOSED);
		staleMessage(() => api.sendMessage({ customType: "late", content: "x" }), DISPOSED);
		staleMessage(() => ctx.writer?.appendEntry("late", {}), DISPOSED);
		await assert.rejects(registry.unload("x"), (error: unknown) => {
			staleMessage(() => {
				throw error;
			}, DISPOSED);
			return true;
		});
	});

	it("a handover: the old api actions and ctx point at ctx.writer; the registry and the extension still work", async () => {
		let api!: ExtensionAPI;
		let latest: ExtensionContext | undefined;
		const registry = await ExtensionRegistry.load([
			(own) => {
				api = own;
				own.on("session_start", (_event, ctx) => {
					latest = ctx;
					ctx.writer?.sendMessage({ customType: "note", content: "through ctx.writer" });
				});
			},
		]);
		const first = agentOn(registry);
		const oldCtx = first.extensionContext();
		api.appendEntry("before", {});
		const second = await registry.handover(() => agentOn(registry));

		const message = staleMessage(() => api.sendMessage({ customType: "late", content: "x" }), HANDOVER);
		assert.match(message, /ctx\.writer/);
		assert.match(message, /still loaded/);
		staleMessage(() => oldCtx.writer?.sendMessage({ customType: "late", content: "x" }), HANDOVER);
		staleMessage(() => oldCtx.abort?.(), HANDOVER);

		// Nothing was replaced or unloaded: the registry is live, the extension's registrations still
		// work, and a handler writes to the current agent through its ctx.
		registry.assertActive();
		api.on("agent_start", () => undefined);
		await registry.notifySessionStart("resume", second.extensionContext());
		await second.flush();
		assert.equal(latest?.writer !== undefined, true);
		assert.deepEqual(
			second.messages.map((entry) => (entry.role === "custom" ? entry.content : entry.role)),
			["through ctx.writer"],
		);
		assert.deepEqual(registry.unhandledErrors, []);
	});
});
