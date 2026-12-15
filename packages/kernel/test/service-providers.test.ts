// P108: ServiceTable.hasProvider says who provides a key now, by top-level extension name; a plan
// checks the provider a consumer named against it before the consumer's setup runs. The scopes are
// driven here as the registry drives them: setup, publication, unload, a failed setup, disposal.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TauError } from "../src/errors.ts";
import { ExtensionScope } from "../src/extension-scope.ts";
import { ExtensionRegistry } from "../src/extensions.ts";
import { createServiceKey, ServiceTable } from "../src/services.ts";

/** One registry's table and the scopes of its extensions. */
function registry() {
	let active = true;
	const table = new ServiceTable();
	const scope = (name: string, parent?: ExtensionScope): ExtensionScope => {
		const made = new ExtensionScope({
			name,
			factory: () => {},
			...(parent ? { parent } : {}),
			registryActive: () => active,
			reportDispose: () => {},
			warnPublished: () => {},
		});
		parent?.adopt(made, Promise.resolve());
		return made;
	};
	return {
		table,
		scope,
		/** Every setup of the tree finished: one synchronous publication. */
		publish(root: ExtensionScope, ...children: ExtensionScope[]): void {
			for (const child of children) child.ready();
			root.ready();
			root.publish();
		},
		async unload(root: ExtensionScope): Promise<void> {
			root.close();
			root.revertAll(() => {});
			await root.dispose();
		},
		async discard(root: ExtensionScope): Promise<void> {
			root.fail();
			root.revertAll(() => {});
			await root.dispose();
		},
		dispose(): void {
			active = false;
		},
	};
}

describe("P108 ServiceTable.hasProvider", () => {
	it("names the provider once its extension is published, not while its setup holds the key", () => {
		const { table, scope, publish } = registry();
		const key = createServiceKey<string>("color");
		const paint = scope("paint");
		table.provide(paint, key, "blue");
		assert.equal(table.hasProvider(key, "paint"), false, "claimed by a running setup, not provided yet");
		publish(paint);
		assert.equal(table.get(key), "blue");
		assert.equal(table.hasProvider(key, "paint"), true);
		assert.equal(table.hasProvider(key, "other"), false);
		assert.equal(table.hasProvider(createServiceKey<string>("color"), "paint"), false, "a key is its object");
		assert.equal(table.hasProvider({ name: "color" }, "paint"), false, "not a key: no provider, no error");
		assert.equal(table.hasProvider(key, undefined as unknown as string), false);
	});

	it("keeps the first provider when a second extension is refused the key", () => {
		const { table, scope, publish } = registry();
		const key = createServiceKey<string>("color");
		const first = scope("first");
		table.provide(first, key, "blue");
		publish(first);
		const second = scope("second");
		assert.throws(
			() => table.provide(second, key, "red"),
			(error) => error instanceof TauError && error.code === "invalid_extension",
		);
		assert.equal(table.hasProvider(key, "first"), true);
		assert.equal(table.hasProvider(key, "second"), false);
	});

	it("counts what an api.plugin child provides as its top-level extension's", () => {
		const { table, scope, publish } = registry();
		const near = createServiceKey<string>("near");
		const deep = createServiceKey<string>("deep");
		const parent = scope("parent");
		const child = scope("parent/child", parent);
		const grandchild = scope("parent/child/leaf", child);
		table.provide(child, near, "a");
		table.provide(grandchild, deep, "b");
		publish(parent, grandchild, child);
		for (const key of [near, deep]) {
			assert.equal(table.hasProvider(key, "parent"), true);
			assert.equal(table.hasProvider(key, "parent/child"), false, "a child cannot be required or unloaded by name");
		}
		assert.equal(table.hasProvider(deep, "parent/child/leaf"), false);
	});

	it("has no provider after an unload or a failed setup, and the next provider is the only one", async () => {
		const { table, scope, publish, unload, discard } = registry();
		const key = createServiceKey<string>("color");
		const old = scope("paint");
		table.provide(old, key, "blue");
		publish(old);
		await unload(old);
		assert.equal(table.hasProvider(key, "paint"), false);

		const broken = scope("broken");
		table.provide(broken, key, "grey");
		await discard(broken);
		assert.equal(table.hasProvider(key, "broken"), false);

		const next = scope("ink");
		table.provide(next, key, "black");
		publish(next);
		assert.equal(table.hasProvider(key, "ink"), true);
		assert.equal(table.hasProvider(key, "paint"), false);
		assert.equal(table.get(key), "black");
	});

	it("has no provider once the registry is disposed", () => {
		const { table, scope, publish, dispose } = registry();
		const key = createServiceKey<string>("color");
		const paint = scope("paint");
		table.provide(paint, key, "blue");
		publish(paint);
		dispose();
		assert.equal(table.hasProvider(key, "paint"), false);
		assert.equal(table.get(key), undefined);
	});
});

describe("P108 registry.hasProvider", () => {
	it("answers for the registry's own extensions: a child's service, a running setup, unload, disposal", async () => {
		const key = createServiceKey<string>("color");
		const registry = new ExtensionRegistry();
		const duringSetup: boolean[] = [];
		const loaded = await registry.add([
			{
				name: "paint",
				factory: async (api) => {
					await api.plugin({ name: "impl", factory: (child) => child.provide(key, "blue") });
					duringSetup.push(registry.hasProvider(key, "paint"));
				},
			},
		]);
		assert.deepEqual(loaded.errors, []);
		assert.deepEqual(duringSetup, [false], "not before the whole extension is published");
		assert.equal(registry.hasProvider(key, "paint"), true);
		assert.equal(registry.hasProvider(key, "paint/impl"), false);
		assert.equal(new ExtensionRegistry().hasProvider(key, "paint"), false, "another registry's service");

		await registry.unload("paint");
		assert.equal(registry.hasProvider(key, "paint"), false);
		assert.deepEqual((await registry.add([{ name: "ink", factory: (api) => api.provide(key, "black") }])).errors, []);
		assert.equal(registry.hasProvider(key, "ink"), true);
		assert.equal(registry.hasProvider(key, "paint"), false);
		await registry.dispose();
		assert.equal(registry.hasProvider(key, "ink"), false);
	});
});
