import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent } from "../src/agent.ts";
import { emptyUsage } from "../src/messages.ts";
import { InMemorySessionStore, restoreSession, SessionRecorder } from "../src/session.ts";
import { fakePlatform, seededRandomBytes } from "./helpers.ts";

const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });

function fixture() {
	const store = new InMemorySessionStore({ id: "s", cwd: "/", timestamp: "2026-12-12T00:00:00Z" }, seededRandomBytes());
	const session = SessionRecorder.attach(store, null);
	return { store, session };
}

describe("P82 session consistency", () => {
	it("parents entries to the target of an explicit leaf marker", async () => {
		const { session, store } = fixture();
		await assert.rejects(session.append({ type: "leaf", leafId: "missing" }), /not found/);
		assert.deepEqual(await store.getEntries(), []);
		const a = await session.recordMessage(user("a"));
		await session.recordMessage(user("old"));
		await session.append({ type: "leaf", leafId: a.id });
		assert.equal(session.currentLeafId, await store.getLeafId());
		const next = await session.recordMessage(user("b"));
		assert.equal(next.parentId, a.id);
		assert.deepEqual((await restoreSession(store)).messages, [user("a"), user("b")]);
	});

	it("does not repeat a committed write while storage reads still fail", async () => {
		const { store, session } = fixture();
		const agent = new Agent({
			model: { id: "m" },
			platform: fakePlatform([]),
			session,
			transport: () => {
				throw new Error("unexpected");
			},
		});
		await agent.flush();
		const get = store.getEntries.bind(store);
		store.getEntries = async () => {
			throw new Error("offline");
		};
		await assert.rejects(agent.appendMessage(user("a")), /offline/);
		await assert.rejects(agent.flush(), /offline/);
		await assert.rejects(agent.setSessionName("blocked"), /offline/);
		store.getEntries = get;
		await agent.flush();
		assert.equal((await get()).length, 1);
		assert.deepEqual(agent.messages, [user("a")]);
		await agent.appendMessage(user("b"));
		assert.deepEqual(agent.messages, [user("a"), user("b")]);
	});
	it("serializes concurrent writes, including a move with a summary", async () => {
		const { store, session } = fixture();
		const [a, b, c] = await Promise.all(["a", "b", "c"].map((text) => session.recordMessage(user(text))));
		assert.deepEqual([a.parentId, b.parentId, c.parentId], [null, a.id, b.id]);
		const [summary, d] = await Promise.all([
			session.moveTo(a.id, { summary: "old" }),
			session.recordMessage(user("d")),
		]);
		assert.ok(summary?.type === "branch_summary");
		assert.equal(summary.fromId, c.id);
		assert.equal(summary.parentId, a.id);
		assert.equal(d.parentId, summary.id);
		assert.equal(session.currentLeafId, await store.getLeafId());
		assert.deepEqual(
			(await store.getPathToRoot(c.id)).map((e) => e.id),
			[a.id, b.id, c.id],
		);
	});

	it("skips a failed write without poisoning later writes", async () => {
		const { store, session } = fixture();
		const append = store.appendEntry.bind(store);
		store.appendEntry = async (entry) => {
			if (entry.type === "custom") throw new Error("full");
			await append(entry);
		};
		const a = session.recordMessage(user("a"));
		const failed = assert.rejects(session.appendCustom("fail", 1), /full/);
		const b = session.recordMessage(user("b"));
		await failed;
		assert.equal((await b).parentId, (await a).id);
		assert.deepEqual((await restoreSession(store)).messages, [user("a"), user("b")]);
	});

	for (const failure of ["branch_summary", "label"] as const) {
		it(`reflects committed navigation when ${failure} cannot be written`, async () => {
			const { store, session } = fixture();
			const first = await session.recordMessage(user("keep"));
			await session.recordMessage(user("old"));
			const agent = new Agent({
				model: { id: "m" },
				platform: fakePlatform([]),
				transport: () => {
					throw new Error("unexpected");
				},
				session,
			});
			await agent.flush();
			const append = store.appendEntry.bind(store);
			store.appendEntry = async (entry) => {
				if (entry.type === failure) throw new Error("full");
				await append(entry);
			};
			await assert.rejects(
				agent.moveLeaf(() => ({ leafId: first.id, branchSummary: { summary: "S" }, label: { text: "L" } })),
				/full/,
			);
			assert.deepEqual(agent.messages, (await restoreSession(store)).messages);
			assert.equal(agent.sessionManager().getLeafId(), await store.getLeafId());
			assert.equal(agent.isIdle, true);
			const parent = await store.getLeafId();
			await agent.appendMessage(user("new"));
			assert.equal((await store.getEntries()).at(-1)?.parentId, parent);
			assert.deepEqual(agent.messages, (await restoreSession(store)).messages);
		});
	}

	it("recovers a committed compaction after a transient projection read failure", async () => {
		const { store, session } = fixture();
		await session.recordMessage(user("old"));
		const kept = await session.recordMessage(user("keep"));
		const agent = new Agent({
			model: { id: "m" },
			platform: fakePlatform([]),
			transport: () => {
				throw new Error("unexpected");
			},
			session,
		});
		await agent.flush();
		const get = store.getEntries.bind(store);
		store.getEntries = async () => {
			store.getEntries = get;
			throw new Error("read failed");
		};
		await assert.rejects(
			agent.appendCompaction({ summary: "S", firstKeptEntryId: kept.id, tokensBefore: 12 }),
			/read failed/,
		);
		await agent.flush();
		assert.deepEqual(agent.messages, (await restoreSession(store)).messages);
		assert.equal((await store.getEntries()).filter((e) => e.type === "compaction").length, 1);
	});

	it("never requeues committed input when a refresh fails mid-batch", async () => {
		const { store, session } = fixture();
		const append = store.appendEntry.bind(store);
		store.appendEntry = async (entry) => {
			await append(entry);
			if (entry.type === "message" && entry.message.role === "user" && entry.message.content === "B") {
				const get = store.getEntries.bind(store);
				store.getEntries = async () => {
					store.getEntries = get;
					throw new Error("projection failed");
				};
			}
		};
		const agent: Agent = new Agent({
			model: { id: "m" },
			platform: fakePlatform([]),
			session,
			followUpMode: "all",
			transport: async function* () {
				await agent.followUp("B");
				await agent.followUp("C");
				yield {
					type: "response_end",
					message: {
						role: "assistant",
						content: [],
						api: "x",
						provider: "x",
						model: "m",
						usage: emptyUsage(),
						stopReason: "stop",
						timestamp: 1,
					},
				};
			},
		});
		await assert.rejects(async () => {
			for await (const _event of agent.prompt("A")) {
				/* drain */
			}
		}, /projection failed/);
		assert.deepEqual(
			agent.clearQueue().followUp.map((m) => m.content),
			["C"],
		);
		await agent.flush();
		assert.deepEqual(agent.messages, (await restoreSession(store)).messages);
	});
});
