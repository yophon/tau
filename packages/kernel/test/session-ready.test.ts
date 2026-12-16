// ReadonlySessionManager.ready() (P121): the session id once the agent loaded its session, never an
// empty string, also for the private in-memory session of an agent built without one, whose
// getSessionId() stays empty until the first write.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, ExtensionRegistry, InMemorySessionStore, type SessionEntry, SessionRecorder } from "../src/index.ts";
import { scriptedTransport } from "../src/testing.ts";

const randomBytes = (n: number) => new Uint8Array(n).map(() => Math.floor(Math.random() * 256));
const storeWithId = (id: string) =>
	new InMemorySessionStore({ id, cwd: "/", timestamp: new Date(0).toISOString() }, randomBytes);

describe("sessionManager.ready()", () => {
	it("the host's session: resolves with its id; getSessionId() is empty until the load", async () => {
		const registry = await ExtensionRegistry.load([]);
		const store = storeWithId("session-a");
		const agent = new Agent({
			model: { id: "m" },
			transport: scriptedTransport([]),
			extensions: registry,
			session: SessionRecorder.attach(store, null),
		});
		const manager = agent.extensionContext().sessionManager!;
		assert.equal(manager.getSessionId(), "");
		assert.deepEqual(await manager.ready(), { id: "session-a" });
		assert.equal(manager.getSessionId(), "session-a");
	});

	it("an agent without a session: a non-empty id at once, the same one its first write shows", async () => {
		const agent = new Agent({ model: { id: "m" }, transport: scriptedTransport(["hi"]) });
		const manager = agent.sessionManager();
		const { id } = await manager.ready();
		assert.notEqual(id, "");
		await agent.flush();
		assert.equal(manager.getSessionId(), "", "getSessionId() is unchanged: empty until the first write");
		for await (const _ of agent.prompt("hello"));
		assert.equal(manager.getSessionId(), id);
		assert.deepEqual(await manager.ready(), { id });
	});

	it("a load that failed is tried again, and rejects while it keeps failing", async () => {
		let failing = true;
		class FlakyStore extends InMemorySessionStore {
			override async getEntries(): Promise<SessionEntry[]> {
				if (failing) throw new Error("read failed");
				return super.getEntries();
			}
		}
		const store = new FlakyStore({ id: "session-b", cwd: "/", timestamp: new Date(0).toISOString() }, randomBytes);
		const agent = new Agent({
			model: { id: "m" },
			transport: scriptedTransport([]),
			session: SessionRecorder.attach(store, null),
		});
		await assert.rejects(agent.sessionManager().ready(), /read failed/);
		failing = false;
		assert.deepEqual(await agent.sessionManager().ready(), { id: "session-b" });
	});

	it("a store that reports no id: rejects with no_session", async () => {
		const agent = new Agent({
			model: { id: "m" },
			transport: scriptedTransport([]),
			session: SessionRecorder.attach(storeWithId(""), null),
		});
		await assert.rejects(agent.sessionManager().ready(), { code: "no_session" });
	});
});
