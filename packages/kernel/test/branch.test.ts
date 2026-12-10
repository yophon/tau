import assert from "node:assert/strict";
import { test } from "node:test";
// P74: pi's branch summary straight from ext-compaction's branch.ts (its index merges event
// declarations, which do not apply in a program rooted at the kernel's sources).
import { BRANCH_SUMMARY_PREAMBLE, generateBranchSummary } from "../../ext-compaction/src/branch.ts";
import { completeOver } from "../../providers/src/index.ts";
import { InMemorySessionRepo } from "../../sessions/src/index.ts";
import { Agent, type AgentEvent } from "../src/agent.ts";
import { SessionError, TauError } from "../src/errors.ts";
import { type Extension, ExtensionRegistry, type SessionTreeEvent, type TreePreparation } from "../src/extensions.ts";
import { type AgentMessage, type AssistantMessage, emptyUsage, messageText } from "../src/messages.ts";
import { type BranchSummarizer, collectEntriesForBranchSummary } from "../src/navigation.ts";
import type { PlatformResponse } from "../src/platform.ts";
import { InMemorySessionStore, type SessionEntry, SessionRecorder } from "../src/session.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, seededRandomBytes, textTurn } from "./helpers.ts";

const TS = "2026-01-01T00:00:00.000Z";

function userMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function assistantMessage(content: AssistantMessage["content"]): AgentMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "test",
		model: "test",
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 2,
	};
}

function messageEntry(id: string, parentId: string | null, message: AgentMessage): SessionEntry {
	return { type: "message", id, parentId, timestamp: TS, message };
}

/**
 * Hand-built forked tree:
 *   u1 ── a1 ─┬─ u2 ── a2   (branch A, old leaf)
 *             └─ u3         (branch B, target)
 */
async function forkedTreeStore(): Promise<InMemorySessionStore> {
	const store = new InMemorySessionStore({ id: "s", cwd: "/", timestamp: TS }, seededRandomBytes());
	await store.appendEntry(messageEntry("u1", null, userMessage("q1")));
	await store.appendEntry(messageEntry("a1", "u1", assistantMessage([{ type: "text", text: "a1" }])));
	await store.appendEntry(messageEntry("u2", "a1", userMessage("q2")));
	await store.appendEntry(messageEntry("a2", "u2", assistantMessage([{ type: "text", text: "a2" }])));
	await store.appendEntry(messageEntry("u3", "a1", userMessage("q3")));
	return store;
}

test("collectEntriesForBranchSummary: deepest common ancestor across forks, ancestor jumps, null leaf", async () => {
	const store = await forkedTreeStore();

	// Old leaf on branch A, target on branch B: abandoned = branch A below a1.
	const across = await collectEntriesForBranchSummary(store, "a2", "u3");
	assert.equal(across.commonAncestorId, "a1");
	assert.deepEqual(
		across.entries.map((entry) => entry.id),
		["u2", "a2"],
	);

	// Jumping straight back to an ancestor abandons the same tail.
	const toAncestor = await collectEntriesForBranchSummary(store, "a2", "a1");
	assert.equal(toAncestor.commonAncestorId, "a1");
	assert.deepEqual(
		toAncestor.entries.map((entry) => entry.id),
		["u2", "a2"],
	);

	// No previous leaf: nothing to summarize.
	assert.deepEqual(await collectEntriesForBranchSummary(store, null, "u1"), {
		entries: [],
		commonAncestorId: null,
	});
});

// ---------------------------------------------------------------------------
// Agent.navigateTo integration on a fake platform.

/** pi's branch summary over the agent's transport (what ext-compaction's summarizer runs, minus retries and hooks). */
function piSummarizer(agent: Agent): BranchSummarizer {
	return async (request) => {
		const generated = await generateBranchSummary(completeOver(agent.transport, request.signal), [...request.entries], {
			...(request.customInstructions !== undefined ? { customInstructions: request.customInstructions } : {}),
			...(request.replaceInstructions !== undefined ? { replaceInstructions: request.replaceInstructions } : {}),
			contextWindow: agent.modelInfo.contextWindow,
			reserveTokens: 16_384,
		});
		return {
			summary: generated.summary,
			details: { readFiles: generated.readFiles, modifiedFiles: generated.modifiedFiles },
			...(generated.usage ? { usage: generated.usage } : {}),
		};
	};
}
// ---------------------------------------------------------------------------

async function drain(events: AsyncGenerator<AgentEvent>): Promise<void> {
	for await (const event of events) void event;
}

/** Agent with a recorded two-turn conversation: entries [u1, a1, u2, a2]. */
async function twoTurnAgent(
	extraResponses: PlatformResponse[],
	extensionList: Extension[] = [],
): Promise<{ agent: Agent; store: InMemorySessionStore; requests: unknown[] }> {
	const requests: unknown[] = [];
	const platform = fakePlatform(
		[makeSseResponse(textTurn("answer one")), makeSseResponse(textTurn("answer two")), ...extraResponses],
		requests,
	);
	const repo = new InMemorySessionRepo(platform, "/test");
	const store = (await repo.create()) as InMemorySessionStore;
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "http://mock/v1", apiKey: "k", model: "m" },
			platform,
			session: await SessionRecorder.open(store),
			extensions: extensionList.length > 0 ? await ExtensionRegistry.load(extensionList) : undefined,
		}),
	);
	await drain(agent.prompt("q1"));
	await drain(agent.prompt("q2"));
	return { agent, store, requests };
}

test("navigateTo: summarizes the abandoned branch, records the entry at the new position, rebuilds context", async () => {
	const treeEvents: SessionTreeEvent[] = [];
	const preparations: TreePreparation[] = [];
	const spy: Extension = (api) => {
		api.on("session_before_tree", (event) => {
			preparations.push(event.preparation);
		});
		api.on("session_tree", (event) => {
			treeEvents.push(event);
		});
	};
	const { agent, store, requests } = await twoTurnAgent(
		[makeSseResponse(textTurn("SUMMARY-TEXT")), makeSseResponse(textTurn("answer three"))],
		[spy],
	);
	const [, a1, u2, a2] = await store.getEntries();

	const result = await agent.navigateTo(a1.id, { summarizer: piSummarizer(agent) });
	assert.deepEqual(result, { cancelled: false });

	// The summarization request serializes the abandoned branch with pi's prompt.
	const summaryRequest = requests[2] as { messages: { content: string }[] };
	const summaryPrompt = summaryRequest.messages.at(-1)?.content ?? "";
	assert.match(summaryPrompt, /\[User\]: q2/);
	assert.match(summaryPrompt, /summary of this conversation branch/);

	// branch_summary entry hangs at the new position and points back at the old leaf.
	const entries = await store.getEntries();
	const branchEntry = entries.at(-1);
	assert.equal(branchEntry?.type, "branch_summary");
	if (branchEntry?.type !== "branch_summary") return;
	assert.equal(branchEntry.parentId, a1.id);
	assert.equal(branchEntry.fromId, a2.id);
	assert.ok(branchEntry.summary.startsWith(BRANCH_SUMMARY_PREAMBLE));
	assert.match(branchEntry.summary, /SUMMARY-TEXT/);
	assert.notEqual(branchEntry.fromHook, true);

	// Context = target path + branchSummary message.
	assert.deepEqual(
		agent.messages.map((message) => message.role),
		["user", "assistant", "branchSummary"],
	);

	// Events: preparation described the navigation; session_tree carried the entry.
	assert.equal(preparations.length, 1);
	assert.equal(preparations[0].targetId, a1.id);
	assert.equal(preparations[0].oldLeafId, a2.id);
	assert.equal(preparations[0].commonAncestorId, a1.id);
	assert.deepEqual(
		preparations[0].entriesToSummarize.map((entry) => entry.id),
		[u2.id, a2.id],
	);
	assert.deepEqual(treeEvents, [
		{
			type: "session_tree",
			newLeafId: branchEntry.id,
			oldLeafId: a2.id,
			summaryEntry: branchEntry,
			fromExtension: false,
		},
	]);

	// The next prompt continues from the new position; the old branch stays in the tree.
	await drain(agent.prompt("q3"));
	assert.ok((await store.getEntries()).some((entry) => entry.id === u2.id));
	assert.deepEqual(
		agent.messages.map((message) => message.role),
		["user", "assistant", "branchSummary", "user", "assistant"],
	);
	assert.equal(messageText(agent.messages.at(-1) as AgentMessage), "answer three");
});

test("navigateTo: session_before_tree cancel blocks navigation entirely", async () => {
	const cancel: Extension = (api) => {
		api.on("session_before_tree", () => ({ cancel: true }));
	};
	const { agent, store, requests } = await twoTurnAgent([], [cancel]);
	const [, a1, , a2] = await store.getEntries();
	const requestsBefore = requests.length;

	assert.deepEqual(await agent.navigateTo(a1.id), { cancelled: true });
	assert.equal(await store.getLeafId(), a2.id);
	assert.equal((await store.getEntries()).length, 4);
	assert.equal(requests.length, requestsBefore);
});

test("navigateTo: extension-provided summary skips generation and marks fromHook", async () => {
	const treeEvents: SessionTreeEvent[] = [];
	const provide: Extension = (api) => {
		api.on("session_before_tree", () => ({ summary: { summary: "EXT-SUM", details: { n: 1 } } }));
		api.on("session_tree", (event) => {
			treeEvents.push(event);
		});
	};
	const { agent, store, requests } = await twoTurnAgent([], [provide]);
	const [, a1] = await store.getEntries();
	const requestsBefore = requests.length;

	assert.deepEqual(await agent.navigateTo(a1.id), { cancelled: false });
	assert.equal(requests.length, requestsBefore);
	const branchEntry = (await store.getEntries()).at(-1);
	assert.equal(branchEntry?.type, "branch_summary");
	if (branchEntry?.type !== "branch_summary") return;
	assert.equal(branchEntry.summary, "EXT-SUM");
	assert.deepEqual(branchEntry.details, { n: 1 });
	assert.equal(branchEntry.fromHook, true);
	assert.equal(treeEvents[0]?.fromExtension, true);
	assert.equal(messageText(agent.messages.at(-1) as AgentMessage), "EXT-SUM");
});

test("navigateTo: summarize false moves the leaf without a summary", async () => {
	const { agent, store, requests } = await twoTurnAgent([]);
	const [, a1] = await store.getEntries();
	const requestsBefore = requests.length;

	assert.deepEqual(await agent.navigateTo(a1.id, { summarize: false }), { cancelled: false });
	assert.equal(requests.length, requestsBefore);
	assert.equal(await store.getLeafId(), a1.id);
	assert.ok(!(await store.getEntries()).some((entry) => entry.type === "branch_summary"));
	assert.deepEqual(
		agent.messages.map((message) => message.role),
		["user", "assistant"],
	);
});

test("navigateTo: a user message goes back to the editor; the leaf moves to its parent (pi, P38c)", async () => {
	const { agent, store } = await twoTurnAgent([]);
	const [u1, a1, u2] = await store.getEntries();

	assert.deepEqual(await agent.navigateTo(u2.id, { summarize: false }), { cancelled: false, editorText: "q2" });
	assert.equal(await store.getLeafId(), a1.id);
	assert.deepEqual(
		agent.messages.map((message) => message.role),
		["user", "assistant"],
	);
	// The first message's parent is the root: an empty conversation, the text back in the editor.
	assert.deepEqual(await agent.navigateTo(u1.id, { summarize: false }), { cancelled: false, editorText: "q1" });
	assert.equal(await store.getLeafId(), null);
	assert.equal(agent.messages.length, 0);
});

test("navigateTo: guards — unknown entry (also without a host session), current leaf no-op, busy agent", async () => {
	// P22: an agent without a host session logs to a private in-memory store, so
	// navigateTo works there too and only rejects entries that do not exist.
	const noSession = new Agent(
		withCompat({
			config: { baseUrl: "http://mock/v1", apiKey: "k", model: "m" },
			platform: fakePlatform([]),
		}),
	);
	await assert.rejects(
		() => noSession.navigateTo("x"),
		(error: unknown) => error instanceof SessionError && error.code === "not_found",
	);

	const { agent, store } = await twoTurnAgent([makeSseResponse(textTurn("busy turn"))]);
	await assert.rejects(
		() => agent.navigateTo("missing"),
		(error: unknown) => error instanceof SessionError && error.code === "not_found",
	);

	const leafId = await store.getLeafId();
	assert.ok(leafId);
	const entriesBefore = (await store.getEntries()).length;
	assert.deepEqual(await agent.navigateTo(leafId), { cancelled: false });
	assert.equal((await store.getEntries()).length, entriesBefore);

	// While a prompt is being consumed the agent refuses to navigate.
	const events = agent.prompt("q3");
	await events.next();
	await assert.rejects(
		() => agent.navigateTo(leafId === "x" ? "y" : "u-any"),
		(error: unknown) => error instanceof TauError && error.code === "busy",
	);
	await drain(events);
});
