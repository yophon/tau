// P101: typed services scoped to one registry. A key is an object compared by identity with an
// invariant type; api.provide only stages during setup; registry.service, api.service and
// events.service see published, live values only. A duplicate provider is refused with its whole
// extension, a failed or unloaded provider withdraws its service, a new one can take the key, and
// registries never see each other's services.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TauError } from "../src/errors.ts";
import { type ExtensionAPI, ExtensionRegistry, type HostExtensionPoints } from "../src/extensions.ts";
import { createServiceKey, type ServiceKey } from "../src/index.ts";
import type { Tool } from "../src/tools.ts";

const isStale = (error: unknown) => error instanceof TauError && error.code === "stale_extension";
const isInvalid = (error: unknown) => error instanceof TauError && error.code === "invalid_extension";

interface Stopper {
	stop(id: string): string;
}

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

function stopper(label: string): Stopper {
	return { stop: (id) => `${label}:${id}` };
}

describe("P101 service keys", () => {
	it("accepts the same contract key from another loaded kernel copy", async () => {
		const copy: typeof import("../src/services.ts") = await import(
			new URL("../src/services.ts?copy", import.meta.url).href
		);
		assert.notEqual(copy.createServiceKey, createServiceKey);
		const key = copy.createServiceKey<string>("color");
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.provide(key, "blue");
			},
		]);
		assert.deepEqual(registry.loadErrors, []);
		assert.equal(registry.service(key), "blue");
		assert.equal(registry.service(createServiceKey<string>("color")), undefined);
		await registry.dispose();
	});
	it("are compared by identity, need a name, and keep their type invariant", () => {
		const one = createServiceKey<Stopper>("stop");
		const two = createServiceKey<Stopper>("stop");
		assert.notEqual(one, two);
		assert.equal(one.name, "stop");
		assert.ok(Object.isFrozen(one));
		assert.throws(() => createServiceKey(""), TauError);

		type Base = { id: string };
		type Derived = { id: string; extra: number };
		const base = createServiceKey<Base>("base");
		const derived = createServiceKey<Derived>("derived");
		// @ts-expect-error a key of a subtype is not a key of its supertype
		const widened: ServiceKey<Base> = derived;
		// @ts-expect-error nor the reverse
		const narrowed: ServiceKey<Derived> = base;
		void widened;
		void narrowed;
		const typed = (api: ExtensionAPI) => {
			// @ts-expect-error the value must match the key's type
			api.provide(createServiceKey<number>("n"), "text");
			const found: Stopper | undefined = api.service(one);
			void found;
		};
		void typed;
	});

	it("refuses keys not made by createServiceKey and undefined values", async () => {
		const key = createServiceKey<Stopper>("stop");
		const registry = await ExtensionRegistry.load([]);
		const fake = { name: "stop" } as unknown as ServiceKey<Stopper>;
		assert.throws(() => registry.service(fake), TauError);
		assert.throws(() => registry.events.service(fake), TauError);
		const result = await registry.add([
			{ name: "fake", factory: (api) => api.provide(fake, stopper("a")) },
			{ name: "empty", factory: (api) => api.provide(key, undefined as unknown as Stopper) },
		]);
		assert.deepEqual(
			result.errors.map((error) => error.extension),
			["fake", "empty"],
		);
		assert.equal(registry.service(key), undefined);
	});
});

describe("P101 registry services", () => {
	it("publishes a service with its provider, not before", async () => {
		const key = createServiceKey<Stopper>("stop");
		const registry = await ExtensionRegistry.load([]);
		assert.equal(registry.service(key), undefined);
		const held = gate();
		const reached = gate();
		const seenInSetup: (Stopper | undefined)[] = [];
		const value = stopper("a");
		const loading = registry.add([
			{
				name: "provider",
				factory: async (api) => {
					api.provide(key, value);
					seenInSetup.push(api.service(key), api.events.service(key));
					reached.open();
					await held.wait;
				},
			},
		]);
		await reached.wait;
		assert.deepEqual(seenInSetup, [undefined, undefined]);
		assert.equal(registry.service(key), undefined, "staged, not published");
		assert.equal(registry.events.service(key), undefined);
		held.open();
		assert.deepEqual((await loading).errors, []);
		assert.equal(registry.service(key), value);
		assert.equal(registry.events.service(key), value);

		let consumer: ExtensionAPI | undefined;
		await registry.add([
			{
				name: "consumer",
				factory: (api) => {
					consumer = api;
					assert.equal(api.service(key)?.stop("1"), "a:1");
				},
			},
		]);
		assert.equal(consumer?.events.service(key), value);
		assert.equal(consumer?.events.registryKey, registry.events.registryKey);
	});

	it("only stages during setup", async () => {
		const key = createServiceKey<Stopper>("stop");
		let captured: ExtensionAPI | undefined;
		const registry = await ExtensionRegistry.load([
			{
				name: "late",
				factory: (api) => {
					captured = api;
				},
			},
		]);
		assert.throws(() => captured?.provide(key, stopper("late")), isInvalid);
		assert.equal(registry.service(key), undefined);
	});

	it("refuses a second provider and rolls its whole extension back, even if it caught the error", async () => {
		const key = createServiceKey<Stopper>("stop");
		const first = stopper("first");
		const registry = await ExtensionRegistry.load([{ name: "first", factory: (api) => api.provide(key, first) }]);
		const result = await registry.add([
			{
				name: "second",
				factory: (api) => {
					api.registerTool(tool("second_tool"));
					try {
						api.provide(key, stopper("second"));
					} catch {
						// Swallowed on purpose: the load still fails.
					}
				},
			},
			{
				name: "twice",
				factory: (api) => {
					const own = createServiceKey<Stopper>("own");
					api.provide(own, stopper("own"));
					api.provide(own, stopper("again"));
				},
			},
		]);
		assert.deepEqual(
			result.errors.map((error) => [error.extension, isInvalid(error.error)]),
			[
				["second", true],
				["twice", true],
			],
		);
		assert.match(result.errors[0]?.error.message ?? "", /already provided by "first"/);
		assert.equal(registry.tools.has("second_tool"), false);
		assert.equal(registry.service(key), first);
	});

	it("fails the parent of a required child refused as a duplicate; an optional child fails alone", async () => {
		const key = createServiceKey<Stopper>("stop");
		const registry = await ExtensionRegistry.load([
			{ name: "owner", factory: (api) => api.provide(key, stopper("owner")) },
		]);
		const parentKey = createServiceKey<Stopper>("parent");
		const result = await registry.add([
			{
				name: "parent",
				factory: async (api) => {
					api.provide(parentKey, stopper("parent"));
					api.registerTool(tool("parent_tool"));
					await api.plugin({ name: "dup", factory: (child) => child.provide(key, stopper("child")) }).catch(() => {});
				},
			},
			{
				name: "tolerant",
				factory: async (api) => {
					api.registerTool(tool("tolerant_tool"));
					await api
						.plugin({ name: "dup", factory: (child) => child.provide(key, stopper("child")) }, { optional: true })
						.catch(() => {});
				},
			},
		]);
		assert.deepEqual(
			result.errors.map((error) => error.extension),
			["parent", "tolerant/dup"],
		);
		assert.equal(registry.service(parentKey), undefined, "the whole failed group is rolled back");
		assert.equal(registry.tools.has("parent_tool"), false);
		assert.equal(registry.tools.has("tolerant_tool"), true);
		assert.equal(registry.service(key)?.stop("x"), "owner:x");
	});

	it("refuses the later of two children claiming a key in the same setup", async () => {
		const key = createServiceKey<Stopper>("stop");
		const registry = await ExtensionRegistry.load([]);
		const result = await registry.add([
			{
				name: "parent",
				factory: async (api) => {
					const held = gate();
					const a = api.plugin({
						name: "a",
						factory: async (child) => {
							child.provide(key, stopper("a"));
							await held.wait;
						},
					});
					const b = api.plugin({ name: "b", factory: (child) => child.provide(key, stopper("b")) }, { optional: true });
					await b.catch(() => {});
					held.open();
					await a;
				},
			},
		]);
		assert.deepEqual(
			result.errors.map((error) => error.extension),
			["parent/b"],
		);
		assert.equal(registry.service(key)?.stop("1"), "a:1");
	});

	it("never publishes a failed provider and frees its key", async () => {
		const key = createServiceKey<Stopper>("stop");
		const registry = await ExtensionRegistry.load([]);
		const failed = await registry.add([
			{
				name: "broken",
				factory: (api) => {
					api.provide(key, stopper("broken"));
					throw new Error("setup failed");
				},
			},
		]);
		assert.equal(failed.errors.length, 1);
		assert.equal(registry.service(key), undefined);
		const next = stopper("next");
		assert.deepEqual((await registry.add([{ name: "next", factory: (api) => api.provide(key, next) }])).errors, []);
		assert.equal(registry.service(key), next);
	});

	it("withdraws a service whose host registration fails at publication", async () => {
		const key = createServiceKey<Stopper>("stop");
		const host: HostExtensionPoints<{ registerThing(): void }> = {
			api: (_extension, staging) => ({
				registerThing: () =>
					staging.publish(() => {
						throw new Error("host apply failed");
					}),
			}),
		};
		const registry = await ExtensionRegistry.load(
			[
				{
					name: "provider",
					factory: (api) => {
						api.provide(key, stopper("a"));
						api.registerThing();
					},
				},
			],
			{ host },
		);
		assert.equal(registry.loadErrors.length, 1);
		assert.equal(registry.service(key), undefined);
	});

	it("withdraws on unload, makes old views stale, and serves only the new provider after a reinstall", async () => {
		const key = createServiceKey<Stopper>("stop");
		const old = stopper("old");
		let oldApi: ExtensionAPI | undefined;
		let consumerApi: ExtensionAPI | undefined;
		const registry = await ExtensionRegistry.load([
			{
				name: "provider",
				factory: (api) => {
					oldApi = api;
					api.provide(key, old);
				},
			},
			{
				name: "consumer",
				factory: (api) => {
					consumerApi = api;
				},
			},
		]);
		const oldEvents = oldApi?.events;
		assert.equal(registry.service(key), old);
		await registry.unload("provider");
		assert.equal(registry.service(key), undefined);
		assert.equal(registry.events.service(key), undefined);
		assert.equal(consumerApi?.service(key), undefined);
		assert.throws(() => oldApi?.service(key), isStale);
		assert.throws(() => oldEvents?.service(key), isStale);
		assert.equal(oldEvents?.registryKey, registry.events.registryKey, "a stale view keeps its registry key");

		const fresh = stopper("new");
		assert.deepEqual(
			(await registry.add([{ name: "provider", factory: (api) => api.provide(key, fresh) }])).errors,
			[],
		);
		assert.equal(registry.service(key), fresh);
		assert.equal(consumerApi?.events.service(key), fresh);
		assert.throws(() => oldApi?.service(key), isStale);
	});

	it("serves nothing once the registry is disposed", async () => {
		const key = createServiceKey<Stopper>("stop");
		let api: ExtensionAPI | undefined;
		const registry = await ExtensionRegistry.load([
			{
				name: "provider",
				factory: (setup) => {
					api = setup;
					setup.provide(key, stopper("a"));
				},
			},
		]);
		await registry.dispose();
		assert.equal(registry.service(key), undefined);
		assert.equal(registry.events.service(key), undefined);
		assert.throws(() => api?.service(key), isStale);
		assert.throws(() => api?.events.service(key), isStale);
	});

	it("keeps registries apart", async () => {
		const key = createServiceKey<Stopper>("stop");
		const valueA = stopper("A");
		const valueB = stopper("B");
		const a = await ExtensionRegistry.load([{ name: "provider", factory: (api) => api.provide(key, valueA) }]);
		const b = await ExtensionRegistry.load([]);
		assert.equal(b.service(key), undefined);
		assert.equal(b.events.service(key), undefined);
		assert.deepEqual((await b.add([{ name: "provider", factory: (api) => api.provide(key, valueB) }])).errors, []);
		assert.equal(a.service(key), valueA);
		assert.equal(b.service(key), valueB);
		await a.unload("provider");
		assert.equal(a.service(key), undefined);
		assert.equal(b.service(key), valueB);
	});
});
