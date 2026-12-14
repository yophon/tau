// P105 review experiment (baseline ffa8562). Run: node --test scripts/review/services.test.mjs
// Tests 1-3 call the real public API (@yophon/tau-kernel, @yophon/tau-assembly) only. Test 4 adds a
// HOST PROTOTYPE (restartHost): its policy is not kernel behavior, the unload()/add() under it is.
// Limits: in-process plain values; no agent, no in-flight run, no exclusive resource (port, MCP
// connection), no concurrent writer, no hostile plugin. `uses` is declared by hand: the kernel
// cannot tell which keys a factory reads or provides.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPlan, planExtensions } from "@yophon/tau-assembly";
import { createServiceKey, ExtensionRegistry } from "@yophon/tau-kernel";

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
const names = (report) => report.errors.map((item) => item.extension);

test("1 async init failure: add() is per entry, loadPlan() is all or nothing", async () => {
	const key = createServiceKey("db");
	const released = [];
	const broken = {
		name: "db",
		factory: async (api) => {
			api.provide(key, { query: () => "rows" });
			api.onDispose(() => released.push("db"), "connection");
			await tick();
			throw new Error("connect refused");
		},
	};
	const user = { name: "user", requires: ["db"], factory: () => {} };
	const other = { name: "other", factory: (api) => api.onDispose(() => released.push("other")) };

	const registry = new ExtensionRegistry();
	const report = await registry.add([broken, user, other]);
	assert.deepEqual(names(report), ["db", "user"]);
	assert.match(report.errors[1].error.message, /Missing required extension: user -> db/);
	assert.equal(registry.service(key), undefined, "never published");
	assert.deepEqual(released, ["db"], "the failed setup released its resource; `other` stays loaded");
	await registry.dispose();

	released.length = 0;
	const plan = [broken, user, other].map((extension) => ({ id: extension.name, extension }));
	await assert.rejects(loadPlan([plan[2], plan[0], plan[1]]), /Required extension db failed: connect refused/);
	assert.deepEqual(released, ["db", "other"], "the whole candidate was disposed");
	// An optional group is skipped with its dependents; the rest is kept.
	const partial = await loadPlan(plan.map((entry) => (entry.id === "other" ? entry : { ...entry, optional: true })));
	assert.deepEqual(names({ errors: partial.loadErrors }), ["db", "user"]);
	await partial.dispose();
});

test("2 optional lookups follow the provider; `requires` names an extension, not a service", async () => {
	const key = createServiceKey("clock");
	const registry = new ExtensionRegistry();
	let lazy;
	const reader = (api) => {
		lazy = () => api.service(key)?.now();
	};
	await registry.add([{ name: "reader", factory: reader }]);
	assert.equal(lazy(), undefined, "absent optional service");
	await registry.add([{ name: "clock", factory: (api) => api.provide(key, { now: () => 1 }) }]);
	assert.equal(lazy(), 1, "seen without restarting the reader");
	await registry.add([{ name: "strict", requires: ["clock"], factory: () => {} }]);
	await assert.rejects(registry.unload("clock"), /Cannot unload required extension: strict -> clock/);
	await registry.unload("reader"); // an optional consumer pins nothing
	await registry.dispose();

	// Failure path: the hard dependency is satisfied by name while the service is missing.
	const hollow = new ExtensionRegistry();
	const impl = { name: "impl", factory: () => Promise.reject(new Error("no rtc")) };
	const report = await hollow.add([
		{ name: "clock", factory: (api) => api.plugin(impl, { optional: true }).catch(() => {}) },
		{ name: "strict", requires: ["clock"], factory: (api) => assert.equal(api.service(key), undefined) },
	]);
	assert.deepEqual(names(report), ["clock/impl"], "strict loaded although nothing provides the key");
	await hollow.dispose();
});

test("3 cycles: the plan names the path, add() only says missing, lazy lookups may be mutual", async () => {
	const entry = (id, requires) => ({ id, requires, extension: () => {} });
	assert.throws(() => planExtensions([entry("a", ["b"]), entry("b", ["a"])]), /Dependency cycle: a -> b -> a/);
	const [ka, kb] = [createServiceKey("a"), createServiceKey("b")];
	const registry = new ExtensionRegistry();
	const cyclic = await registry.add([
		{ name: "a", requires: ["b"], factory: () => {} },
		{ name: "b", requires: ["a"], factory: () => {} },
	]);
	assert.deepEqual(names(cyclic), ["a", "b"]);
	assert.ok(cyclic.errors.every((item) => /Missing required extension/.test(item.error.message)));
	// Undeclared mutual use at call time is a cycle nobody checks.
	await registry.add([
		{ name: "a", factory: (api) => api.provide(ka, (n) => (n ? api.service(kb)(n - 1) : "a")) },
		{ name: "b", factory: (api) => api.provide(kb, (n) => (n ? api.service(ka)(n - 1) : "b")) },
	]);
	assert.equal(registry.service(ka)(3), "b");
	await registry.unload("b"); // allowed: no declared edge
	assert.throws(() => registry.service(ka)(1), TypeError, "a's lazy lookup now finds nothing");
	await registry.dispose();
});

/**
 * HOST PROTOTYPE: replace `id` and restart the consumers that declared `uses: [id]`, with real
 * unload()/add(). A failed replacement re-runs the old factory (OpenCode's fallback): a new
 * instance, not the old one. Not atomic: lookups between unload and add see no service.
 */
async function restartHost(registry, entries, id, next) {
	const affected = entries.filter((item) => item.uses?.includes(id));
	for (const item of [...affected].reverse()) await registry.unload(item.name);
	await registry.unload(id);
	const index = entries.findIndex((item) => item.name === id);
	const old = entries[index];
	let outcome = "replaced";
	if ((await registry.add([next])).errors.length === 0) entries[index] = next;
	else outcome = (await registry.add([old])).errors.length === 0 ? "restored" : "lost";
	// The kernel itself refuses a consumer whose `requires` names a provider that is gone.
	return { outcome, restarted: affected.map((item) => item.name), failed: names(await registry.add(affected)) };
}

test("4 host prototype: replace an optional service and recover the affected consumers", async () => {
	const key = createServiceKey("search");
	const setups = { index: 0, ui: 0 };
	const [log, gap] = [[], []];
	let closed = 0;
	let captured;
	let lazy;
	const search = (label, fail) => ({
		name: "search",
		factory: async (api) => {
			gap.push(lazy ? `${label}:${lazy()}` : label); // what a live consumer sees while this one sets up
			await tick();
			if (fail) throw new Error(`${label} failed`);
			const instance = { open: true, find: () => (instance.open ? label : `${label}(closed)`) };
			api.provide(key, instance);
			api.onDispose(() => {
				instance.open = false;
				closed++;
			});
		},
	});
	// Captures the value in setup, so it must be restarted; `uses` declares it.
	const capture = (api) => {
		setups.index++;
		captured = api.service(key);
	};
	// Reads at call time and declares nothing: never restarted.
	const read = (api) => {
		setups.ui++;
		lazy = () => api.service(key)?.find();
	};
	const entries = [
		search("v1"),
		{ name: "index", uses: ["search"], factory: capture },
		{ name: "ui", factory: read },
		{ name: "log", factory: (api) => api.onDispose(() => log.push("log closed")) },
	];
	const registry = new ExtensionRegistry();
	assert.deepEqual(names(await registry.add(entries)), []);
	const first = captured;

	const swapped = await restartHost(registry, entries, "search", search("v2"));
	assert.deepEqual(swapped, { outcome: "replaced", restarted: ["index"], failed: [] });
	assert.deepEqual([captured.find(), lazy(), first.find()], ["v2", "v2", "v1(closed)"]);
	assert.deepEqual([setups, log], [{ index: 2, ui: 1 }, []], "only the declared consumer restarted");
	assert.deepEqual(gap, ["v1", "v2:undefined"], "not atomic: no service while the replacement sets up");

	const second = captured;
	const rolledBack = await restartHost(registry, entries, "search", search("v3", true));
	assert.deepEqual([rolledBack.outcome, lazy(), second.find()], ["restored", "v2", "v2(closed)"]);
	assert.notEqual(registry.service(key), second, "the restore is a third instance, its state is new");
	assert.deepEqual([setups.index, closed], [3, 2]);

	// Failure path: an undeclared capturing consumer keeps the closed instance (no proxy, no restart).
	entries[1] = { ...entries[1], uses: [] };
	await restartHost(registry, entries, "search", search("v4"));
	assert.deepEqual([captured.find(), lazy(), setups.index], ["v2(closed)", "v4", 3]);
	// Failure path: replacement and restore both fail; the hard consumer cannot come back.
	entries[0] = search("v4", true);
	entries[1] = { ...entries[1], uses: ["search"], requires: ["search"] };
	const lost = await restartHost(registry, entries, "search", search("v5", true));
	assert.deepEqual([lost.outcome, lost.failed, lazy(), log], ["lost", ["index"], undefined, []]);
	assert.match(registry.loadErrors.at(-1).error.message, /Missing required extension: index -> search/);
	await registry.dispose();
});
