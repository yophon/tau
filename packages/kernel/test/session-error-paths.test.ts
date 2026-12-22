// P124: a store that fails or is slow for a moment leaves the session view whole, and nothing it lost unsaid.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentOptions,
	combineUsage,
	defaultPlatform,
	type ExtensionAPI,
	ExtensionRegistry,
	emptyUsage,
	InMemorySessionStore,
	restoreSession,
	type SessionMetadata,
	SessionRecorder,
	type UserMessage,
} from "../src/index.ts";
import { assistantMessage, type ScriptedReply, scriptedTransport } from "../src/testing.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const user = (content: string): UserMessage => ({ role: "user", content, timestamp: 1 });

function open(metadata: Partial<SessionMetadata> = {}) {
	const store = new InMemorySessionStore(
		{ id: "s", cwd: "/", timestamp: "2026-12-22T00:00:00Z", ...metadata },
		defaultPlatform().randomBytes,
	);
	return { store, session: SessionRecorder.attach(store, null) };
}

const agentOn = (session: SessionRecorder, replies: ScriptedReply[] = [], options: Partial<AgentOptions> = {}) => {
	const transport = scriptedTransport(replies);
	return { transport, agent: new Agent({ model: { id: "m" }, transport, session, ...options }) };
};

async function collect(run: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

const roles = (messages: readonly AgentMessage[]) =>
	messages.flatMap((message) => (message.role === "system" ? [] : [message.role]));

describe("the session view", () => {
	it("shows the branch as last read while a write is refreshing, or after its read failed", async () => {
		const { store, session } = open();
		await session.recordMessage(user("a"));
		const last = await session.recordMessage(user("b"));
		const { agent } = agentOn(session);
		await agent.flush();
		const view = agent.sessionManager();
		const shown = () => [view.getBranch().length, view.getLeafId(), view.getLeafEntry()?.id];
		const read = store.getEntries.bind(store);

		store.getEntries = async () => {
			await sleep(20);
			return read();
		};
		const naming = agent.setSessionName("n");
		await sleep(5);
		assert.deepEqual(shown(), [2, last.id, last.id]);
		await naming;
		assert.equal(view.getBranch().length, 3);

		const before = shown();
		store.getEntries = async () => {
			throw new Error("transient read");
		};
		await assert.rejects(agent.setSessionName("m"), /transient read/);
		assert.deepEqual(shown(), before);
		store.getEntries = read;
		await agent.flush();
		assert.equal(view.getBranch().length, 4);
	});

	it("a cleared session name does not bring the store's first name back", async () => {
		const { store, session } = open({ name: "original" });
		await session.append({ type: "session_info" });
		assert.equal((await store.getMetadata()).name, undefined);
	});

	it("usage sums keep the reasoning tokens", () => {
		const usage = { ...emptyUsage(), output: 100, reasoning: 80, totalTokens: 100 };
		assert.equal(combineUsage(usage, usage).reasoning, 160);
		assert.equal(combineUsage(emptyUsage(), usage).reasoning, 80);
		assert.ok(!("reasoning" in combineUsage(emptyUsage(), emptyUsage())));
	});
});

describe("an interrupted batch", () => {
	async function interrupted() {
		const { store, session } = open();
		await session.recordMessage(user("older"));
		const kept = await session.recordMessage(user("do it"));
		const call = await session.recordMessage(assistantMessage({ toolCalls: [{ name: "bash", id: "c1" }] }));
		return { store, session, kept, call };
	}

	it("still gets its results when the conversation was compacted meanwhile", async () => {
		const { session, kept } = await interrupted();
		const { agent, transport } = agentOn(session, ["ok"]);
		await agent.appendCompaction({ summary: "SUM", firstKeptEntryId: kept.id, tokensBefore: 1 });
		await collect(agent.prompt("next"));
		assert.deepEqual(roles(transport.requests[0]?.messages ?? []).slice(-4), [
			"user",
			"assistant",
			"toolResult",
			"user",
		]);
	});

	it("gets none behind a branch summary: a result there would follow a message, not its call", async () => {
		const { session, call } = await interrupted();
		const { agent, transport } = agentOn(session, ["ok"]);
		await agent.moveLeaf(() => ({ leafId: call.id, branchSummary: { summary: "BR" } }));
		await collect(agent.prompt("next"));
		assert.ok(!roles(transport.requests[0]?.messages ?? []).includes("toolResult"));
	});
});

describe("a store that fails for a moment", () => {
	it("the transcript check does not blame a write that lands while it reads", async () => {
		const { store, session } = open();
		const first = await session.recordMessage(user("old"));
		let edit: Promise<unknown> | undefined;
		const { agent } = agentOn(session, ["ok"], { verifyTranscript: true });
		await agent.flush();
		const path = store.getPathToRoot.bind(store);
		let reads = 0;
		store.getPathToRoot = async (leaf) => {
			const read = await path(leaf);
			// The check is the only one to read the path of a log that merely grew.
			if (reads++ === 0) {
				edit = agent.appendContextEdit(first.id, null);
				await Promise.race([edit, sleep(20)]);
			}
			return read;
		};
		await collect(agent.prompt("hi"));
		await edit;
		assert.ok(reads > 0);
	});

	it("a first load that failed and was then done does not fail the next prompt", async () => {
		const { store, session } = open();
		const read = store.getEntries.bind(store);
		store.getEntries = async () => {
			throw new Error("read failed");
		};
		const { agent } = agentOn(session, ["ok"]);
		await assert.rejects(agent.sessionManager().ready(), /read failed/);
		store.getEntries = read;
		await agent.sessionManager().ready();
		await collect(agent.prompt("hi"));
	});

	it("every background write that failed is heard of: the first from flush(), the others from the error sink", async () => {
		const { store, session } = open();
		let api: ExtensionAPI | undefined;
		const extensions = await ExtensionRegistry.load([
			(given) => {
				api = given;
			},
		]);
		const errors: string[] = [];
		extensions.setErrorSink(({ event, error }) => void errors.push(`${event}: ${error.message}`));
		const { agent } = agentOn(session, [], { extensions });
		await agent.flush();
		const append = store.appendEntry.bind(store);
		let failures = 2;
		store.appendEntry = async (entry) => {
			if (failures > 0) throw new Error(`disk full ${failures--}`);
			return append(entry);
		};
		for (const n of [1, 2, 3]) api?.appendEntry("e", n);
		await assert.rejects(agent.flush(), /disk full 2/);
		await agent.flush();
		assert.deepEqual(errors, ["session_write: disk full 1"]);
	});
});

describe("restoreSession", () => {
	it("reads the latest name given on any branch, as the agent does", async () => {
		const { store, session } = open();
		const first = await session.recordMessage(user("a"));
		await session.setName("named elsewhere");
		await session.recordMessage(user("b"));
		await session.moveTo(first.id);
		await session.recordMessage(user("c"));
		const restored = await restoreSession(store);
		assert.equal(restored.name, "named elsewhere");
		assert.deepEqual(
			restored.messages.map((message) => message.role === "user" && message.content),
			["a", "c"],
		);
		const { agent } = agentOn(session);
		await agent.flush();
		assert.equal(agent.sessionManager().getSessionName(), restored.name);
	});
});
