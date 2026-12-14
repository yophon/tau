import assert from "node:assert/strict";
import { test } from "node:test";
import { ExtensionRegistry } from "@yophon/tau-kernel";
import { compactionChannels, compactionEvents } from "../src/index.ts";

test("P101: compaction channels follow the published owner", async () => {
	const entry = { name: "compaction", factory: compactionEvents() };
	const registry = await ExtensionRegistry.load([entry]);
	const first = compactionChannels(registry.events);
	assert.ok(first?.compact);
	await registry.unload(entry.name);
	assert.equal(compactionChannels(registry.events), undefined);
	assert.deepEqual((await registry.add([entry])).errors, []);
	const second = compactionChannels(registry.events);
	assert.ok(second?.compact);
	assert.notEqual(second.compact, first.compact);
	await registry.dispose();
});
