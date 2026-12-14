import assert from "node:assert/strict";
import { test } from "node:test";
import { createServiceKey, ExtensionRegistry } from "@yophon/tau-kernel";
import { createAssembly, loadPlan, type PlanEntry, planExtensions } from "../src/index.ts";

const entry = (id: string, depends: Partial<PlanEntry> = {}): PlanEntry => ({ id, extension: () => {}, ...depends });

test("P96: required dependencies and explicit order are stable, with paths for conflicts", () => {
	const list = [
		entry("emit", { requires: ["provider"] }),
		entry("z"),
		entry("provider"),
		entry("audit", { before: ["emit"] }),
	];
	assert.deepEqual(
		planExtensions(list).entries.map((e) => e.id),
		["z", "provider", "audit", "emit"],
	);
	assert.throws(() => planExtensions([entry("x"), entry("x")]), /Duplicate.*x/);
	assert.throws(
		() => planExtensions([entry("x", { requires: ["y"] }), entry("y", { requires: ["x"] })]),
		/Dependency cycle: x -> y -> x/,
	);
	assert.throws(
		() => planExtensions([entry("x", { before: ["y"] }), entry("y", { before: ["x"] })]),
		/Ordering cycle: x -> y -> x/,
	);
	assert.throws(
		() =>
			planExtensions([
				entry("tool", { requires: ["policy"] }),
				entry("policy", { requires: ["config"], optional: true }),
			]),
		/tool -> policy -> config/,
	);
	const plan = planExtensions([entry("a", { after: ["b"] }), entry("b", { optional: true, requires: ["missing"] })]);
	assert.deepEqual(
		plan.entries.map((e) => e.id),
		["a"],
	);
	assert.equal(plan.warnings.length, 2);
});

test("P96: validate before setup and skip optional dependents of failed providers", async () => {
	let count = 0;
	const consumer = entry("consumer", {
		requires: ["provider"],
		extension: () => {
			count++;
		},
	});
	await assert.rejects(loadPlan([consumer]), /consumer -> provider/);
	const bad = entry("provider", {
		optional: true,
		extension: () => {
			throw Error("broken");
		},
	});
	const registry = await loadPlan([{ ...consumer, optional: true }, bad]);
	assert.equal(registry.loadErrors.length, 2);
	await assert.rejects(loadPlan([bad, consumer]), /consumer requires failed extension provider/);
	assert.equal(count, 0);
});

test("P96: assembly orders async factories before exposing a registry", async () => {
	const seen: string[] = [];
	const make = (id: string, requires: string[] = []) =>
		entry(id, {
			requires,
			extension: async () => {
				await Promise.resolve();
				seen.push(id);
			},
		});
	const assembly = createAssembly({ compaction: false, navigation: false, providerEvents: false, retry: false });
	await assembly.load([make("read", ["fs"]), make("fs")], {
		tail: [
			() => {
				seen.push("tail");
			},
		],
	});
	assert.deepEqual(seen, ["fs", "read", "tail"]);
});

test("P96: a mandatory policy failure disposes an unpublished candidate", async () => {
	const seen: string[] = [];
	await assert.rejects(
		loadPlan([
			entry("tool", {
				extension: (api) => {
					api.onDispose(() => {
						seen.push("released");
					});
				},
			}),
			entry("policy", {
				extension: () => {
					throw Error("no policy");
				},
			}),
		]),
		/policy.*no policy/,
	);
	assert.deepEqual(seen, ["released"]);
});
test("P96: stable standard names and phase boundaries survive omitted components", async () => {
	const assembly = createAssembly({ compaction: false, navigation: false });
	assert.deepEqual(
		assembly.firstPlan().map((e) => e.id),
		["tau:provider-events"],
	);
	await assert.rejects(assembly.load([entry("x", { before: ["tau:provider-events"] })]), /Ordering cycle/);
	await assert.rejects(assembly.load([entry("y", { after: ["tau:retry"] })]), /Ordering cycle/);
	const registry = await assembly.load([entry("z", { requires: ["tau:provider-events"] })]);
	assert.deepEqual(registry.loadErrors, []);
	await registry.dispose();
});

test("P96: a failed optional child does not invalidate its published parent", async () => {
	const registry = await loadPlan([
		entry("parent", {
			extension: async (api) => {
				await api
					.plugin(
						{
							name: "optional",
							factory: () => {
								throw Error("optional failure");
							},
						},
						{ optional: true },
					)
					.catch(() => undefined);
			},
		}),
		entry("consumer", { requires: ["parent"] }),
	]);
	assert.equal(registry.loadErrors.length, 1);
	assert.match(registry.loadErrors[0].error.message, /optional failure/);
	await registry.dispose();
});

test("P101: providers stay installed until their consumers leave, including inline requirements", async () => {
	const key = createServiceKey<() => number>("clock");
	const log: string[] = [];
	const plan: PlanEntry[] = [
		{
			id: "observer",
			extension: {
				name: "host",
				requires: ["clock"],
				factory: (api) => {
					const now = api.service(key);
					assert.equal(now?.(), 42);
					api.onDispose(() => {
						log.push("observer");
					});
				},
			},
		},
		{
			id: "clock",
			extension: (api) => {
				api.provide(key, () => 42);
				api.onDispose(() => {
					log.push("clock");
				});
			},
		},
	];
	const registry = await loadPlan(plan);
	await assert.rejects(registry.unload("clock"), /observer -> clock/);
	assert.equal(registry.service(key)?.(), 42);
	assert.deepEqual(log, []);
	await registry.unload("observer");
	await registry.unload("clock");
	assert.deepEqual(log, ["observer", "clock"]);
	assert.equal(registry.service(key), undefined);
	log.length = 0;
	await (await loadPlan(plan)).dispose();
	assert.deepEqual(log, ["observer", "clock"]);
});

test("P101: direct adds check requirements before setup, rollback cannot pin a provider", async () => {
	const registry = new ExtensionRegistry();
	let count = 0;
	const requires = ["a"];
	const bad = {
		name: "b",
		requires,
		factory: () => {
			count++;
			throw Error("failed setup");
		},
	};
	assert.match((await registry.add([bad])).errors[0].error.message, /b -> a/);
	assert.equal(count, 0);
	await registry.add([{ name: "a", factory: () => {} }]);
	assert.match((await registry.add([bad])).errors[0].error.message, /failed setup/);
	assert.equal(count, 1);
	await registry.unload("a");
	await registry.dispose();
});
