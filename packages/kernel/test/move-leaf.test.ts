// P78 (D78): the kernel keeps only the mechanism under /tree — Agent.moveLeaf moves the session's
// leaf inside the agent's operation lock, with the branch_summary and the label a plan asks for.
// Which entry a selection leads to, the summaries, the editor text and the tree events are
// @yophon/tau-sessions' createTreeNavigation (packages/sessions/test/navigation.test.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, type AgentEvent } from "../src/agent.ts";
import { TauError } from "../src/errors.ts";
import { type ExtensionAPI, ExtensionRegistry } from "../src/extensions.ts";
import { type AssistantMessage, emptyUsage, messageText } from "../src/messages.ts";
import { InMemorySessionStore, type SessionEntry, SessionRecorder } from "../src/session.ts";
import type { ChatStreamEvent, ChatTransport } from "../src/transport.ts";
import { seededRandomBytes } from "./helpers.ts";

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "x",
		provider: "x",
		model: "m",
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 1,
	};
}

/** Answers "one", "two", … in turn. */
function scripted(): ChatTransport {
	let call = 0;
	return () =>
		(async function* (): AsyncGenerator<ChatStreamEvent> {
			call++;
			yield { type: "response_end", message: reply(`answer ${call}`) };
		})();
}

async function drain(run: AsyncGenerator<AgentEvent>): Promise<void> {
	for await (const _event of run) {
		// drain
	}
}

/** An agent with two turns recorded: entries [u1, a1, u2, a2]. */
async function twoTurns() {
	const store = new InMemorySessionStore(
		{ id: "s", cwd: "/", timestamp: "2026-12-11T00:00:00.000Z" },
		seededRandomBytes(),
	);
	let api!: ExtensionAPI;
	const registry = await ExtensionRegistry.load([
		(extensionApi) => {
			api = extensionApi;
		},
	]);
	const agent = new Agent({
		model: { id: "m" },
		transport: scripted(),
		session: await SessionRecorder.open(store),
		extensions: registry,
	});
	await drain(agent.prompt("q1"));
	await drain(agent.prompt("q2"));
	const [u1, a1, u2, a2] = await store.getEntries();
	return { agent, store, api, u1, a1, u2, a2 };
}

const roles = (agent: Agent) => agent.messages.map((message) => message.role);

describe("P78: Agent.moveLeaf", () => {
	it("the plan sees the leaf under the lock with pending writes flushed", async () => {
		const { agent, store, api, a2 } = await twoTurns();
		api.appendEntry("note", { n: 1 });
		let seen: string | null | undefined;
		let entriesSeen = 0;
		const result = await agent.moveLeaf(async ({ oldLeafId, store: log }) => {
			seen = oldLeafId;
			entriesSeen = (await log.getEntries()).length;
			return undefined;
		});
		const note = (await store.getEntries()).find((entry) => entry.type === "custom");
		assert.ok(note && note.parentId === a2.id);
		assert.equal(seen, note.id, "the appended entry is the leaf the plan sees");
		assert.equal(entriesSeen, 5);
		assert.deepEqual(result, { moved: false, oldLeafId: note.id, newLeafId: note.id });
	});

	it("while the plan runs prompt() is busy and an extension's message lands on the new path", async () => {
		const { agent, store, api, a1 } = await twoTurns();
		let busy: unknown;
		await agent.moveLeaf(async () => {
			busy = await drain(agent.prompt("no")).catch((error: unknown) => error);
			api.sendMessage({ customType: "during", content: "held", display: true });
			return { leafId: a1.id };
		});
		assert.ok(busy instanceof TauError && busy.code === "busy");
		await agent.flush();
		const held = (await store.getEntries()).find((entry) => entry.type === "custom_message");
		assert.ok(held, "the message was written");
		assert.equal(held.parentId, a1.id, "on the new path, not the abandoned one");
		assert.equal(await store.getLeafId(), held.id);
	});

	it("an abort before the move writes nothing and leaves the leaf", async () => {
		const { agent, store, a1, a2 } = await twoTurns();
		const controller = new AbortController();
		const before = (await store.getEntries()).length;
		const result = await agent.moveLeaf(
			() => {
				controller.abort();
				return { leafId: a1.id, branchSummary: { summary: "never" } };
			},
			{ signal: controller.signal },
		);
		assert.deepEqual(result, { moved: false, oldLeafId: a2.id, newLeafId: a2.id });
		assert.equal(await store.getLeafId(), a2.id);
		assert.equal((await store.getEntries()).length, before);
		// agent.abort() cancels a plan waiting too.
		const pending = agent.moveLeaf(async ({ signal }) => {
			await new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined)));
			return { leafId: a1.id };
		});
		agent.abort();
		assert.equal((await pending).moved, false);
		assert.equal(await store.getLeafId(), a2.id);
	});

	it("writes the branch_summary at the new position; the label goes on it, or on entryId", async () => {
		const { agent, store, a1, a2, u1 } = await twoTurns();
		const result = await agent.moveLeaf(() => ({
			leafId: a1.id,
			branchSummary: { summary: "LEFT BEHIND", details: { n: 1 }, fromHook: true },
			label: { text: "here" },
		}));
		const summary = result.summaryEntry as SessionEntry;
		assert.ok(summary.type === "branch_summary");
		assert.equal(summary.parentId, a1.id);
		assert.equal(summary.fromId, a2.id);
		assert.equal(summary.fromHook, true);
		assert.deepEqual(summary.details, { n: 1 });
		const labels = (await store.getEntries()).filter((entry) => entry.type === "label");
		assert.deepEqual(
			labels.map((entry) => entry.type === "label" && [entry.targetId, entry.label]),
			[[summary.id, "here"]],
		);
		// The leaf is where the move's writes left it (the label entry, as navigateTo's session_tree had it).
		assert.deepEqual(
			{ moved: result.moved, oldLeafId: result.oldLeafId, newLeafId: result.newLeafId },
			{ moved: true, oldLeafId: a2.id, newLeafId: labels[0]?.id },
		);
		// The conversation is rebuilt from the new path.
		assert.deepEqual(roles(agent), ["user", "assistant", "branchSummary"]);
		assert.equal(messageText(agent.messages.at(-1) as AssistantMessage), "LEFT BEHIND");

		// Without a summary a label names its entry; the leaf may go before the first entry.
		const back = await agent.moveLeaf(() => ({ leafId: null, label: { text: "start", entryId: u1.id } }));
		const last = (await store.getEntries()).at(-1);
		assert.ok(last?.type === "label" && last.targetId === u1.id && last.label === "start" && last.parentId === null);
		assert.deepEqual(back, { moved: true, oldLeafId: labels[0]?.id, newLeafId: last.id });
		assert.deepEqual(roles(agent), []);
		await drain(agent.prompt("again"));
		assert.deepEqual(roles(agent), ["user", "assistant"]);
	});

	it("a plan that throws fails the move and releases the agent; undefined writes nothing", async () => {
		const { agent, store, a2 } = await twoTurns();
		const before = (await store.getEntries()).length;
		await assert.rejects(
			agent.moveLeaf(() => {
				throw new Error("plan failed");
			}),
			/plan failed/,
		);
		assert.deepEqual(await agent.moveLeaf(() => undefined), { moved: false, oldLeafId: a2.id, newLeafId: a2.id });
		assert.equal((await store.getEntries()).length, before);
		await drain(agent.prompt("still usable"));
		assert.equal(agent.messages.length, 6);
	});
});
