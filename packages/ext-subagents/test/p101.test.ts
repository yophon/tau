import assert from "node:assert/strict";
import { test } from "node:test";
import { ExtensionRegistry } from "@yophon/tau-kernel";
import { createSubagentsExtension, SUBAGENT_STOP, subagentLifecycle } from "../src/index.ts";

test("P101: the subagent stop service and lifecycle are scoped to one installation", async () => {
	const registry = await ExtensionRegistry.load([]);
	assert.equal(registry.service(SUBAGENT_STOP), undefined);
	const install = async () => {
		assert.deepEqual((await registry.add([{ name: "sub", factory: createSubagentsExtension({}) }])).errors, []);
	};
	await install();
	const old = registry.service(SUBAGENT_STOP);
	const lifecycle = subagentLifecycle(registry.events);
	assert.ok(old);
	assert.ok(lifecycle);
	assert.equal(old("unknown", "model"), undefined);
	await registry.unload("sub");
	assert.equal(registry.service(SUBAGENT_STOP), undefined);
	assert.equal(subagentLifecycle(registry.events), undefined);
	await install();
	assert.throws(() => old("unknown", "user"), { code: "stale_extension" });
	assert.notEqual(registry.service(SUBAGENT_STOP), old);
	assert.notEqual(subagentLifecycle(registry.events), lifecycle);
	await registry.dispose();
});
