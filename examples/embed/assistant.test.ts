// Testing a host without an API key: the real assistant, with a scripted model in place of the
// endpoint and a scripted user at the terminal.
// Run: node --test examples/embed/assistant.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { defaultPlatform, messageText } from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { createAssistant } from "./assistant.ts";
import { type Key, scriptedTerminal } from "./terminal.ts";

// #region test-setup
/** The assistant over a scripted model. `replies` answer the requests in order; `keys` answer the approval questions. */
async function start(t: TestContext, replies: ScriptedReply[], keys: Key[] = []) {
	const dataDir = mkdtempSync(join(tmpdir(), "tau-example-test-"));
	let screen = "";
	const terminal = scriptedTerminal((text) => {
		screen += text;
	});
	terminal.type(...keys);
	const transport = scriptedTransport(replies);
	const assistant = await createAssistant({
		model: "scripted",
		transport,
		platform: defaultPlatform(),
		dataDir,
		terminal,
		// Retries wait for real: keep the test fast.
		retryDelayMs: 1,
	});
	t.after(async () => {
		await assistant.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	return { assistant, transport, screen: () => screen };
}
// #endregion

// #region test-approval
test("a declined delete leaves the note and tells the model why", async (t) => {
	const { assistant, transport } = await start(
		t,
		[{ toolCalls: [{ name: "delete_note", arguments: { id: "n2" } }] }, "I left the note alone."],
		["n"],
	);

	const outcome = await assistant.ask("Delete the dentist note.");

	assert.deepEqual(outcome, { status: "answered" });
	assert.ok(assistant.notes.all().some((note) => note.id === "n2"));
	// `requests` is what the model was sent. The second request ends with the result of the call.
	const result = transport.requests[1].messages.at(-1);
	assert.ok(result?.role === "toolResult" && result.isError);
	assert.match(messageText(result), /approval declined/);
	// Every scripted reply was asked for: the host made no more and no fewer requests than expected.
	assert.equal(transport.remaining, 0);
});
// #endregion

// #region test-retry
test("a rate-limited request is retried and the question is answered", async (t) => {
	const { assistant, transport, screen } = await start(t, [
		{ error: "HTTP 429: rate limit exceeded" },
		"You have four notes.",
	]);

	const outcome = await assistant.ask("How many notes do I have?");

	assert.deepEqual(outcome, { status: "answered" });
	assert.equal(transport.requests.length, 2);
	assert.match(screen(), /\[retry 1\/3\] HTTP 429/);
	assert.match(screen(), /You have four notes\./);
});
// #endregion
