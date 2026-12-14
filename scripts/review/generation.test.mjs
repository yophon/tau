// P105 review experiment F batch 2 (baseline ffa8562). Run: node --test scripts/review/generation.test.mjs
// Real: ExtensionRegistry load/add/unload/dispose, service(), api staleness, cleanup error reporting.
// HOST PROTOTYPE (Host): an immutable generation snapshot, leases, swap and retire policy; that policy
// is not kernel behavior. Limits: one process; the "port" is an in-memory lock, not a socket; a lease
// stands in for an in-flight run (no Agent, no transport); no hostile plugin, no concurrent hosts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServiceKey, ExtensionRegistry } from "@yophon/tau-kernel";

const tick = (ms = 1) => new Promise((resolve) => setTimeout(resolve, ms));
const settles = (promise, ms = 20) => Promise.race([promise.then(() => true), tick(ms).then(() => false)]);
const key = createServiceKey("search");
const ports = new Map(); // exclusive resource: port -> holder
const apis = {}; // label -> the api its setup received, for late callbacks

function search(label, { port, fail, gate } = {}) {
	return {
		name: "search",
		factory: async (api) => {
			apis[label] = api;
			if (port !== undefined) {
				if (ports.has(port)) throw new Error(`port ${port} held by ${ports.get(port)}`);
				ports.set(port, label);
				api.onDispose(() => ports.delete(port), `port ${port}`);
			}
			await (gate ?? tick());
			if (fail) throw new Error(`${label} failed`);
			api.provide(key, { label });
		},
	};
}

/** HOST PROTOTYPE: runs lease the current snapshot; a retired one is disposed when its last user leaves. */
class Host {
	current;
	gen = 0;
	disposed = [];
	#users = new Map();
	#drained = new Map();
	async #prepare(extensions) {
		const registry = await ExtensionRegistry.load(extensions); // never throws: partial success
		if (registry.loadErrors.length === 0) return Object.freeze({ gen: ++this.gen, registry, extensions });
		await registry.dispose(); // a half-loaded candidate is never published
		return { errors: registry.loadErrors.map((item) => item.error.message) };
	}
	/** drain: stop leasing, wait for the last user, dispose, then prepare (for exclusive resources). */
	async swap(extensions, drain = false) {
		const old = this.current;
		if (drain && old) {
			this.current = undefined; // the gap: nothing to lease
			if (this.#users.get(old)) await new Promise((resolve) => this.#drained.set(old, resolve));
			await this.#dispose(old);
		}
		let next = await this.#prepare(extensions);
		const errors = next.errors ?? [];
		if (next.errors && drain && old) next = await this.#prepare(old.extensions); // re-run: a new instance
		if (next.errors) return { errors, current: this.current?.gen };
		this.current = next;
		if (old && !drain && !this.#users.get(old)) await this.#dispose(old);
		return { errors, current: next.gen };
	}
	lease() {
		const snapshot = this.current;
		if (!snapshot) throw new Error("no generation to lease");
		this.#users.set(snapshot, (this.#users.get(snapshot) ?? 0) + 1);
		let open = true;
		const release = async () => {
			if (!open) return; // a second release is a no-op
			open = false;
			const left = this.#users.get(snapshot) - 1;
			if (left > 0) return void this.#users.set(snapshot, left);
			this.#users.delete(snapshot);
			const resume = this.#drained.get(snapshot);
			this.#drained.delete(snapshot);
			if (resume) resume();
			else if (snapshot !== this.current) await this.#dispose(snapshot);
		};
		return { snapshot, release };
	}
	async #dispose(snapshot) {
		await snapshot.registry.dispose();
		this.disposed.push(snapshot.gen);
	}
}
const label = (snapshot) => snapshot.registry.service(key)?.label;

test("1 idle swap disposes the old generation at once; a failed candidate leaves the current one", async () => {
	const host = new Host();
	await host.swap([search("v1")]);
	const first = host.current;
	assert.deepEqual(await host.swap([search("v2")]), { errors: [], current: 2 });
	assert.deepEqual([host.disposed, label(host.current), label(first)], [[1], "v2", undefined]);
	assert.throws(() => apis.v1.service(key), { code: "stale_extension" }, "late callback of gen 1");
	// Failure path: load() resolves with a partial registry ("other" loaded); the host must check loadErrors.
	const other = { name: "other", factory: () => {} };
	assert.deepEqual(await host.swap([other, search("v3", { fail: true })]), { errors: ["v3 failed"], current: 2 });
	assert.equal(label(host.current), "v2");
	await host.current.registry.dispose();
});

test("2 in-flight swap: two generations coexist until the last user of the old one leaves", async () => {
	const host = new Host();
	await host.swap([search("v1")]);
	const [a, b] = [host.lease(), host.lease()];
	await host.swap([search("v2")]);
	const c = host.lease();
	assert.deepEqual([label(a.snapshot), label(c.snapshot), host.disposed], ["v1", "v2", []]);
	assert.equal(apis.v1.service(key).label, "v1", "the old generation is fully alive meanwhile");
	await a.release();
	await a.release(); // must not count twice
	assert.deepEqual(host.disposed, [], "b still runs on gen 1");
	await b.release();
	assert.deepEqual([host.disposed, label(b.snapshot)], [[1], undefined]);
	assert.throws(() => apis.v1.service(key), { code: "stale_extension" });
	let ran = false;
	assert.throws(() => apis.v1.onDispose(() => (ran = true)), { code: "stale_extension" });
	assert.equal(ran, true, "a late resource is released at once (G2)");
	await c.release();
	assert.deepEqual([host.disposed, label(host.current)], [[1], "v2"], "the current generation stays");
	await host.current.registry.dispose();
});

test("3 cancel a candidate mid-setup: dispose() releases what it took; the setup ends stale", async () => {
	let open;
	const gate = new Promise((resolve) => (open = resolve));
	const candidate = new ExtensionRegistry(); // load() takes no signal and returns no handle before it ends
	const adding = candidate.add([search("v9", { port: 90, gate })]);
	assert.equal(ports.get(90), "v9");
	await candidate.dispose(); // the host's cancel
	assert.equal(ports.has(90), false, "released while the setup still waits");
	open();
	const { errors } = await adding;
	assert.deepEqual(
		errors.map((item) => item.error.code),
		["stale_extension"],
	);
	assert.equal(candidate.service(key), undefined);
});

test("4 exclusive resource: overlap conflicts; drain then swap frees it but opens a gap", async () => {
	const host = new Host();
	await host.swap([search("v1", { port: 80 })]);
	const run = host.lease();
	// Failure path: an overlapping candidate cannot bind what the live generation holds.
	assert.deepEqual(await host.swap([search("v2", { port: 80 })]), { errors: ["port 80 held by v1"], current: 1 });
	assert.equal(ports.get(80), "v1", "the refused candidate released nothing of v1");
	const swapping = host.swap([search("v2", { port: 80 })], true);
	await tick();
	assert.throws(() => host.lease(), /no generation/, "draining: new work waits or fails");
	assert.equal(label(run.snapshot), "v1", "the in-flight run keeps its generation");
	await run.release(); // the last user out lets the swap go on
	assert.deepEqual(await swapping, { errors: [], current: 2 });
	assert.deepEqual([host.disposed, ports.get(80)], [[1], "v2"]);
	// Failure path: drained, the candidate fails after binding; its cleanup frees the port, the old definitions re-run.
	const restored = await host.swap([search("v3", { port: 80, fail: true })], true);
	assert.deepEqual(restored, { errors: ["v3 failed"], current: 3 });
	assert.deepEqual([label(host.current), ports.get(80), host.disposed], ["v2", "v2", [1, 2]]);
	await host.current.registry.dispose();
	assert.equal(ports.has(80), false);
});

test("5 real cleanup failures: reported, not thrown; a hung cleanup starves the rest and wedges unload", async () => {
	const order = [];
	const registry = await ExtensionRegistry.load([
		{ name: "first", factory: (api) => api.onDispose(() => order.push("first")) },
		{
			name: "a",
			factory: (api) => {
				api.onDispose(() => order.push("a1"));
				api.onDispose(() => {
					throw new Error("EBUSY");
				}, "socket");
			},
		},
	]);
	await registry.dispose(); // resolves
	assert.deepEqual(order, ["a1", "first"], "the failed one is not retried; the rest still run");
	assert.deepEqual(
		registry.unhandledErrors.map((item) => item.event),
		["extension_dispose"],
	);
	assert.match(registry.unhandledErrors[0].error.message, /"a" failed to release "socket"; it stays unreleased: EBUSY/);
	// Failure path: cleanups are awaited one by one, with no deadline.
	const hang = { name: "hang", factory: (api) => api.onDispose(() => new Promise(() => {}), "drain") };
	const held = await ExtensionRegistry.load([search("v1", { port: 70 }), hang]);
	assert.equal(await settles(held.dispose()), false, "dispose() never settles");
	assert.equal(ports.get(70), "v1", "an earlier-loaded resource is never released");
	const inPlace = await ExtensionRegistry.load([hang, { name: "next", factory: () => {} }]);
	assert.equal(await settles(inPlace.unload("hang")), false);
	const { errors } = await inPlace.add([{ name: "late", factory: () => {} }]);
	assert.deepEqual(
		errors.map((item) => item.error.code),
		["busy"],
		"every later write is refused",
	);
	// A new generation is not blocked by the old registry, only by the resource it still holds.
	const next = await ExtensionRegistry.load([search("v2", { port: 70 })]);
	assert.match(next.loadErrors[0].error.message, /port 70 held by v1/);
});
