// P95 (microkernel.md §4, G1–G5): each extension has a record from its setup until it is unloaded.
// Its registrations are published in one step once the setup and its api.plugin children finished;
// unloading one leaves the others as if it had never loaded; resources (api.onDispose) are released
// children first, latest first, at most once; late resources are released at once; host actions
// wait for publication; the registry's top-level writes are refused while busy.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TauError } from "../src/errors.ts";
import {
	type Extension,
	type ExtensionAPI,
	ExtensionRegistry,
	type HostExtensionPoints,
	type InlineExtension,
} from "../src/extensions.ts";
import type { Tool } from "../src/tools.ts";

declare module "../src/extension-events.ts" {
	interface ExtensionEventMap {
		p95_ping: { event: { type: "p95_ping" }; result: undefined };
	}
}

const ctx = { messages: [] };
const isStale = (error: unknown) => error instanceof TauError && error.code === "stale_extension";
const isBusy = (error: unknown) => error instanceof TauError && error.code === "busy";
const isInvalid = (error: unknown) => error instanceof TauError && error.code === "invalid_extension";

function tool(name: string, description = name): Tool {
	return {
		name,
		description,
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

function thingHost(): HostExtensionPoints<ThingApi> & { things: string[] } {
	const things: string[] = [];
	return {
		things,
		api: (extension, staging) => ({
			registerThing: (name) => {
				staging.publish(() => {
					const entry = `${extension}:${name}`;
					things.push(entry);
					return () => things.splice(things.indexOf(entry), 1);
				});
			},
		}),
	};
}

/** What a registry shows the agent and other extensions, for comparing two registries. */
async function view(registry: ExtensionRegistry<ThingApi>, host: { things: string[] }, log: string[]) {
	log.length = 0;
	await registry.runToolCall({ type: "tool_call", toolCallId: "1", toolName: "x", input: {} }, ctx);
	registry.events.emit("jobs", "j");
	return {
		tools: [...registry.tools.values()].map((entry) => `${entry.name}=${entry.description}`),
		handlers: [...log],
		things: [...host.things].sort(),
		owner: registry.eventOwner("p95_ping"),
	};
}

function abc(log: string[], released: string[]): InlineExtension<ThingApi>[] {
	const make = (id: string, extra?: (api: ExtensionAPI<ThingApi>) => void): InlineExtension<ThingApi> => ({
		name: `${id}.ts`,
		factory: (api) => {
			api.registerTool(tool(id));
			api.registerTool(tool("shared", `from ${id}`));
			api.on("tool_call", () => void log.push(`${id}:tool_call`));
			api.events.on("jobs", () => void log.push(`${id}:jobs`));
			api.registerThing(id);
			api.onDispose(() => void released.push(id));
			extra?.(api);
		},
	});
	return [
		make("a"),
		make("b", (api) => {
			api.defineEvent("p95_ping");
		}),
		make("c"),
	];
}

describe("P95: unloading one extension", () => {
	it("A/B/C with B unloaded shows the same as loading only A/C", async () => {
		const log: string[] = [];
		const released: string[] = [];
		const host = thingHost();
		const [a, b, c] = abc(log, released);
		const registry = await ExtensionRegistry.load<ThingApi>([a, b, c], { host });
		assert.deepEqual(registry.warnings, ['Tool "shared" conflicts with a.ts', 'Tool "shared" conflicts with a.ts']);
		await registry.unload("b.ts");
		assert.deepEqual(released, ["b"]);

		const acLog: string[] = [];
		const acHost = thingHost();
		const [onlyA, , onlyC] = abc(acLog, []);
		const ac = await ExtensionRegistry.load<ThingApi>([onlyA, onlyC], { host: acHost });
		assert.deepEqual(await view(registry, host, log), await view(ac, acHost, acLog));

		// Unloading the winner of a conflict: the next claim takes over, as if it had never loaded.
		await registry.unload("a.ts");
		const cLog: string[] = [];
		const cHost = thingHost();
		const only = await ExtensionRegistry.load<ThingApi>([abc(cLog, [])[2]], { host: cHost });
		assert.deepEqual(await view(registry, host, log), await view(only, cHost, cLog));
		assert.deepEqual((await view(registry, host, log)).tools, ["c=c", "shared=from c"]);
		assert.deepEqual(released, ["b", "a"]);
	});

	it("unloading B keeps A and C working and in order", async () => {
		const log: string[] = [];
		const released: string[] = [];
		const host = thingHost();
		const registry = await ExtensionRegistry.load<ThingApi>(abc(log, released), { host });
		await registry.unload("b.ts");
		const after = await view(registry, host, log);
		assert.deepEqual(after.tools, ["a=a", "shared=from a", "c=c"]);
		assert.deepEqual(after.handlers, ["a:tool_call", "c:tool_call", "a:jobs", "c:jobs"]);
		assert.deepEqual(after.things, ["a.ts:a", "c.ts:c"]);
		assert.equal(after.owner, undefined);
		assert.deepEqual(released, ["b"]);
	});

	it("an unloaded extension's api, bus and channel are stale; its unsubscribe still works", async () => {
		let api!: ExtensionAPI;
		let off!: () => void;
		const registry = await ExtensionRegistry.load([
			{
				name: "b.ts",
				factory: (extensionApi) => {
					api = extensionApi;
					off = extensionApi.on("agent_start", () => undefined);
				},
			},
		]);
		await registry.unload("b.ts");
		assert.throws(() => api.registerTool(tool("again")), isStale);
		assert.throws(() => api.events.emit("jobs", 1), isStale);
		assert.throws(() => api.on("agent_start", () => undefined), isStale);
		off();
		await assert.rejects(registry.unload("b.ts"), (error: unknown) => error instanceof TauError);
	});

	it("unload is a top-level write: busy while an add() runs, refused on an invalidated registry", async () => {
		const paused = gate();
		const registry = await ExtensionRegistry.load([{ name: "a.ts", factory: () => undefined }]);
		const adding = registry.add([{ name: "slow.ts", factory: () => paused.wait }]);
		await assert.rejects(registry.unload("a.ts"), isBusy);
		paused.open();
		await adding;
		await registry.unload("a.ts");
		registry.invalidate();
		await assert.rejects(registry.unload("slow.ts"), isStale);
	});
});

it("a host still using onRollback (visible at once) is undone on failure and on unload", async () => {
	const things: string[] = [];
	const host: HostExtensionPoints<ThingApi> = {
		api: (_extension, staging) => ({
			registerThing: (name) => {
				things.push(name);
				staging.onRollback(() => things.splice(things.indexOf(name), 1));
			},
		}),
	};
	const registry = await ExtensionRegistry.load<ThingApi>(
		[
			{ name: "kept.ts", factory: (api) => api.registerThing("kept") },
			{
				name: "broken.ts",
				factory: (api) => {
					api.registerThing("broken");
					throw new Error("boom");
				},
			},
		],
		{ host },
	);
	assert.deepEqual(things, ["kept"]);
	await registry.unload("kept.ts");
	assert.deepEqual(things, []);
});

describe("P95: a setup is published at once, when it and its children finished", () => {
	it("nothing of an async setup is visible until it is done", async () => {
		const paused = gate();
		const seen: string[] = [];
		const host = thingHost();
		const registry = await ExtensionRegistry.load<ThingApi>([], { host });
		const loading = registry.add([
			{
				name: "slow.ts",
				factory: async (api) => {
					api.registerTool(tool("slow"));
					api.registerThing("slow");
					api.on("agent_start", () => void seen.push("slow"));
					api.defineEvent("p95_ping");
					await paused.wait;
				},
			},
		]);
		await Promise.resolve();
		assert.deepEqual([...registry.tools.keys()], []);
		assert.deepEqual(host.things, []);
		assert.equal(registry.eventOwner("p95_ping"), undefined);
		await registry.notifyAgentStart(ctx);
		assert.deepEqual(seen, []);
		paused.open();
		await loading;
		assert.deepEqual([...registry.tools.keys()], ["slow"]);
		assert.deepEqual(host.things, ["slow.ts:slow"]);
		assert.equal(registry.eventOwner("p95_ping"), "slow.ts");
		await registry.notifyAgentStart(ctx);
		assert.deepEqual(seen, ["slow"]);
	});

	it("host actions are refused during setup and work once published", async () => {
		let api!: ExtensionAPI;
		let during: unknown;
		const registry = await ExtensionRegistry.load([
			(extensionApi) => {
				api = extensionApi;
				try {
					extensionApi.getActiveTools();
				} catch (error) {
					during = error;
				}
			},
		]);
		assert.ok(isInvalid(during));
		registry.attachHostActions({ getActiveTools: () => ["x"] });
		assert.deepEqual(api.getActiveTools(), ["x"]);
	});

	it("defineEvent and plugin belong to the setup; a defined channel works once published", async () => {
		let api!: ExtensionAPI;
		let duringSetup: unknown;
		const registry = await ExtensionRegistry.load([
			(extensionApi) => {
				api = extensionApi;
				const channel = extensionApi.defineEvent("p95_ping");
				try {
					channel?.handlers();
				} catch (error) {
					duringSetup = error;
				}
			},
		]);
		assert.ok(isInvalid(duringSetup));
		assert.throws(() => api.defineEvent("p95_ping"), isInvalid);
		assert.throws(() => void api.plugin(() => undefined), isInvalid);
		assert.equal(registry.eventOwner("p95_ping"), "extension #1");
	});

	it("tools stay dynamic after publication: register, replace, and gone with the extension", async () => {
		let api!: ExtensionAPI;
		const registry = await ExtensionRegistry.load([
			{
				name: "mcp.ts",
				factory: (extensionApi) => {
					api = extensionApi;
					extensionApi.registerTool(tool("wait"));
				},
			},
		]);
		api.registerTool(tool("server_a"));
		api.registerTool(tool("server_b"));
		assert.deepEqual([...registry.tools.keys()], ["wait", "server_a", "server_b"]);
		assert.throws(() => api.replaceTools([tool("ok"), { ...tool("bad"), parameters: undefined as never }]));
		assert.deepEqual([...registry.tools.keys()], ["wait", "server_a", "server_b"], "a bad schema changes nothing");
		api.replaceTools([tool("wait", "still"), tool("server_c")]);
		assert.deepEqual(
			[...registry.tools.values()].map((entry) => `${entry.name}=${entry.description}`),
			["wait=still", "server_c=server_c"],
		);
		await registry.unload("mcp.ts");
		assert.deepEqual([...registry.tools.keys()], []);
	});
});

describe("P95: api.plugin children", () => {
	it("children publish with the parent in call order and are released before it, latest first", async () => {
		const order: string[] = [];
		const released: string[] = [];
		const child =
			(id: string): Extension =>
			(api) => {
				api.on("agent_start", () => void order.push(id));
				api.registerTool(tool(id));
				api.onDispose(() => void released.push(id));
			};
		const registry = await ExtensionRegistry.load([
			{
				name: "parent.ts",
				factory: async (api) => {
					api.on("agent_start", () => void order.push("parent:first"));
					await api.plugin({ name: "one", factory: child("one") });
					// Not awaited: the parent's load still waits for it.
					void api.plugin(child("two"));
					api.on("agent_start", () => void order.push("parent:last"));
					api.onDispose(() => void released.push("parent"));
				},
			},
		]);
		assert.deepEqual([...registry.tools.keys()], ["one", "two"]);
		await registry.notifyAgentStart(ctx);
		assert.deepEqual(order, ["parent:first", "one", "two", "parent:last"]);
		await registry.unload("parent.ts");
		assert.deepEqual(released, ["two", "one", "parent"]);
		assert.deepEqual([...registry.tools.keys()], []);
	});

	it("G1: a required child's failure fails the parent even when the parent caught it", async () => {
		const released: string[] = [];
		const registry = await ExtensionRegistry.load([
			{
				name: "parent.ts",
				factory: async (api) => {
					api.registerTool(tool("parent"));
					api.onDispose(() => void released.push("parent"));
					await api
						.plugin({
							name: "policy",
							factory: (child) => {
								child.onDispose(() => void released.push("policy"));
								throw new Error("no policy");
							},
						})
						.catch(() => undefined);
				},
			},
		]);
		assert.deepEqual(
			registry.loadErrors.map((failure) => [failure.extension, failure.error.message]),
			[["parent.ts", 'Required child extension "parent.ts/policy" failed: no policy']],
		);
		assert.deepEqual([...registry.tools.keys()], []);
		assert.deepEqual(released, ["policy", "parent"]);
	});

	it("an optional child's failure is reported; the parent loads without it", async () => {
		const registry = await ExtensionRegistry.load([
			{
				name: "parent.ts",
				factory: (api) => {
					api.registerTool(tool("parent"));
					void api.plugin(
						{
							name: "extra",
							factory: async (child) => {
								child.registerTool(tool("extra"));
								await Promise.resolve();
								throw new Error("offline");
							},
						},
						{ optional: true },
					);
				},
			},
		]);
		assert.deepEqual([...registry.tools.keys()], ["parent"]);
		assert.deepEqual(
			registry.loadErrors.map((failure) => [failure.extension, failure.error.message]),
			[["parent.ts/extra", "offline"]],
		);
	});

	it("a child running an ancestor's setup is refused", async () => {
		let refused: unknown;
		const recursive: Extension = async (api) => {
			try {
				await api.plugin(recursive);
			} catch (error) {
				refused = error;
			}
		};
		const { errors } = await (await ExtensionRegistry.load([])).add([recursive]);
		assert.deepEqual(errors, []);
		assert.ok(isInvalid(refused));
	});

	it("a failing parent takes its children with it", async () => {
		const released: string[] = [];
		const registry = await ExtensionRegistry.load([
			{
				name: "parent.ts",
				factory: async (api) => {
					await api.plugin((child) => {
						child.registerTool(tool("child"));
						child.onDispose(() => void released.push("child"));
					});
					throw new Error("parent failed");
				},
			},
		]);
		assert.deepEqual([...registry.tools.keys()], []);
		assert.deepEqual(released, ["child"]);
		assert.equal(registry.loadErrors[0]?.error.message, "parent failed");
	});
});

describe("P95: resources", () => {
	it("a failed setup releases what it acquired; a cleanup failure is reported with its label and the rest still run", async () => {
		const released: string[] = [];
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.onDispose(() => void released.push("first"));
				api.onDispose(() => {
					throw new Error("socket stuck");
				}, "socket");
				api.onDispose(() => void released.push("last"));
				throw new Error("boom");
			},
		]);
		assert.deepEqual(released, ["last", "first"]);
		assert.equal(registry.unhandledErrors.length, 1);
		assert.equal(registry.unhandledErrors[0]?.event, "extension_dispose");
		assert.match(registry.unhandledErrors[0]?.error.message ?? "", /"socket".*unreleased.*socket stuck/);
	});

	it("G2: a resource arriving after the extension went is released at once and the call throws", async () => {
		const released: string[] = [];
		let api!: ExtensionAPI;
		const registry = await ExtensionRegistry.load([
			{
				name: "late.ts",
				factory: (extensionApi) => {
					api = extensionApi;
				},
			},
		]);
		// After publication a resource is still accepted.
		const forget = api.onDispose(() => void released.push("forgotten"));
		forget();
		api.onDispose(() => void released.push("connection"));
		await registry.unload("late.ts");
		assert.deepEqual(released, ["connection"]);
		assert.throws(() => api.onDispose(() => void released.push("too late")), isStale);
		await Promise.resolve();
		assert.deepEqual(released, ["connection", "too late"]);
	});

	it("dispose() releases every extension latest first, once; invalidate() starts it", async () => {
		const released: string[] = [];
		const registry = await ExtensionRegistry.load([
			(api) => void api.onDispose(() => void released.push("one")),
			(api) => void api.onDispose(async () => void released.push("two")),
		]);
		registry.invalidate();
		assert.deepEqual(released, [], "invalidate() itself runs no extension code");
		await registry.dispose();
		await registry.dispose();
		assert.deepEqual(released, ["two", "one"]);
		assert.throws(() => registry.assertActive(), isStale);
		const { errors } = await registry.add([() => undefined]);
		assert.ok(isStale(errors[0]?.error));
	});

	it("dispose() during a setup releases what it acquired so far; its later resources are released at once", async () => {
		const released: string[] = [];
		const paused = gate();
		const registry = await ExtensionRegistry.load([]);
		const loading = registry.add([
			async (api) => {
				api.onDispose(() => void released.push("early"));
				await paused.wait;
				api.onDispose(() => void released.push("late"));
			},
		]);
		await Promise.resolve();
		await registry.dispose();
		assert.deepEqual(released, ["early"]);
		paused.open();
		const { errors } = await loading;
		assert.ok(isStale(errors[0]?.error));
		await Promise.resolve();
		assert.deepEqual(released, ["early", "late"]);
	});
});
