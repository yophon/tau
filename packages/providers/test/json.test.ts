// P76: json.ts (pi v0.80.3 json-parse.ts) moved here from the kernel; its two cases moved with it from
// packages/kernel/test/resumed-tools-and-output.test.ts, assertions unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseJsonWithRepair, parseToolCallArguments, repairJson } from "../src/shared/json.ts";

test("`\\u` without four hex digits is a literal backslash, a real escape is kept (pi 1.3)", () => {
	assert.equal(repairJson('{"tex":"\\usepackage{x}"}'), '{"tex":"\\\\usepackage{x}"}');
	assert.deepEqual(parseJsonWithRepair('{"tex":"\\usepackage{x}"}'), { tex: "\\usepackage{x}" });
	assert.deepEqual(parseJsonWithRepair('{"e":"\\u00e9"}'), { e: "é" });
});

test("parseToolCallArguments reports text that is not a JSON object with what was sent", () => {
	assert.deepEqual(parseToolCallArguments(""), { arguments: {} });
	assert.deepEqual(parseToolCallArguments("  "), { arguments: {} });
	assert.deepEqual(parseToolCallArguments('{"a":1}'), { arguments: { a: 1 } });
	const array = parseToolCallArguments("[1,2]");
	assert.deepEqual(array.arguments, {});
	assert.equal(array.argumentsError, "Tool arguments must be a JSON object\n\nReceived arguments:\n[1,2]");
	const broken = parseToolCallArguments('{"path": "a.ts", ');
	assert.deepEqual(broken.arguments, {});
	assert.match(broken.argumentsError ?? "", /\n\nReceived arguments:\n\{"path": "a\.ts", $/);
});
