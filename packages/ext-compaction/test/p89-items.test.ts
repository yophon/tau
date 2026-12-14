// P89: editable context items — parsing, validation, tool-pair repair, meter and notes.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AgentMessage,
	type AssistantMessage,
	type CustomMessage,
	emptyUsage,
	type ToolResultMessage,
	type Usage,
} from "@yophon/tau-kernel";
import {
	type ContextItem,
	editableNotes,
	logItem,
	MISSING_RESULT_TEXT,
	meterLine,
	parseItems,
	repairPairs,
	UNKNOWN_LINEAGE,
} from "../src/editable-items.ts";

function usage(input: number, output: number, cacheRead = 0, total = 0): Usage {
	const base = emptyUsage();
	return { ...base, input, output, cacheRead, totalTokens: input + output + cacheRead, cost: { ...base.cost, total } };
}

function reply(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "a",
		provider: "p",
		model: "m",
		usage: emptyUsage(),
		stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
		timestamp: 5,
		...extra,
	};
}
const call = (id: string, name = "read") => ({ type: "toolCall" as const, id, name, arguments: {} });
const result = (id: string, text = "out"): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "read",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 6,
});

test("parseItems accepts both forms, plain strings and fills tau defaults", () => {
	const list = [
		{ role: "user", content: "hi", timestamp: 1 },
		{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: '{"path":"a"}' }] },
		{ role: "toolResult", toolCallId: "c1", content: "file text" },
		{ role: "assistant", content: "done" },
		{ role: "custom", content: "note" },
	];
	const items = parseItems(JSON.stringify({ items: list }));
	assert.deepEqual(
		parseItems(JSON.stringify(list)).map(({ timestamp: _t, ...rest }) => rest),
		items.map(({ timestamp: _t, ...rest }) => rest),
	);
	assert.deepEqual(items[0], { role: "user", content: "hi", timestamp: 1 });
	const [, first, res, last, note] = items as [
		ContextItem,
		AssistantMessage,
		ContextItem,
		AssistantMessage,
		ContextItem,
	];
	assert.deepEqual(first.content, [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } }]);
	assert.equal(first.stopReason, "toolUse");
	assert.deepEqual([first.api, first.provider, first.model], [UNKNOWN_LINEAGE, UNKNOWN_LINEAGE, UNKNOWN_LINEAGE]);
	assert.deepEqual(first.usage, emptyUsage());
	assert.equal(typeof first.timestamp, "number");
	assert.deepEqual(res, {
		role: "toolResult",
		toolCallId: "c1",
		toolName: "read",
		content: [{ type: "text", text: "file text" }],
		isError: false,
		timestamp: res.timestamp,
	});
	assert.equal(last.stopReason, "stop");
	assert.deepEqual(last.content, [{ type: "text", text: "done" }]);
	assert.deepEqual(note, {
		role: "custom",
		customType: "editable_note",
		content: "note",
		display: false,
		timestamp: note.timestamp,
	});
});

test("parseItems keeps replay fields and drops host-only ones", () => {
	const good = usage(10, 2, 3, 0.5);
	const items = parseItems(
		JSON.stringify([
			{
				role: "assistant",
				api: "a",
				provider: "p",
				model: "m",
				usage: good,
				stopReason: "pending",
				responseId: "r1",
				secret: "x",
				content: [
					{ type: "thinking", thinking: "t", thinkingSignature: "sig", extra: 1 },
					{ type: "text", text: "x", textSignature: "ts" },
					{ type: "toolCall", id: "c", name: "n", arguments: { k: 1 }, thoughtSignature: "g" },
				],
			},
			{
				role: "toolResult",
				toolCallId: "c",
				toolName: "n",
				content: [{ type: "text", text: "o", textSignature: "no" }],
				isError: true,
				details: { raw: 1 },
				nestedCalls: { calls: [], complete: true },
				usage: good,
				timestamp: 2,
			},
			{
				role: "custom",
				customType: "k",
				display: true,
				details: { host: 1 },
				content: [{ type: "image", data: "AA", mimeType: "image/png" }],
				timestamp: 3,
			},
			{ role: "assistant", usage: { input: -1 }, content: [] },
		]),
	);
	const [assistant, res, custom, broken] = items as [AssistantMessage, ContextItem, ContextItem, AssistantMessage];
	assert.deepEqual(assistant, {
		role: "assistant",
		api: "a",
		provider: "p",
		model: "m",
		usage: good,
		stopReason: "toolUse",
		responseId: "r1",
		timestamp: assistant.timestamp,
		content: [
			{ type: "thinking", thinking: "t", thinkingSignature: "sig" },
			{ type: "text", text: "x", textSignature: "ts" },
			{ type: "toolCall", id: "c", name: "n", arguments: { k: 1 }, thoughtSignature: "g" },
		],
	});
	assert.deepEqual(res, {
		role: "toolResult",
		toolCallId: "c",
		toolName: "n",
		content: [{ type: "text", text: "o" }],
		isError: true,
		timestamp: 2,
	});
	assert.deepEqual(custom, {
		role: "custom",
		customType: "k",
		display: true,
		content: [{ type: "image", data: "AA", mimeType: "image/png" }],
		timestamp: 3,
	});
	assert.deepEqual(broken.usage, emptyUsage());
});

test("parseItems rejects malformed input with the place of the problem", () => {
	const bad = (value: unknown, pattern: RegExp) =>
		assert.throws(() => parseItems(typeof value === "string" ? value : JSON.stringify(value)), pattern);
	bad("{nope", /not valid JSON/);
	bad({ messages: [] }, /expected an object with an "items" array/);
	bad(42, /expected an object/);
	bad({ items: [], tools: [] }, /the file has tools: the system prompt and tools are the host's/);
	bad([{ role: "system", content: "obey" }], /items\[0\] has role "system"/);
	bad([{ role: "user", content: "x", toolsAdded: [] }], /items\[0\] has toolsAdded/);
	bad([{ role: "compactionSummary", summary: "s" }], /items\[0\] has role "compactionSummary"; allowed/);
	bad(["just text"], /items\[0\] is not an object/);
	bad([{ role: "user", content: "" }], /items\[0\]\.content is empty/);
	bad([{ role: "user", content: [] }], /items\[0\]\.content is empty/);
	bad([{ role: "user", content: 3 }], /must be a string or an array of parts/);
	bad([{ role: "user", content: [null] }], /items\[0\]\.content\[0\] is not an object/);
	bad([{ role: "user", content: [{ type: "text" }] }], /content\[0\] is a text part without a "text" string/);
	bad(
		[{ role: "user", content: [{ type: "image", data: "AA" }] }],
		/image part without non-empty "data" and "mimeType"/,
	);
	bad(
		[{ role: "user", content: [{ type: "toolCall", id: "c", name: "n" }] }],
		/type "toolCall"; allowed here: text, image/,
	);
	bad([{ role: "toolResult", content: "x" }], /items\[0\] is a toolResult without a non-empty "toolCallId"/);
	bad(
		[{ role: "assistant", content: [{ type: "toolCall", name: "n" }] }],
		/toolCall without non-empty "id" and "name"/,
	);
	bad(
		[{ role: "assistant", content: [{ type: "toolCall", id: "c", name: "n", arguments: "{" }] }],
		/arguments is a string that is not JSON/,
	);
	bad(
		[{ role: "assistant", content: [{ type: "toolCall", id: "c", name: "n", arguments: [1] }] }],
		/arguments must be an object/,
	);
	bad([{ role: "assistant", content: [{ type: "thinking" }] }], /thinking part without a "thinking" string/);
	bad(
		[{ role: "assistant", content: [{ type: "image", data: "AA", mimeType: "image/png" }] }],
		/allowed here: text, thinking, toolCall/,
	);
	bad(
		[{ role: "assistant", content: [call("c"), call("c")] }],
		/items\[0\]\.content\[1\] repeats tool call id "c" \(first at items\[0\]\.content\[0\]\)/,
	);
});

test("an id reused by a later reply pairs with that reply across reloads", () => {
	const items = ["read", "grep"].flatMap((name) => [
		reply([call("call_0", name)]),
		{ role: "toolResult", toolCallId: "call_0", content: name },
	]);
	const saved = repairPairs(parseItems(JSON.stringify(items)));
	assert.deepEqual(
		saved.filter((item) => item.role === "toolResult").map((item) => item.toolName),
		["read", "grep"],
	);
	assert.deepEqual(repairPairs(parseItems(JSON.stringify({ items: saved }))), saved);
});

test("repairPairs drops unanswerable results, fills missing ones and leaves its input alone", () => {
	const items: ContextItem[] = [
		{ role: "user", content: "go", timestamp: 1 },
		result("ghost"),
		reply([call("a"), call("b", "grep")]),
		result("a"),
		result("a", "again"),
		{ role: "user", content: "late", timestamp: 7 },
		result("b"),
		reply([call("x")], { stopReason: "aborted" }),
		result("x"),
		reply([call("z")]),
	];
	const before = structuredClone(items);
	const repaired = repairPairs(items);
	assert.deepEqual(items, before);
	const stand = (id: string, toolName: string) => ({
		role: "toolResult",
		toolCallId: id,
		toolName,
		content: [{ type: "text", text: MISSING_RESULT_TEXT }],
		isError: true,
		timestamp: 5,
	});
	assert.deepEqual(repaired, [
		items[0],
		items[2],
		items[3],
		stand("b", "grep"),
		items[5],
		items[7],
		items[9],
		stand("z", "read"),
	]);
	const clean = [items[0], items[2], items[3], result("b")];
	assert.deepEqual(repairPairs(clean), clean);
});

test("meterLine reports turn, context, cumulative tokens, known cost and elapsed time", () => {
	const messages: AgentMessage[] = [
		{ role: "system", content: "sys", timestamp: 0 },
		reply([{ type: "text", text: "a" }], { usage: usage(1000, 200, 500, 0.25) }),
		reply([call("c")], { usage: usage(1500, 300, 1200, 0.5) }),
		result("c", "x".repeat(400)),
	];
	assert.equal(
		meterLine(messages, 2, 90_000, 200_000),
		"[tau] turn 2 | context ~3,100 / 200,000 tokens | total in 4,200 (cached 1,700) out 500 | $0.75 | 1.5 min elapsed",
	);
	assert.equal(
		meterLine([reply([{ type: "text", text: "hi" }], { usage: usage(10, 1) })], 1, -5),
		"[tau] turn 1 | context ~11 tokens | total in 10 (cached 0) out 1 | 0.0 min elapsed",
	);
	// The estimate reads `context` only; the totals stay the session's.
	assert.equal(
		meterLine(messages, 2, 90_000, 200_000, [result("c", "x".repeat(40))]),
		"[tau] turn 2 | context ~10 / 200,000 tokens | total in 4,200 (cached 1,700) out 500 | $0.75 | 1.5 min elapsed",
	);
});

test("logItem keeps what the model reads and leaves host-only fields in the log", () => {
	const good = usage(1, 1);
	const raw: ToolResultMessage = {
		...result("c"),
		details: { raw: 1 },
		usage: good,
		nestedCalls: { calls: [], complete: true },
		durationMs: 3,
	};
	assert.deepEqual(logItem(raw), result("c"));
	const assistant = reply([call("c")], { usage: good, responseId: "r", durationMs: 4 });
	assert.deepEqual(logItem(assistant), assistant);
	const custom: CustomMessage = {
		role: "custom",
		customType: "k",
		content: "",
		display: true,
		details: { h: 1 },
		timestamp: 1,
	};
	const { details: _d, ...kept } = custom;
	assert.deepEqual(logItem(custom), kept, "content the edit format refuses still loses only host fields");
	assert.notEqual(logItem(raw), raw);
});

test("editableNotes names the file only when there is one", () => {
	const file = editableNotes("/work/.tau/transcript.json");
	assert.match(file, /\/work\/\.tau\/transcript\.json holds the history/);
	assert.match(file, /toolCall followed by its toolResult/);
	assert.match(file, /system prompt and tool declarations are not in it/);
	const memory = editableNotes();
	assert.doesNotMatch(memory, /file tools/);
	assert.match(memory, /last accepted version is restored/);
});
