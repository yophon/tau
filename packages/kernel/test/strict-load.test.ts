// ExtensionRegistry.load(extensions, { strict: true }) (P117): one extension that fails to load fails
// the whole load — everything already loaded is released and load() throws, naming each failure. The
// default stays tolerant: the failure is recorded in loadErrors and the others load.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TauError } from "../src/errors.ts";
import { ExtensionRegistry, type HostExtensionPoints, type InlineExtension } from "../src/extensions.ts";
import { createServiceKey } from "../src/index.ts";

/** Two extensions providing one service key: the second is refused. */
function duplicateProviders(log: string[]): InlineExtension[] {
	const key = createServiceKey<string>("colour");
	return [
		{
			name: "first",
			factory: (api) => {
				api.provide(key, "blue");
				api.on("session_start", () => {
					log.push("first handled session_start");
				});
				api.onDispose(() => {
					log.push("first disposed");
				});
			},
		},
		{
			name: "second",
			factory: (api) => {
				api.onDispose(() => {
					log.push("second disposed");
				});
				api.provide(key, "red");
			},
		},
	];
}

describe("ExtensionRegistry.load strict", () => {
	it("throws invalid_extension for a duplicate service provider and releases the extension loaded before it", async () => {
		const log: string[] = [];
		let thrown: unknown;
		try {
			await ExtensionRegistry.load(duplicateProviders(log), { strict: true });
		} catch (error) {
			thrown = error;
		}
		assert.ok(thrown instanceof TauError);
		assert.equal(thrown.code, "invalid_extension");
		assert.match(thrown.message, /^1 extension failed to load: second: /);
		assert.match(thrown.message, /colour/);
		assert.ok(thrown.cause instanceof TauError);
		assert.ok(thrown.message.endsWith((thrown.cause as Error).message));
		// The failed setup released its own resource when it was discarded; the loaded one with the registry.
		assert.deepEqual(log, ["second disposed", "first disposed"]);
	});

	it("without strict the same load resolves: the failure is in loadErrors and the first extension works", async () => {
		const log: string[] = [];
		const registry = await ExtensionRegistry.load(duplicateProviders(log));
		assert.deepEqual(
			registry.loadErrors.map((failure) => failure.extension),
			["second"],
		);
		await registry.notifySessionStart("startup", { messages: [] });
		assert.deepEqual(log, ["second disposed", "first handled session_start"]);
		// strict: false is the default spelled out.
		const again = await ExtensionRegistry.load(duplicateProviders([]), { strict: false });
		assert.equal(again.loadErrors.length, 1);
	});

	it("names every failure, keeps the first as the cause, and releases the loaded ones latest first", async () => {
		const log: string[] = [];
		const ok = (name: string): InlineExtension => ({
			name,
			factory: (api) => void api.onDispose(() => void log.push(`${name} disposed`)),
		});
		const failing = (name: string, error: Error): InlineExtension => ({
			name,
			factory: () => {
				throw error;
			},
		});
		const first = new Error("no config");
		const load = ExtensionRegistry.load(
			[ok("a"), failing("b", first), ok("c"), failing("d", new TypeError("bad option")), () => undefined],
			{ strict: true },
		);
		await assert.rejects(load, (error: unknown) => {
			assert.ok(error instanceof TauError && error.code === "invalid_extension");
			assert.equal(error.message, "2 extensions failed to load: b: no config; d: bad option");
			assert.equal(error.cause, first);
			return true;
		});
		assert.deepEqual(log, ["c disposed", "a disposed"]);
	});

	it("returns the registry when every extension loaded, with a host's points too", async () => {
		const registry = await ExtensionRegistry.load([{ name: "fine", factory: () => undefined }], { strict: true });
		assert.deepEqual(registry.loadErrors, []);
		registry.assertActive();
		const host: HostExtensionPoints<{ hello(): string }> = { api: () => ({ hello: () => "hi" }) };
		let said = "";
		const hosted = await ExtensionRegistry.load<{ hello(): string }>(
			[
				(api) => {
					said = api.hello();
				},
			],
			{ host, strict: true },
		);
		assert.equal(said, "hi");
		assert.deepEqual(hosted.loadErrors, []);
	});

	it("a required child's failure fails the load; an optional child's does not", async () => {
		const broken = () => {
			throw new Error("child broke");
		};
		const parent = (optional: boolean): InlineExtension => ({
			name: "parent",
			factory: async (api) => {
				await api.plugin({ name: "child", factory: broken }, { optional }).catch(() => undefined);
			},
		});
		await assert.rejects(ExtensionRegistry.load([parent(false)], { strict: true }), (error: unknown) => {
			assert.ok(error instanceof TauError && error.code === "invalid_extension");
			assert.match(error.message, /^1 extension failed to load: parent: .*child broke/);
			return true;
		});
		// The parent declared it works without this child, so the load succeeded; the failure is still on record.
		const registry = await ExtensionRegistry.load([parent(true)], { strict: true });
		assert.deepEqual(
			registry.loadErrors.map((failure) => `${failure.extension}: ${failure.error.message}`),
			["parent/child: child broke"],
		);
		registry.assertActive();
	});
});
