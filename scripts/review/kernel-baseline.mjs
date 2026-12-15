// P104. Synthetic in-memory transport following the P100 driver fixture.
import assert from "node:assert/strict";
import { cpus } from "node:os";
import { Agent, ExtensionRegistry, emptyUsage } from "@yophon/tau-kernel";

assert.ok(global.gc, "Run with node --expose-gc scripts/review/kernel-baseline.mjs");
const model = { id: "mock" };
function make(chunks = 1, extensions) {
	const transport = async function* () {
		for (let i = 0; i < chunks; i++) yield { type: "text_delta", delta: "x" };
		yield {
			type: "response_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "x".repeat(chunks) }],
				api: "mock",
				provider: "mock",
				model: model.id,
				usage: emptyUsage(),
				stopReason: "stop",
				timestamp: 1,
			},
		};
	};
	transport.api = transport.provider = "mock";
	return new Agent({ model, transport, extensions });
}
const repetitions = 7;
async function sample(name, count, work) {
	const values = [];
	for (let i = 0; i < repetitions; i++) {
		global.gc();
		const start = performance.now();
		const cleanup = await work();
		if (i >= 2) values.push(((performance.now() - start) * 1000) / count);
		await cleanup?.();
	}
	values.sort((a, b) => a - b);
	console.log(name, "us/unit median [min,max]", ...[values[2], values[0], values[4]].map((x) => x.toFixed(3)));
}
console.log(process.version, process.platform, cpus()[0].model);
for (const [concurrency, listeners] of [
	[1, 0],
	[32, 0],
	[1, 1],
]) {
	const registries = [];
	if (listeners) {
		for (let i = 0; i < repetitions; i++) {
			registries.push(await ExtensionRegistry.load([(api) => api.on("message_update", () => {})]));
		}
	}
	const n = 8192;
	await sample(`delta x${concurrency} hooks ${listeners}`, n, async () => {
		const registry = registries.pop();
		const agents = Array.from({ length: concurrency }, () => make(n / concurrency, registry));
		let received = 0;
		await Promise.all(
			agents.map(async (agent) => {
				for await (const event of agent.prompt("hi")) if (event.type === "text_delta") received++;
				assert.equal(agent.messages.length, 2);
			}),
		);
		assert.equal(received, n);
		return () => registry?.dispose();
	});
}
const bus = new ExtensionRegistry();
let calls = 0;
for (let i = 0; i < 8; i++) bus.events.on("x", () => calls++);
await sample("emit (8 handlers)", 100000, () => {
	calls = 0;
	for (let i = 0; i < 100000; i++) bus.events.emit("x", i);
	assert.equal(calls, 800000);
});
await bus.dispose();
for (const registry of [undefined, new ExtensionRegistry()]) {
	const history = make(1, registry);
	for (const n of [32, 1024]) {
		while (history.messages.length < n) await history.appendMessage({ role: "user", content: "x", timestamp: 1 });
		await sample(`nextRequest ${n} registry ${!!registry}`, 200, async () => {
			for (let i = 0; i < 200; i++) assert.equal((await history.nextRequest()).request.messages.length, n);
		});
		if (registry) continue;
		let sink;
		await sample(`host shallow copy ${n}`, 20000, () => {
			for (let i = 0; i < 20000; i++) sink = history.messages.slice();
			assert.equal(sink.length, n);
		});
	}
	await registry?.dispose();
}
const count = 500;
const definitions = [
	(api) => {
		api.events.on("probe", () => {});
	},
];
for (const withPlugin of [false, true]) {
	let live;
	const label = withPlugin ? "Agent+registry+one plugin" : "Agent";
	await sample(`${label} create`, count, async () => {
		live = [];
		for (let i = 0; i < count; i++) {
			const registry = withPlugin ? await ExtensionRegistry.load(definitions) : undefined;
			live.push({ registry, agent: make(1, registry) });
		}
		return async () => {
			if (withPlugin) for (const { registry } of live) await registry.dispose();
			live = [];
		};
	});
	live = [];
	global.gc();
	const before = process.memoryUsage().heapUsed;
	for (let i = 0; i < count; i++) {
		const registry = withPlugin ? await ExtensionRegistry.load(definitions) : undefined;
		live.push({ registry, agent: make(1, registry) });
	}
	global.gc();
	const held = process.memoryUsage().heapUsed;
	const start = performance.now();
	if (withPlugin) for (const { registry } of live) await registry.dispose();
	const stop = performance.now();
	live = [];
	global.gc();
	console.log(
		label,
		"bytes/live, residual bytes total, dispose us/registry",
		Math.round((held - before) / count),
		process.memoryUsage().heapUsed - before,
		withPlugin ? ((1000 * (stop - start)) / count).toFixed(2) : "n/a",
	);
}
