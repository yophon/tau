import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { fixedTools } from "../../../test-fixtures/p111/tools.ts";
import { LoopHost } from "../../../test-fixtures/p112/host.ts";
import {
	type AgentEvent,
	type ChatTransport,
	emptyUsage,
	type ToolCall,
	type ToolResultMessage,
	textResult,
} from "../../kernel/src/index.ts";

function setup(t: TestContext, terminate = false) {
	const dir = mkdtempSync(join(tmpdir(), "tau-recovery-"));
	const file = join(dir, "run.db");
	const host = new LoopHost(file);
	const db = new DatabaseSync(file);
	t.after(() => {
		db.close();
		host.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const effects: string[] = [];
	const tools = fixedTools([
		{
			name: "write",
			description: "Record one value",
			parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
			async execute({ value }) {
				effects.push(String(value));
				return { ...textResult(String(value)), terminate };
			},
		},
	]);
	return { file, db, host, effects, tools };
}

function reply(...ids: string[]): ChatTransport {
	const calls: ToolCall[] = ids.map((id) => ({ type: "toolCall", id, name: "write", arguments: { value: id } }));
	return async function* () {
		yield {
			type: "response_end",
			message: {
				role: "assistant",
				api: "mock",
				provider: "mock",
				model: "m",
				timestamp: 1,
				usage: emptyUsage(),
				stopReason: calls.length ? "toolUse" : "stop",
				content: calls.length ? calls : [{ type: "text", text: "done" }],
			},
		};
	};
}

const finish = { model: "m", transport: reply() };
const invalid = { code: "invalid_state" };
async function drain(events: AsyncIterable<AgentEvent>) {
	for await (const _ of events) {
		/* drain */
	}
}

test("P112: rejected assistant write stops dispatch, resume uses the committed prompt once", async (t) => {
	const { host, db, tools, effects } = setup(t);
	db.exec(`CREATE TRIGGER fail BEFORE INSERT ON messages WHEN json_extract(NEW.body, '$.role') = 'assistant'
		BEGIN SELECT raise(ABORT, 'write failed'); END`);
	const seen: string[] = [];
	await assert.rejects(async () => {
		for await (const event of host.run({ model: "m", input: "go", tools, transport: reply("a") }))
			seen.push(event.type);
	}, /write failed/);
	assert.ok(!seen.includes("assistant_message"));
	assert.deepEqual(effects, []);
	assert.equal(host.read().last?.role, "user");
	db.exec("DROP TRIGGER fail");
	await assert.rejects(drain(host.run({ ...finish, input: "go" })), invalid);
	await drain(host.run({ ...finish, tools }));
	assert.deepEqual(
		host.read().history.map((m) => m.role),
		["system", "user", "assistant"],
	);
});

test("P112: interrupted parallel commit preserves its prefix and reconciles only missing calls in order", async (t) => {
	const { host, db, tools, effects } = setup(t);
	db.exec(`CREATE TRIGGER fail BEFORE INSERT ON messages WHEN json_extract(NEW.body, '$.toolCallId') = 'b'
		BEGIN SELECT raise(ABORT, 'result failed'); END`);
	await assert.rejects(
		drain(host.run({ model: "m", tools, input: "go", transport: reply("a", "b", "c") })),
		/result failed/,
	);
	db.exec("DROP TRIGGER fail");
	assert.deepEqual(effects.slice().sort(), ["a", "b", "c"]);
	const { version, pending, ended } = host.read();
	assert.equal(ended, false);
	assert.deepEqual(
		pending.map((c) => c.id),
		["b", "c"],
	);
	const result = (id: string): ToolResultMessage => ({
		role: "toolResult",
		toolName: "write",
		toolCallId: id,
		isError: false,
		timestamp: 2,
		content: [{ type: "text", text: id }],
	});
	assert.throws(() => host.reconcile(version, result("c")), invalid);
	assert.throws(() => host.reconcile(version, { ...result("b"), toolName: "other" }), invalid);
	host.reconcile(version, result("b"));
	assert.throws(() => host.reconcile(version, result("b")), invalid);
	assert.throws(() => host.reconcile(version, result("c")), invalid);
	await assert.rejects(drain(host.run(finish)), invalid);
	host.reconcile(version + 1, result("c"));
	await drain(host.run({ ...finish, tools }));
	assert.deepEqual(
		host
			.read()
			.history.filter((m) => m.role === "toolResult")
			.map((m) => m.toolCallId),
		["a", "b", "c"],
	);
	assert.equal(effects.length, 3);
});

test("P112: a competing connection cannot commit a stale reply or dispatch its tool", async (t) => {
	const { host, file, tools, effects } = setup(t);
	const other = new LoopHost(file);
	try {
		const transport: ChatTransport = async function* (request) {
			await drain(other.run({ ...finish, tools }));
			yield* reply("stale")(request);
		};
		await assert.rejects(drain(host.run({ model: "m", input: "go", tools, transport })), /Stale history/);
		assert.deepEqual(effects, []);
		assert.equal(host.read().last?.role, "assistant");
	} finally {
		other.close();
	}
});

for (const stop of ["early exit", "turn limit"]) {
	test(`P112: ${stop} after a tool result preserves it without agent_end`, async (t) => {
		const { host, tools, effects } = setup(t);
		const run = host.run({ model: "m", input: "go", tools, transport: reply("a"), maxTurns: 1 });
		if (stop === "early exit") {
			for await (const event of run) {
				if (event.type === "tool_start") {
					event.toolCall.id = "changed";
					await assert.rejects(drain(host.run(finish)), invalid);
				}
				if (event.type === "tool_result") break;
			}
		} else await assert.rejects(drain(run), { code: "max_turns" });
		assert.equal(host.read().last?.role, "toolResult");
		await drain(host.run({ ...finish, tools }));
		assert.deepEqual(effects, ["a"]);
		assert.deepEqual(host.read().pending, []);
	});
}

test("P112: duplicate call ids cannot enter the log or reach a tool", async (t) => {
	const { host, tools, effects } = setup(t);
	await assert.rejects(drain(host.run({ model: "m", input: "go", tools, transport: reply("a", "a") })), invalid);
	assert.deepEqual(effects, []);
	assert.equal(host.read().last?.role, "user");
});

test("P112: a terminating tool ends the run without leaking its end marker into the next prompt", async (t) => {
	const { host, file, tools, db } = setup(t, true);
	await drain(host.run({ model: "m", input: "go", tools, transport: reply("a"), maxTurns: 1 }));
	const reopened = new LoopHost(file);
	try {
		assert.equal(reopened.read().ended, true);
		await assert.rejects(drain(reopened.run(finish)), invalid);
		db.exec(`CREATE TRIGGER fail BEFORE INSERT ON messages WHEN json_extract(NEW.body, '$.role') = 'user'
			BEGIN SELECT raise(ABORT, 'prompt failed'); END`);
		await assert.rejects(drain(reopened.run({ ...finish, input: "next" })), /prompt failed/);
		db.exec("DROP TRIGGER fail");
		assert.equal(reopened.read().ended, true);
		await assert.rejects(drain(reopened.run(finish)), invalid);
		await drain(reopened.run({ ...finish, input: "next" }));
		assert.deepEqual(
			reopened.read().history.map((m) => m.role),
			["system", "user", "assistant", "toolResult", "system", "user", "assistant"],
		);
	} finally {
		reopened.close();
	}
});
