// P127: whole sessions under made-up faults — connections that break, stall or refuse, disks that
// fail, users who abort, programs that die — on a virtual clock, every choice made by a seed. What must
// hold all the time is in test-fixtures/simulation/simulate.ts. These seeds run with the tests;
// `node scripts/simulate-faults.mjs` runs as many as there is time for, and `--seed N` replays one.
import assert from "node:assert/strict";
import { it } from "node:test";
import { simulateMany } from "../../../test-fixtures/simulation/batch.ts";
import { simulate } from "../../../test-fixtures/simulation/simulate.ts";

it("sessions under faults keep what they were told and stop when they should", { timeout: 120_000 }, async () => {
	const { failures, counts } = await simulateMany({ from: 1, count: 200 }, 2);
	assert.deepEqual(failures, [], "replay one with: node scripts/simulate-faults.mjs --seed <seed>");
	// A simulation that stopped doing something would pass too.
	for (const what of [
		"reply",
		"reply error",
		"reply aborted",
		"tool",
		"steer",
		"followUp",
		"compact",
		"crash",
		"move",
		"model",
	])
		assert.ok((counts[what] ?? 0) > 0, `no session had: ${what}`);
});

it("the same seed goes the same way", async () => {
	for (const seed of [3, 25, 47]) assert.deepEqual(await simulate({ seed }), await simulate({ seed }));
});
