import assert from "node:assert/strict";
import { test } from "node:test";
import { createServiceKey, ExtensionRegistry } from "@yophon/tau-kernel";
import type { LoopCapabilities } from "@yophon/tau-kernel/compose";
import { createTurnLoop } from "@yophon/tau-kernel/standard";
import { createAssembly, loadPlan, type PlanEntry, type PlanNeed, planExtensions } from "../src/index.ts";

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
	assert.equal(plan.warnings.length, 1, "the skipped one only; its order constraints say nothing more (P125)");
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

test("P108: a need sets its provider up first, pins it, and is checked against who really provides the key", async () => {
	const key = createServiceKey<() => number>("clock");
	const log: string[] = [];
	const clock = entry("clock", {
		extension: async (api) => {
			// Provided by a child: still the service of the entry the plan names.
			await api.plugin({ name: "impl", factory: (child) => child.provide(key, () => 42) });
			api.onDispose(() => {
				log.push("clock released");
			});
		},
	});
	const consumer = (need: PlanNeed, more: Partial<PlanEntry> = {}) =>
		entry("consumer", {
			needs: [need],
			extension: (api) => {
				log.push(`consumer saw ${api.service(key)?.()}`);
			},
			...more,
		});
	const plan = [consumer({ provider: "clock", key }), clock];
	assert.deepEqual(
		planExtensions(plan).entries.map((e) => e.id),
		["clock", "consumer"],
	);
	const registry = await loadPlan(plan);
	assert.deepEqual(registry.loadErrors, []);
	assert.deepEqual(log, ["consumer saw 42"]);
	await assert.rejects(registry.unload("clock"), /consumer -> clock/);
	assert.equal(registry.service(key)?.(), 42);
	await registry.unload("consumer");
	await registry.unload("clock");
	assert.deepEqual(log, ["consumer saw 42", "clock released"]);

	// A key of the same name is another service: the required consumer never starts, the candidate is released.
	log.length = 0;
	await assert.rejects(
		loadPlan([consumer({ provider: "clock", key: createServiceKey<() => number>("clock") }), clock]),
		/consumer needs service "clock" from clock, which does not provide it/,
	);
	assert.deepEqual(log, ["clock released"]);

	// The key exists, but the entry named is not its provider: an optional consumer is skipped, with its dependents.
	log.length = 0;
	const skipped = await loadPlan([
		entry("report", { requires: ["consumer"], optional: true }),
		consumer({ provider: "time", key }, { optional: true }),
		entry("time"),
		clock,
	]);
	assert.deepEqual(
		skipped.loadErrors.map((failure) => `${failure.extension}: ${failure.error.message}`),
		[
			'consumer: consumer needs service "clock" from time, which does not provide it',
			"report: report requires failed extension consumer",
		],
	);
	assert.deepEqual(log, []);
	assert.equal(skipped.service(key)?.(), 42);
	await skipped.dispose();
});

test("P108: a need on an absent or failed provider fails a required consumer and skips an optional one", async () => {
	const key = createServiceKey<number>("store");
	let count = 0;
	const consumer = entry("consumer", {
		needs: [{ provider: "store", key }],
		extension: () => {
			count++;
		},
	});
	assert.throws(() => planExtensions([consumer]), /Missing required extension: consumer -> store/);
	assert.deepEqual(planExtensions([{ ...consumer, optional: true }]), {
		entries: [],
		warnings: ["Skipping optional extension: consumer -> store"],
	});
	const broken = entry("store", {
		optional: true,
		extension: (api) => {
			api.provide(key, 1);
			throw Error("no disk");
		},
	});
	await assert.rejects(loadPlan([consumer, broken]), /consumer requires failed extension store/);
	const registry = await loadPlan([{ ...consumer, optional: true }, broken]);
	assert.deepEqual(
		registry.loadErrors.map((failure) => failure.extension),
		["store", "consumer"],
	);
	assert.equal(count, 0);
	// Loaded by name while the child that provides the key failed: `requires` alone starts the consumer without it.
	const hollow = entry("store", {
		extension: async (api) => {
			const disk = { name: "disk", factory: () => Promise.reject(Error("no disk")) };
			await api.plugin(disk, { optional: true }).catch(() => undefined);
		},
	});
	await assert.rejects(
		loadPlan([consumer, hollow]),
		/consumer needs service "store" from store, which does not provide it/,
	);
	assert.equal(count, 0);
	const byName = await loadPlan([entry("consumer", { requires: ["store"], extension: consumer.extension }), hollow]);
	assert.equal(count, 1);
	assert.equal(byName.service(key), undefined);
	await byName.dispose();
	assert.throws(
		() => planExtensions([entry("bad", { needs: [{ provider: "", key }] })]),
		/bad: a need names its provider's id and the shared service key/,
	);
});

test("P108: a cycle through needs is diagnosed with its keys before any setup runs", async () => {
	const key = createServiceKey<number>("store");
	let count = 0;
	const run = () => {
		count++;
	};
	const a = entry("a", { needs: [{ provider: "b", key }], extension: run });
	const b = entry("b", { requires: ["a"], extension: run });
	assert.throws(() => planExtensions([a, b]), /Dependency cycle: a -> b -> a \(a needs "store" from b\)$/);
	// The cycle itself, without the way into it; an optional group does not hide it.
	assert.throws(
		() => planExtensions([entry("start", { requires: ["a"] }), { ...a, optional: true }, { ...b, optional: true }]),
		/Dependency cycle: a -> b -> a \(a needs "store" from b\)$/,
	);
	assert.throws(
		() => planExtensions([entry("self", { needs: [{ provider: "self", key }] })]),
		/Dependency cycle: self -> self \(self needs "store" from self\)$/,
	);
	await assert.rejects(loadPlan([a, b]), /Dependency cycle: a -> b -> a/);
	assert.equal(count, 0);
});

test("P108: driver capabilities fail required entries and skip optional ones, with the reason", async () => {
	const driver: LoopCapabilities = { events: ["turn_end"], steering: false, tools: false };
	const seen: string[] = [];
	const make = (id: string, more: Partial<PlanEntry> = {}) =>
		entry(id, {
			extension: () => {
				seen.push(id);
			},
			...more,
		});
	const audit = make("audit", {
		driver: { events: ["turn_end", "agent_end"], steering: true, followUp: true, tools: true },
	});
	const lacks = 'the driver lacks event "agent_end", steering input, tools';
	assert.throws(
		() => planExtensions([audit], driver),
		new RegExp(`^TauError: Unsupported required extension: audit \\(${lacks}\\)$`),
	);
	assert.throws(
		() => planExtensions([make("queue", { driver: { followUp: true } })], { followUp: false }),
		/Unsupported required extension: queue \(the driver lacks follow-up input\)/,
	);
	// What the driver does not declare is not checked; no declared driver checks nothing.
	for (const open of [undefined, {}, { events: ["turn_end", "agent_end"] }, { steering: true, followUp: true }]) {
		assert.deepEqual(planExtensions([audit], open), { entries: [audit], warnings: [] });
	}
	// The kernel's declaration for the standard loop fits this shape and refuses nothing a run offers.
	assert.ok(createTurnLoop.capabilities?.events?.includes("agent_end"));
	assert.deepEqual(planExtensions([audit], createTurnLoop.capabilities), { entries: [audit], warnings: [] });
	// A dependent follows the entry it cannot have.
	const optional = { ...audit, optional: true };
	assert.throws(
		() => planExtensions([make("report", { requires: ["audit"] }), optional], driver),
		new RegExp(`^TauError: Missing required extension: report -> audit \\(${lacks}\\)$`),
	);
	const registry = await loadPlan(
		[
			make("report", { requires: ["audit"], optional: true }),
			optional,
			make("plain", { driver: { events: ["turn_end"], followUp: true } }),
		],
		undefined,
		driver,
	);
	assert.deepEqual(seen, ["plain"]);
	assert.deepEqual(registry.loadErrors, []);
	assert.deepEqual(registry.warnings, [
		`Skipping optional extension: report -> audit (${lacks})`,
		`Skipping optional extension: audit (${lacks})`,
	]);
	await registry.dispose();
});

test("P108: tools registered under a driver that runs none are reported, and assembly.load passes the capabilities", async () => {
	const probe = {
		name: "probe",
		description: "probe",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [] }),
	};
	const tooled = entry("tooled", { extension: (api) => api.registerTool(probe) });
	const silent = await loadPlan([tooled, entry("plain")], undefined, { tools: false });
	assert.deepEqual(silent.warnings, ["tooled registered tools the driver does not run: probe"]);
	assert.equal(silent.tools.has("probe"), true);
	assert.deepEqual((await loadPlan([tooled], undefined, { events: [] })).warnings, []);

	// Nothing standard registered (P117: the approval step is on unless turned off), so the warnings are the plan's own.
	const assembly = createAssembly({
		compaction: false,
		navigation: false,
		providerEvents: false,
		retry: false,
		permissions: false,
	});
	const steer = entry("steer", { driver: { steering: true } });
	await assert.rejects(
		assembly.load([steer], { driver: { steering: false } }),
		/Unsupported required extension: steer \(the driver lacks steering input\)/,
	);
	const registry = await assembly.load([{ ...steer, optional: true }, tooled], { driver: { steering: false } });
	assert.deepEqual(registry.warnings, ["Skipping optional extension: steer (the driver lacks steering input)"]);
	assert.equal(registry.tools.has("probe"), true);
	assert.deepEqual((await assembly.load([steer], { driver: { steering: true } })).loadErrors, []);
});

test("P125: an order constraint on a skipped extension adds no second warning; one on an unknown id still does", async () => {
	const key = createServiceKey<number>("missing");
	const registry = await loadPlan([
		entry("skipped", { needs: [{ provider: "nobody", key }], optional: true }),
		entry("tail", { after: ["skipped", "never-existed"] }),
	]);
	const about = registry.warnings.filter((warning) => warning.startsWith("tail:"));
	assert.deepEqual(about, ["tail: ignored after constraint on absent never-existed"]);
});
