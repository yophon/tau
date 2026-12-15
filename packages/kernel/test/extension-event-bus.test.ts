// P36: the extension event bus (the tool parts of P36 moved to packages/tools/test/background-bash-and-images.test.ts, P68).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ExtensionRegistry } from "../src/index.ts";

describe("P36a: the extension event bus (pi pi.events)", () => {
	it("delivers to every subscriber, unsubscribes, and reports failing handlers", async () => {
		const seen: string[] = [];
		const errors: string[] = [];
		let off: (() => void) | undefined;
		const registry = await ExtensionRegistry.load([
			(api) => {
				off = api.events.on("jobs", (data) => seen.push(`a:${String(data)}`));
				api.events.on("jobs", () => {
					throw new Error("broken");
				});
			},
			(api) => {
				api.events.on("jobs", (data) => seen.push(`b:${String(data)}`));
				api.events.emit("jobs", 1);
			},
		]);
		registry.setErrorSink(({ event, error }) => errors.push(`${event}: ${error.message}`));
		registry.events.emit("jobs", 2);
		off?.();
		registry.events.emit("jobs", 3);
		assert.deepEqual(seen, ["a:1", "b:1", "a:2", "b:2", "b:3"]);
		assert.deepEqual(errors, ["events:jobs: broken", "events:jobs: broken"]);
	});
});
