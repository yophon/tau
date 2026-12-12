// The MCP output limit's truncation (P79, D79): truncateMiddle and limitToolText moved here from
// the kernel's tools.ts with their case (packages/kernel/test/tools.test.ts); the assertions are as
// they were.
import assert from "node:assert/strict";
import { test } from "node:test";
import { limitToolText, truncateMiddle } from "../src/index.ts";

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
