import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentMessage,
	type AssistantMessage,
	emptyUsage,
	InMemorySessionStore,
	SessionRecorder,
} from "../src/index.ts";
import { fakePlatform, seededRandomBytes } from "./helpers.ts";

function fixture() {
	const store = new InMemorySessionStore({ id: "s", cwd: "/", timestamp: "2026-12-12T00:00:00Z" }, seededRandomBytes());
	const session = SessionRecorder.attach(store, null);
	const calls: AssistantMessage = {
		role: "assistant",
		content: ["one", "two"].map((id) => ({ type: "toolCall", id, name: "action", arguments: {} })),
		api: "x",
		provider: "x",
		model: "m",
		usage: emptyUsage(),
		stopReason: "toolUse",
		timestamp: 1,
	};
	let request: readonly AgentMessage[] = [];
	const open = () =>
		new Agent({
			model: { id: "m" },
			platform: fakePlatform([]),
			session,
			transport: async function* (r) {
				request = r.messages;
				yield { type: "response_end", message: { ...calls, content: [], stopReason: "stop" } };
			},
		});
	return {
		session,
		store,
		calls,
		open,
		results: () => request.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : [])),
	};
}
async function drain(events: AsyncIterable<unknown>) {
	for await (const _e of events) {
		/* consume */
	}
}
test("P85: cyclic in-memory paths fail without hanging the reader", async () => {
	const f = fixture();
	await f.store.appendEntry({
		id: "a",
		parentId: "a",
		timestamp: "2026-12-12T00:00:00Z",
		type: "message",
		message: f.calls,
	});
	await assert.rejects(f.store.getPathToRoot("a"), /Cycle/);
});

test("P85: partial repair failure is retryable, with no duplicated result", async () => {
	const f = fixture();
	await f.session.recordMessage(f.calls);
	const original = f.store.appendEntry.bind(f.store);
	f.store.appendEntry = async (entry) => {
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "two")
			throw new Error("storage unavailable");
		await original(entry);
	};
	const agent = f.open();
	await agent.flush();
	assert.equal((await f.store.getEntries()).length, 1);
	await assert.rejects(drain(agent.prompt("next")), /storage unavailable/);
	assert.equal(agent.isIdle, true);
	assert.deepEqual(f.results(), []);
	f.store.appendEntry = original;
	await drain(agent.resume());
	assert.deepEqual(f.results(), ["one", "two"]);
});
for (const reason of ["error", "aborted"] as const) {
	test(`P85: skip ${reason} replies`, async () => {
		const f = fixture();
		await f.session.recordMessage({ ...f.calls, stopReason: reason });
		await drain(f.open().prompt("next"));
		assert.deepEqual(f.results(), []);
	});
}
test("P85: recovery is local to the selected branch", async () => {
	const f = fixture();
	const old = await f.session.recordMessage(f.calls);
	await f.session.moveTo(null);
	const agent = f.open();
	await drain(agent.prompt("unrelated"));
	assert.deepEqual(f.results(), []);
	await agent.moveLeaf(() => ({ leafId: old.id }));
	await drain(agent.resume());
	assert.deepEqual(f.results(), ["one", "two"]);
});
