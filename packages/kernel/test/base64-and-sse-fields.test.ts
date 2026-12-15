// P43 (pi 1.2): base64 decoding, SSE ids and retry. (P78: sendUserMessage's expandPromptTemplates is
// @yophon/tau-host-ext's runCommandText, tested in packages/host-ext/test/commands.test.ts.)
// Tool result images (normalized before they are logged) are @yophon/tau-tools' since P77a
// (packages/tools/test/tool-result-images.test.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeBase64, encodeBase64 } from "../src/base64.ts";
import { SseParser } from "../src/sse.ts";

test("decodeBase64 inverts encodeBase64, skips padding and whitespace, reads the URL-safe alphabet", () => {
	for (let length = 0; length < 64; length++) {
		const bytes = Uint8Array.from({ length }, (_, i) => (i * 53 + length) & 255);
		assert.deepEqual(decodeBase64(encodeBase64(bytes)), bytes);
	}
	assert.deepEqual(decodeBase64("aGVs\nbG8=\r\n"), new TextEncoder().encode("hello"));
	assert.deepEqual(decodeBase64("-_8"), Uint8Array.from([251, 255]));
	assert.throws(() => decodeBase64("ab$d"), /Invalid base64 character at 2/);
});

test("SseParser reports ids (also of events without data) and valid retry fields", () => {
	const ids: string[] = [];
	const retries: number[] = [];
	const parser = new SseParser({ onId: (id) => ids.push(id), onRetry: (ms) => retries.push(ms) });
	const events = parser.push("id: a\nretry: 250\n\nid: b\ndata: x\n\nretry: soon\nid: bad\0id\ndata: y\n\n");
	assert.deepEqual(
		events.map((event) => event.data),
		["x", "y"],
	);
	assert.deepEqual(ids, ["a", "b"], "an id with NUL is ignored");
	assert.deepEqual(retries, [250]);
});
