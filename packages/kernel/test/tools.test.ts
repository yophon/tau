import assert from "node:assert/strict";
import { test } from "node:test";
import { limitToolText, truncateMiddle, validateToolArgs } from "../src/tools.ts";

const bashSchema = {
	type: "object",
	properties: {
		command: { type: "string", description: "Command to execute" },
		timeoutSeconds: { type: "number" },
	},
	required: ["command"],
};

test("validateToolArgs: valid args pass; extra properties are permitted", () => {
	assert.deepEqual(validateToolArgs(bashSchema, { command: "ls" }), []);
	assert.deepEqual(validateToolArgs(bashSchema, { command: "ls", timeoutSeconds: 5 }), []);
	assert.deepEqual(validateToolArgs(bashSchema, { command: "ls", junk: true }), []);
	// integer satisfies "number"
	assert.deepEqual(validateToolArgs(bashSchema, { command: "ls", timeoutSeconds: 120 }), []);
});

test("validateToolArgs: missing required and wrong types are reported", () => {
	const missing = validateToolArgs(bashSchema, {});
	assert.equal(missing.length, 1);
	assert.match(missing[0], /missing required property "command"/);

	const wrongType = validateToolArgs(bashSchema, { command: 42 });
	assert.match(wrongType[0], /command: expected string, got integer/);

	const both = validateToolArgs(bashSchema, { timeoutSeconds: "soon" });
	assert.equal(both.length, 2); // missing command + wrong timeoutSeconds type
});

test("validateToolArgs: enum, items, nested objects, and type arrays", () => {
	const schema = {
		type: "object",
		properties: {
			mode: { type: "string", enum: ["fast", "slow"] },
			tags: { type: "array", items: { type: "string" } },
			options: {
				type: "object",
				properties: { depth: { type: "integer" } },
				required: ["depth"],
			},
			label: { type: ["string", "null"] },
		},
		required: ["mode"],
	};
	assert.deepEqual(
		validateToolArgs(schema, { mode: "fast", tags: ["a", "b"], options: { depth: 2 }, label: null }),
		[],
	);

	assert.match(validateToolArgs(schema, { mode: "turbo" })[0], /mode: must be one of "fast", "slow"/);
	assert.match(
		validateToolArgs(schema, { mode: "fast", tags: ["a", 1] })[0],
		/tags\[1\]: expected string, got integer/,
	);
	assert.match(
		validateToolArgs(schema, { mode: "fast", options: {} })[0],
		/options: missing required property "depth"/,
	);
	assert.match(validateToolArgs(schema, { mode: "fast", options: { depth: 1.5 } })[0], /depth: expected integer/);
	assert.match(validateToolArgs(schema, { mode: "fast", label: 3 })[0], /label: expected string \| null, got integer/);
});

test("validateToolArgs: schemas without recognized keywords accept anything", () => {
	assert.deepEqual(validateToolArgs({}, { anything: [1, 2, 3] }), []);
	assert.deepEqual(validateToolArgs({ description: "opaque" }, {}), []);
});

test("truncateMiddle keeps head and tail within the byte budget, at character boundaries (pi)", () => {
	assert.deepEqual(truncateMiddle("short", 100).truncated, false);
	const text = `${"a".repeat(30)}${"中".repeat(30)}${"z".repeat(30)}`;
	const result = truncateMiddle(text, 40);
	assert.equal(result.truncated, true);
	assert.match(result.content, /^a{20}…\d+ chars truncated…z{20}$/);
	assert.equal(result.removedChars, 90 - 40);
	const limited = limitToolText("x".repeat(30_000), 20 * 1024, () => "[where]");
	assert.match(limited, /^Warning: truncated output \(original token count: 7500\)\nTotal output lines: 1\n\n/);
	assert.ok(limited.endsWith("\n\n[where]"));
	assert.equal(
		limitToolText("small", 20 * 1024, () => "never"),
		"small",
	);
});
