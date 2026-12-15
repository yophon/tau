// P93 (D93), updated for P95: extension registrations belong to the extension that made them. A
// failing setup is never published (kernel, host and api.events alike), a top-level add() while
// another runs is refused as busy instead of queued, and an api handed out by a failed setup or an
// invalidated registry — its event bus and defined channels included — refuses further use.
// Unsubscribing keeps working.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TauError } from "../src/errors.ts";
import {
	type EventChannel,
	type ExtensionAPI,
	ExtensionRegistry,
	type HostExtensionPoints,
} from "../src/extensions.ts";
import type { Tool } from "../src/tools.ts";

declare module "../src/extension-events.ts" {
	interface ExtensionEventMap {
		p93_ping: { event: { type: "p93_ping" }; result: undefined };
	}
}

const ctx = { messages: [] };
const isStale = (error: unknown) => error instanceof TauError && error.code === "stale_extension";
const isBusy = (error: unknown) => error instanceof TauError && error.code === "busy";

function tool(name: string): Tool {
	return {
		name,
		description: name,
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: name }] }),
	};
}

function gate(): { wait: Promise<void>; open: () => void } {
	let open!: () => void;
	const wait = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { wait, open };
}

interface ThingApi {
	registerThing(name: string): void;
}

/** A host staging its registrations with the extension (P95 HostStaging.publish). */
function thingHost(): HostExtensionPoints<ThingApi> & { things: string[] } {
	const things: string[] = [];
	return {
		things,
		api: (_extension, staging) => ({
			registerThing: (name) => {
				staging.publish(() => {
					things.push(name);
					return () => things.splice(things.indexOf(name), 1);
				});
			},
		}),
	};
}

async function toolCallSeen(registry: Pick<ExtensionRegistry, "runToolCall">, seen: string[]): Promise<string[]> {
	seen.length = 0;
	await registry.runToolCall({ type: "tool_call", toolCallId: "1", toolName: "x", input: {} }, ctx);
	return [...seen];
}

it("per-registry state uses a stable key across scoped buses", async () => {
	const keys: object[] = [];
	const register = (api: ExtensionAPI) => {
		keys.push(api.events.registryKey);
	};
	const one = await ExtensionRegistry.load([register, register]);
	const two = await ExtensionRegistry.load([register]);
	assert.equal(keys[0], one.events.registryKey);
	assert.equal(keys[1], keys[0]);
	assert.equal(keys[2], two.events.registryKey);
	assert.notEqual(keys[2], keys[0]);
});

describe("P93/P95: a failing setup is never published", () => {
	it("an add() while another runs is refused as busy at once (P95, G5); the running one is unaffected", async () => {
		const order: string[] = [];
		const seen: string[] = [];
		const slow = gate();
		const registry = await ExtensionRegistry.load([]);
		const first = registry.add([
			{
				name: "slow.ts",
				factory: async (api) => {
					order.push("slow start");
					api.on("tool_call", () => void seen.push("slow"));
					await slow.wait;
					order.push("slow end");
					throw new Error("slow failed");
				},
			},
		]);
		const second = await registry.add([{ name: "fast.ts", factory: () => void order.push("fast") }, () => undefined]);
		assert.deepEqual(
			second.errors.map((failure) => [failure.extension, isBusy(failure.error)]),
			[
				["fast.ts", true],
				["extension", true],
			],
		);
		slow.open();
		const a = await first;
		assert.deepEqual(order, ["slow start", "slow end"]);
		assert.deepEqual(
			a.errors.map((failure) => failure.extension),
			["slow.ts"],
		);
		assert.deepEqual(
			registry.loadErrors.map((failure) => failure.extension),
			["slow.ts"],
			"busy is not a load error",
		);
		assert.deepEqual(await toolCallSeen(registry, seen), []);
		// The host retries after the write finished.
		const retried = await registry.add([{ name: "fast.ts", factory: (api) => api.registerTool(tool("fast")) }]);
		assert.deepEqual(retried.errors, []);
		assert.deepEqual([...registry.tools.keys()], ["fast"]);
	});

	it("a setup awaiting add() on its own registry gets busy instead of waiting for itself", async () => {
		let inner: Awaited<ReturnType<ExtensionRegistry["add"]>> | undefined;
		const registry: ExtensionRegistry = await ExtensionRegistry.load([]);
		const { errors } = await registry.add([
			async () => {
				inner = await registry.add([() => undefined]);
			},
		]);
		assert.deepEqual(errors, []);
		assert.equal(inner?.errors.length, 1);
		assert.ok(isBusy(inner?.errors[0]?.error));
	});

	it("a loaded extension's registrations made during another's failing setup survive it", async () => {
		const seen: string[] = [];
		const host = thingHost();
		let live!: ExtensionAPI<ThingApi>;
		let failedApi!: ExtensionAPI<ThingApi>;
		const registry = await ExtensionRegistry.load<ThingApi>(
			[
				{
					name: "live.ts",
					factory: (api) => {
						live = api;
						api.registerTool(tool("kept"));
					},
				},
			],
			{ host },
		);
		const { errors } = await registry.add([
			{
				name: "broken.ts",
				factory: async (api) => {
					failedApi = api;
					api.registerTool(tool("kept"));
					api.registerTool(tool("broken"));
					api.registerThing("broken");
					// Staged: nothing of it is visible while the setup runs.
					assert.deepEqual([...registry.tools.keys()], ["kept"]);
					assert.deepEqual(host.things, []);
					await Promise.resolve();
					live.registerTool(tool("late"));
					live.registerThing("late");
					live.on("tool_call", () => void seen.push("late"));
					throw new Error("boom");
				},
			},
		]);
		assert.deepEqual(
			errors.map((failure) => failure.error.message),
			["boom"],
		);
		assert.deepEqual([...registry.tools.keys()], ["kept", "late"]);
		assert.equal(registry.tools.get("kept")?.description, "kept");
		assert.deepEqual(host.things, ["late"]);
		assert.deepEqual(await toolCallSeen(registry, seen), ["late"]);
		assert.deepEqual(registry.warnings, [], "a failed setup's conflict warnings are dropped");
		assert.throws(() => failedApi.registerThing("again"), isStale);
	});
});

describe("P93/P95: the event bus follows the extension's lifetime", () => {
	it("a setup's api.events subscriptions and emits wait for publication; a failed one's never happen", async () => {
		const seen: string[] = [];
		let failedBus!: ExtensionAPI["events"];
		let offFailed!: () => void;
		let offKept!: () => void;
		const registry = await ExtensionRegistry.load([
			(api) => {
				offKept = api.events.on("jobs", (data) => seen.push(`kept:${String(data)}`));
				api.events.emit("jobs", 0);
				assert.deepEqual(seen, [], "not sent while the setup runs");
			},
			{
				name: "broken.ts",
				factory: (api) => {
					failedBus = api.events;
					offFailed = api.events.on("jobs", (data) => seen.push(`broken:${String(data)}`));
					api.events.emit("jobs", 1);
					throw new Error("boom");
				},
			},
		]);
		registry.events.emit("jobs", 2);
		assert.deepEqual(seen, ["kept:0", "kept:2"]);
		assert.throws(() => failedBus.on("jobs", () => undefined), isStale);
		assert.throws(() => failedBus.emit("jobs", 3), isStale);
		offFailed();
		offKept();
		registry.events.emit("jobs", 4);
		assert.deepEqual(seen, ["kept:0", "kept:2"], "unsubscribing still works");
	});

	it("an invalidated registry's bus and channels refuse its extensions; the host's view stays usable", async () => {
		const seen: string[] = [];
		let api!: ExtensionAPI;
		let channel: EventChannel<"p93_ping"> | undefined;
		let off!: () => void;
		const registry = await ExtensionRegistry.load([
			(extensionApi) => {
				api = extensionApi;
				channel = extensionApi.defineEvent("p93_ping");
				off = extensionApi.events.on("jobs", (data) => seen.push(String(data)));
			},
		]);
		registry.invalidate();
		assert.throws(() => api.events.on("jobs", () => undefined), isStale);
		assert.throws(() => api.events.emit("jobs", 1), isStale);
		assert.throws(() => channel?.handlers(), isStale);
		await assert.rejects(async () => channel?.notify({ type: "p93_ping" }, ctx), isStale);
		registry.events.emit("jobs", 2);
		off();
		registry.events.emit("jobs", 3);
		assert.deepEqual(seen, ["2"]);
	});

	it("a failed setup's captured channel is stale; the next owner's channel works", async () => {
		const seen: string[] = [];
		let failed: EventChannel<"p93_ping"> | undefined;
		let next: EventChannel<"p93_ping"> | undefined;
		const registry = await ExtensionRegistry.load([
			{
				name: "broken.ts",
				factory: (api) => {
					failed = api.defineEvent("p93_ping");
					throw new Error("boom");
				},
			},
			{
				name: "next.ts",
				factory: (api) => {
					next = api.defineEvent("p93_ping");
					api.on("p93_ping", () => void seen.push("next"));
				},
			},
		]);
		assert.equal(registry.eventOwner("p93_ping"), "next.ts");
		await assert.rejects(async () => failed?.notify({ type: "p93_ping" }, ctx), isStale);
		await assert.rejects(async () => failed?.guarded(() => 1), isStale);
		await next?.notify({ type: "p93_ping" }, ctx);
		assert.deepEqual(seen, ["next"]);
	});
});

describe("P93: invalidation during an async add", () => {
	it("fails the setup in progress and skips every later one; nothing of them is published", async () => {
		const host = thingHost();
		const paused = gate();
		const ran: string[] = [];
		const registry = await ExtensionRegistry.load<ThingApi>([], { host });
		const loading = registry.add([
			{
				name: "slow.ts",
				factory: async (api) => {
					ran.push("slow");
					api.registerTool(tool("slow"));
					api.registerThing("slow");
					api.events.on("jobs", () => void ran.push("slow:jobs"));
					await paused.wait;
				},
			},
			{ name: "after.ts", factory: () => void ran.push("after") },
		]);
		await Promise.resolve();
		registry.invalidate();
		paused.open();
		const first = await loading;
		const later = await registry.add([{ name: "later.ts", factory: () => void ran.push("later") }]);
		assert.deepEqual(ran, ["slow"]);
		assert.deepEqual(
			[...first.errors, ...later.errors].map((failure) => [failure.extension, isStale(failure.error)]),
			[
				["slow.ts", true],
				["after.ts", true],
				["later.ts", true],
			],
		);
		assert.deepEqual([...registry.tools.keys()], []);
		assert.deepEqual(host.things, []);
		registry.events.emit("jobs", 1);
		assert.deepEqual(ran, ["slow"]);
		assert.equal(registry.loadErrors.length, 3);
	});
});
