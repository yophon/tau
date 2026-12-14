import assert from "node:assert/strict";
import { test } from "node:test";
import { ExtensionRegistry } from "../src/index.ts";

test("P92: broken diagnostic sinks cannot interrupt tool observers or reject in the background", async () => {
	let seen = 0;
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("tool_execution_start", () => {
				throw new Error("first");
			});
			api.on("tool_execution_start", () => {
				seen++;
			});
		},
	]);
	const trigger = () =>
		registry.notifyToolExecutionStart({ toolCallId: "a", toolName: "read", args: {} }, { messages: [] });
	registry.setErrorSink(() => {
		throw new Error("bad sink");
	});
	await trigger();
	registry.setErrorSink(async () => {
		throw new Error("async sink");
	});
	await trigger();
	await Promise.resolve();
	assert.equal(seen, 2);
	assert.deepEqual(
		registry.unhandledErrors.map(({ error }) => error.message),
		["first", "first"],
	);
	registry.setErrorSink(undefined);
	for (let i = 0; i < 110; i++) await trigger();
	assert.equal(registry.unhandledErrors.length, 100);
	assert.equal(seen, 112);
});
