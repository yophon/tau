// P105 review experiment E2 (process boundary). Run: node --test scripts/review/bridge.test.mjs
// HOST MODEL only (no kernel import), read against ../tau-ref-hermes-p103/hermes_cli/plugin_host.py:
// a host per profile, a generation per process because ids restart at 1, replies matched by id.
// The plugin side is this file again in a node:worker_threads Worker: frames cross a real
// asynchronous port by structured clone, and the only work done is fixed string transforms.
// NOT A SANDBOX: a Worker shares the process and all of Node (B1). Cancelling frees the caller only.
import assert from "node:assert/strict";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

function pluginSide() {
	let cancels = 0;
	const waiting = []; // capability calls this side made; a call's id is its position + 1
	const held = []; // work kept back until the host's "release" frame
	// `origin`: the host request being served (hermes wire). `claim`: an identity the frame asserts.
	const cap = (name, text, origin, claim) =>
		new Promise((resolve) => {
			parentPort.postMessage({ id: waiting.push(resolve), method: "cap", name, text, origin, ...claim });
		});
	const tools = {
		shout: async (text, id) => `${await cap("upper", text, id)}!`,
		forge: (text, id) => cap("reverse", text, id, { tenant: "B" }),
		after: (text, id) => new Promise((resolve) => held.push(resolve)).then(() => cap("upper", text, id)),
		seen: () => `cancels=${cancels}`,
		ambient: async () => `${process.pid}:${typeof (await import("node:fs")).writeFileSync}`,
	};
	parentPort.on("message", async (frame) => {
		if (frame.method === "cancel") cancels++;
		else if (frame.method === "release") for (const go of held.splice(0)) go();
		else if (frame.method !== "invoke") waiting[frame.id - 1](frame.error ? `refused:${frame.error}` : frame.result);
		else parentPort.postMessage({ id: frame.id, result: await tools[frame.tool](frame.text, frame.id) });
	});
}

const CAPS = { upper: (text) => text.toUpperCase(), reverse: (text) => [...text].reverse().join("") };
const until = async (done, deadline = Date.now() + 5000) => {
	while (!done() && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
};

/** `trustFrame` is the counterexample host: it routes by what a frame claims and by bare request id. */
class Host {
	trustFrame = false;
	tenants = new Map();
	workers = [];
	dropped = [];
	/** Start or restart a tenant's plugin side: a new Worker is a new generation, ids restart at 1. */
	start(tenant, grants) {
		const old = this.tenants.get(tenant);
		for (const call of old?.pending.values() ?? []) call.reject(new Error("unavailable")); // Channel._close
		const worker = new Worker(new URL(import.meta.url));
		const slot = { tenant, grants: new Set(grants), pending: new Map(), nextId: 1, worker };
		worker.on("message", (frame) => this.#receive(slot, frame));
		this.workers.push(worker);
		this.tenants.set(tenant, slot);
		return slot;
	}
	/** `slot` is the caller's ref: one made for an earlier generation is refused before anything is sent. */
	invoke(slot, tool, text, signal) {
		if (slot !== this.tenants.get(slot.tenant)) return Promise.reject(new Error("stale_generation"));
		return new Promise((resolve, reject) => {
			const id = slot.nextId++;
			slot.pending.set(id, { resolve, reject });
			signal?.addEventListener("abort", () => {
				if (!slot.pending.delete(id)) return;
				slot.worker.postMessage({ method: "cancel", id });
				reject(new Error("aborted"));
			});
			slot.worker.postMessage({ id, method: "invoke", tool, text });
		});
	}
	#receive(from, frame) {
		// Strict: identity is the port the frame arrived on. Counterexample: the frame's claim, current slot.
		const slot = this.trustFrame ? this.tenants.get(frame.tenant ?? from.tenant) : from;
		if (slot !== this.tenants.get(slot.tenant)) {
			this.dropped.push(`stale_generation:${frame.method ?? "reply"}`);
			if (frame.method === "cap") from.worker.postMessage({ id: frame.id, error: "stale_generation" });
		} else if (frame.method === "cap") {
			// Checked when the frame arrives, so a grant revoked or a call cancelled meanwhile refuses it.
			let error;
			if (!slot.pending.has(frame.origin)) error = "origin_gone";
			else if (!slot.grants.has(frame.name)) error = "not_granted";
			if (error) this.dropped.push(`${error}:${frame.name}`);
			from.worker.postMessage({ id: frame.id, ...(error ? { error } : { result: CAPS[frame.name](frame.text) }) });
		} else if (slot.pending.has(frame.id)) {
			slot.pending.get(frame.id).resolve(frame.result);
			slot.pending.delete(frame.id);
		} else this.dropped.push("late_reply");
	}
}
const withHost = async (trustFrame, script) => {
	const host = Object.assign(new Host(), { trustFrame });
	const guard = new Promise((_, reject) => setTimeout(reject, 10_000, new Error("timed out")).unref());
	try {
		return await Promise.race([script(host), guard]);
	} finally {
		await Promise.all(host.workers.map((worker) => worker.terminate()));
	}
};

if (!isMainThread) pluginSide();
const { test } = isMainThread ? await import("node:test") : { test() {} };

test("B1 grant and revoke are checked when the capability frame arrives, not when the call left", async () => {
	await withHost(false, async (host) => {
		const a = host.start("A", ["upper"]);
		assert.equal(await host.invoke(a, "shout", "tau"), "TAU!");
		const leaving = host.invoke(a, "shout", "tau"); // on the port already ...
		a.grants.delete("upper"); // ... and revoked before the plugin's capability frame comes back
		assert.equal(await leaving, "refused:not_granted!");
		assert.equal(await host.invoke(a, "ambient", ""), `${process.pid}:function`, "same pid, whole node:fs");
	});
});

test("B2 tenants: identity is the port a frame arrived on; a host that trusts the frame's claim leaks", async () => {
	const script = async (host) => {
		const a = host.start("A", ["upper"]);
		const b = host.start("B", ["upper", "reverse"]);
		const busy = host.invoke(b, "after", "b"); // B's request 1 is in flight
		const forged = await host.invoke(a, "forge", "abc"); // A's request 1 claims { tenant: "B" } for `reverse`
		b.worker.postMessage({ method: "release" });
		return [forged, await busy, host.dropped];
	};
	assert.deepEqual(await withHost(false, script), ["refused:not_granted", "B", ["not_granted:reverse"]]);
	// Counterexample: A used B's grant under B's in-flight request, and nothing was reported.
	assert.deepEqual(await withHost(true, script), ["cba", "B", []]);
});

test("B3 generations: ids restart at 1; the replaced side's late frames are dropped, else they answer the new call", async () => {
	const script = async (host) => {
		const old = host.start("A", ["upper"]);
		const lost = host.invoke(old, "after", "old"); // generation 1, request 1: calls `upper` once released
		const next = host.start("A", ["upper"]); // restart; the old worker is still alive
		await assert.rejects(lost, /unavailable/);
		await assert.rejects(host.invoke(old, "seen", ""), /stale_generation/);
		const fresh = host.invoke(next, "after", "new"); // generation 2, request 1 again
		old.worker.postMessage({ method: "release" });
		await until(() => host.dropped.length === 2 || next.pending.size === 0);
		next.worker.postMessage({ method: "release" });
		const answer = await fresh;
		await until(() => host.dropped.length === 2);
		return [answer, host.dropped];
	};
	assert.deepEqual(await withHost(false, script), ["NEW", ["stale_generation:cap", "stale_generation:reply"]]);
	// Counterexample: generation 1 used the grant under generation 2's request 1 and answered it; the
	// new side's own capability call and answer were then the ones refused and dropped.
	assert.deepEqual(await withHost(true, script), ["OLD", ["origin_gone:upper", "late_reply"]]);
});

test("B4 cancel frees the caller at once; the late capability call and late reply are refused, not re-targeted", async () => {
	await withHost(false, async (host) => {
		const a = host.start("A", ["upper"]);
		const abort = new AbortController();
		const cancelled = host.invoke(a, "after", "x", abort.signal);
		abort.abort();
		await assert.rejects(cancelled, /aborted/);
		assert.equal(a.pending.size, 0, "nothing waits on the host");
		a.worker.postMessage({ method: "release" }); // the plugin side ignored the cancel and finishes anyway
		await until(() => host.dropped.length === 2);
		assert.deepEqual(host.dropped, ["origin_gone:upper", "late_reply"]);
		assert.equal(await host.invoke(a, "seen", ""), "cancels=1", "cooperative: the frame crossed, the work went on");
	});
});
