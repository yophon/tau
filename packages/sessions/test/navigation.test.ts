// /tree's navigation (P78, D78: moved from the kernel's Agent.navigateTo with its tests —
// packages/kernel/test/branch.test.ts, P40d's tests from p40.test.ts and the summarizer's from
// compaction-data-layer.test.ts; assertions unchanged): createTreeNavigation().navigate over Agent.moveLeaf, its
// extension in the agent's registry for the tree events. P79 (D79): session_before_fork and
// session_before_switch too (the switch case from packages/kernel/test/retry-and-actions.test.ts).
import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
// P74: pi's branch summary straight from ext-compaction's branch.ts (its index merges event
// declarations, which do not apply in a program rooted at the kernel's sources).
import { BRANCH_SUMMARY_PREAMBLE, generateBranchSummary } from "../../ext-compaction/src/branch.ts";
import { NodeFileSystem } from "../../host-node/src/index.ts";
import { Agent, type AgentEvent } from "../../kernel/src/agent.ts";
import { SessionError, TauError } from "../../kernel/src/errors.ts";
import { type Extension, ExtensionRegistry } from "../../kernel/src/extensions.ts";
import { type AgentMessage, type AssistantMessage, emptyUsage, messageText } from "../../kernel/src/messages.ts";
import { defaultPlatform, type PlatformResponse } from "../../kernel/src/platform.ts";
import { InMemorySessionStore, restoreSession, type SessionEntry, SessionRecorder } from "../../kernel/src/session.ts";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, seededRandomBytes, textTurn } from "../../kernel/test/helpers.ts";
import { completeOver } from "../../providers/src/index.ts";
import { InMemorySessionRepo, JsonlSessionRepo } from "../src/index.ts";
import {
	type BranchSummarizer,
	collectEntriesForBranchSummary,
	createTreeNavigation,
	type NavigateOptions,
	type NavigateResult,
	type SessionTreeEvent,
	type TreeNavigation,
	type TreePreparation,
	treeNavigationOf,
} from "../src/navigation.ts";

/** Each agent's navigation; its extension is in the agent's registry. */
const navigations = new WeakMap<Agent, TreeNavigation>();

/** A registry with /tree's navigation first (it defines session_before_tree and session_tree). */
async function navigable(
	extensions: Extension[],
): Promise<{ registry: ExtensionRegistry; navigation: TreeNavigation }> {
	const navigation = createTreeNavigation();
	return { registry: await ExtensionRegistry.load([navigation.extension, ...extensions]), navigation };
}

/** What Agent.navigateTo did until P77b. */
function navigateTo(agent: Agent, entryId: string, options?: NavigateOptions): Promise<NavigateResult> {
	return (navigations.get(agent) ?? createTreeNavigation()).navigate(agent, entryId, options);
}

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
	const { registry, navigation } = await navigable(extensionList);
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "http://mock/v1", apiKey: "k", model: "m" },
			platform,
			session: await SessionRecorder.open(store),
			extensions: registry,
		}),
	);
	navigations.set(agent, navigation);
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

	const result = await navigateTo(agent, a1.id, { summarizer: piSummarizer(agent) });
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

	assert.deepEqual(await navigateTo(agent, a1.id), { cancelled: true });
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

	assert.deepEqual(await navigateTo(agent, a1.id), { cancelled: false });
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

	assert.deepEqual(await navigateTo(agent, a1.id, { summarize: false }), { cancelled: false });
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

	assert.deepEqual(await navigateTo(agent, u2.id, { summarize: false }), { cancelled: false, editorText: "q2" });
	assert.equal(await store.getLeafId(), a1.id);
	assert.deepEqual(
		agent.messages.map((message) => message.role),
		["user", "assistant"],
	);
	// The first message's parent is the root: an empty conversation, the text back in the editor.
	assert.deepEqual(await navigateTo(agent, u1.id, { summarize: false }), { cancelled: false, editorText: "q1" });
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
		() => navigateTo(noSession, "x"),
		(error: unknown) => error instanceof SessionError && error.code === "not_found",
	);

	const { agent, store } = await twoTurnAgent([makeSseResponse(textTurn("busy turn"))]);
	await assert.rejects(
		() => navigateTo(agent, "missing"),
		(error: unknown) => error instanceof SessionError && error.code === "not_found",
	);

	const leafId = await store.getLeafId();
	assert.ok(leafId);
	const entriesBefore = (await store.getEntries()).length;
	assert.deepEqual(await navigateTo(agent, leafId), { cancelled: false });
	assert.equal((await store.getEntries()).length, entriesBefore);

	// While a prompt is being consumed the agent refuses to navigate.
	const events = agent.prompt("q3");
	await events.next();
	await assert.rejects(
		() => navigateTo(agent, leafId === "x" ? "y" : "u-any"),
		(error: unknown) => error instanceof TauError && error.code === "busy",
	);
	await drain(events);
});

// --- P40d (moved from packages/kernel/test/powershell-permission-rules.test.ts) ---

async function drainPrompt(agent: Agent, input: string): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt(input)) events.push(event);
	return events;
}

describe("P40d: session_before_tree's summary choice and label (pi)", () => {
	async function branched(responses: PlatformResponse[], extensions: Extension[] = []) {
		const { mkdtempSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const dir = mkdtempSync(join(tmpdir(), "tau-p40-tree-"));
		const repo = new JsonlSessionRepo(new NodeFileSystem("/"), defaultPlatform(), dir, dir);
		const store = await repo.create();
		const requests: unknown[] = [];
		const loaded = await navigable(extensions);
		const agent = new Agent(
			withCompat({
				config: { baseUrl: "https://fake.test/v1", model: "m" },
				platform: fakePlatform(responses, requests),
				session: await SessionRecorder.open(store),
				extensions: loaded.registry,
			}),
		);
		navigations.set(agent, loaded.navigation);
		await drainPrompt(agent, "first question");
		await drainPrompt(agent, "second question");
		const entries = await store.getEntries();
		const firstUser = entries.find((entry) => entry.type === "message" && entry.message.role === "user");
		assert.ok(firstUser);
		return { agent, store, requests, target: firstUser.id };
	}

	it("the label goes on the summary entry; handlers see userWantsSummary and may change the label and prompt", async () => {
		const prepared: TreePreparation[] = [];
		const { agent, store, target } = await branched(
			[makeSseResponse(textTurn("one")), makeSseResponse(textTurn("two"))],
			[
				(api) => {
					api.on("session_before_tree", (event) => {
						prepared.push(event.preparation);
						return { label: "from hook", replaceInstructions: true };
					});
				},
			],
		);
		// P74: the summary comes from the caller's summarizer (ext-compaction's writes pi's prompt).
		const asked: Array<{ customInstructions?: string; replaceInstructions?: boolean }> = [];
		await navigateTo(agent, target, {
			summarize: true,
			customInstructions: "ONLY THIS PROMPT",
			label: "mine",
			summarizer: async (request) => {
				asked.push({
					customInstructions: request.customInstructions,
					replaceInstructions: request.replaceInstructions,
				});
				return { summary: "THE SUMMARY" };
			},
		});
		assert.equal(prepared[0]?.userWantsSummary, true);
		assert.equal(prepared[0]?.label, "mine");
		const entries = await store.getEntries();
		const summary = entries.find((entry) => entry.type === "branch_summary");
		assert.ok(summary);
		const label = entries.find((entry) => entry.type === "label");
		assert.ok(label?.type === "label");
		assert.equal(label.targetId, summary.id);
		assert.equal(label.label, "from hook");
		// replaceInstructions: the handler's choice reaches the summarizer with the custom text.
		assert.deepEqual(asked, [{ customInstructions: "ONLY THIS PROMPT", replaceInstructions: true }]);
	});

	it("without a summary the label goes on the target; userWantsSummary is false", async () => {
		const prepared: TreePreparation[] = [];
		const { agent, store, target } = await branched(
			[makeSseResponse(textTurn("one")), makeSseResponse(textTurn("two"))],
			[
				(api) => {
					api.on("session_before_tree", (event) => void prepared.push(event.preparation));
				},
			],
		);
		await navigateTo(agent, target, { summarize: false, label: "here" });
		assert.equal(prepared[0]?.userWantsSummary, false);
		const label = (await store.getEntries()).find((entry) => entry.type === "label");
		assert.ok(label?.type === "label");
		assert.equal(label.targetId, target);
	});
});

// --- P74 (moved from packages/kernel/test/compaction-data-layer.test.ts) ---

const config = { baseUrl: "https://fake.test/v1", model: "fake" };

describe("P74: navigateTo's summarizer", () => {
	async function twoTurns(extensions: Extension[] = []) {
		const loaded = await navigable(extensions);
		const agent = new Agent(
			withCompat({
				config,
				platform: fakePlatform([makeSseResponse(textTurn("one")), makeSseResponse(textTurn("two"))]),
				extensions: loaded.registry,
			}),
		);
		navigations.set(agent, loaded.navigation);
		await drain(agent.prompt("q1"));
		await drain(agent.prompt("q2"));
		const firstAnswer = agent.extensionContext().sessionManager?.getBranch()[1];
		assert.ok(firstAnswer);
		return { agent, target: firstAnswer.id };
	}

	it("gets the abandoned entries and the instructions; its summary becomes the branch_summary entry", async () => {
		const { agent, target } = await twoTurns();
		const asked: unknown[] = [];
		const result = await navigateTo(agent, target, {
			customInstructions: "focus",
			summarizer: async (request) => {
				asked.push({ types: request.entries.map((entry) => entry.type), instructions: request.customInstructions });
				return { summary: "BRANCH", details: { custom: true } };
			},
		});
		assert.deepEqual(result, { cancelled: false });
		assert.deepEqual(asked, [{ types: ["message", "message"], instructions: "focus" }]);
		const entry = agent.extensionContext().sessionManager?.getEntries().at(-1);
		assert.ok(entry?.type === "branch_summary" && entry.summary === "BRANCH" && entry.fromHook !== true);
	});

	it("a session_before_tree summary wins over the summarizer; an aborted summarizer cancels", async () => {
		const supplied: Extension = (api) => {
			api.on("session_before_tree", () => ({ summary: { summary: "FROM HOOK" } }));
		};
		const first = await twoTurns([supplied]);
		let called = false;
		await navigateTo(first.agent, first.target, {
			summarizer: async () => {
				called = true;
				return { summary: "unused" };
			},
		});
		assert.equal(called, false);
		const entry = first.agent.extensionContext().sessionManager?.getEntries().at(-1);
		assert.ok(entry?.type === "branch_summary" && entry.summary === "FROM HOOK" && entry.fromHook === true);

		const second = await twoTurns();
		const result = await navigateTo(second.agent, second.target, {
			summarizer: async () => {
				throw new TauError("aborted", "stopped");
			},
		});
		assert.deepEqual(result, { cancelled: true });
	});
});

// --- P78: a host without an editor or slash commands (Codex's test of the split) ---

describe("P78: a structured host uses the session tree fully", () => {
	it("navigate with its own target, and moveLeaf, reach any entry with summaries, labels and events", async () => {
		const events: string[] = [];
		const listener: Extension = (api) => {
			api.on("session_before_tree", (event) => {
				events.push(`before ${event.preparation.targetId} wants=${event.preparation.userWantsSummary}`);
			});
			api.on("session_tree", (event) => {
				events.push(`tree ${event.summaryEntry?.type ?? "none"} ${event.fromExtension}`);
			});
		};
		// No host extension points at all: the kernel registry with the navigation's extension only.
		const navigation = createTreeNavigation();
		const platform = fakePlatform([makeSseResponse(textTurn("answer one")), makeSseResponse(textTurn("answer two"))]);
		const store = (await new InMemorySessionRepo(platform, "/test").create()) as InMemorySessionStore;
		const agent = new Agent(
			withCompat({
				config: { baseUrl: "http://mock/v1", apiKey: "k", model: "m" },
				platform,
				session: await SessionRecorder.open(store),
				extensions: await ExtensionRegistry.load([navigation.extension, listener]),
			}),
		);
		await drain(agent.prompt("q1"));
		await drain(agent.prompt("q2"));
		const [u1, a1, u2] = await store.getEntries();
		const stay = (entry: SessionEntry) => ({ leafId: entry.id });

		// A user message itself (no editor: continue after it), with a summary and a label.
		const toUser = await navigation.navigate(agent, u2.id, {
			target: stay,
			label: "kept",
			summarizer: async () => ({ summary: "THE REST" }),
		});
		assert.deepEqual(toUser, { cancelled: false }, "no editorText: the target said where to go");
		const summary = (await store.getEntries()).find((entry) => entry.type === "branch_summary");
		assert.ok(summary?.type === "branch_summary" && summary.parentId === u2.id && summary.summary === "THE REST");
		const label = (await store.getEntries()).find((entry) => entry.type === "label");
		assert.ok(label?.type === "label" && label.targetId === summary.id && label.label === "kept");

		// Any other entry, without a summary: the label goes on the target.
		assert.deepEqual(await navigation.navigate(agent, u1.id, { target: stay, summarize: false, label: "start" }), {
			cancelled: false,
		});
		assert.deepEqual(events, [
			`before ${u2.id} wants=true`,
			"tree branch_summary false",
			`before ${u1.id} wants=false`,
			"tree none false",
		]);
		assert.deepEqual(
			agent.messages.map((message) => message.role),
			["user"],
		);

		// The mechanism alone: no events, the move the host asks for.
		const moved = await agent.moveLeaf(() => ({ leafId: a1.id }));
		assert.equal(moved.moved, true);
		assert.equal(events.length, 4);

		// Resumed from the store, the path is the one the moves left.
		const restored = await restoreSession(store);
		assert.deepEqual(
			restored.messages.map((message) => message.role),
			["user", "assistant"],
		);
		assert.deepEqual(
			agent.messages.map((message) => message.role),
			["user", "assistant"],
		);
	});

	it("without its extension in the registry navigate still moves, with no events", async () => {
		const { agent, store } = await twoTurnAgent([]);
		const [, a1] = await store.getEntries();
		const navigation = createTreeNavigation();
		assert.deepEqual(await navigation.navigate(agent, a1.id, { summarize: false }), { cancelled: false });
		assert.equal(await store.getLeafId(), a1.id);
	});
});

// --- P79: session_before_fork and session_before_switch (the kernel registry's until P78) ---

describe("P79: the questions before a fork or a switch", () => {
	// Moved from packages/kernel/test/retry-and-actions.test.ts; the assertions are as they were,
	// the registry loads the navigation's extension and the navigation runs the handlers.
	it("session_before_switch: first cancel wins, no handlers means proceed", async () => {
		const CONFIG = { baseUrl: "https://fake.test/v1", apiKey: "test-key", model: "fake-model", stallTimeoutMs: 0 };
		const seen: string[] = [];
		const { registry, navigation } = await navigable([
			(api) => {
				api.on("session_before_switch", (event) => {
					seen.push(`${event.reason}:${event.targetSessionFile ?? ""}`);
					return event.targetSessionFile === "/blocked.jsonl" ? { cancel: true } : undefined;
				});
			},
		]);
		const agent = new Agent(withCompat({ config: CONFIG, platform: fakePlatform([]), extensions: registry }));
		const ctx = agent.extensionContext();
		const allowed = await navigation.runSessionBeforeSwitch({ reason: "resume", targetSessionFile: "/ok.jsonl" }, ctx);
		assert.equal(allowed.cancelled, false);
		const blocked = await navigation.runSessionBeforeSwitch(
			{ reason: "resume", targetSessionFile: "/blocked.jsonl" },
			ctx,
		);
		assert.equal(blocked.cancelled, true);
		assert.deepEqual(seen, ["resume:/ok.jsonl", "resume:/blocked.jsonl"]);
	});

	it("session_before_fork: handlers in order, a cancel short-circuits and is returned; a throwing handler fails", async () => {
		const seen: string[] = [];
		let fail = false;
		const { registry, navigation } = await navigable([
			(api) => {
				api.on("session_before_fork", (event) => {
					seen.push(`first ${event.entryId} ${event.position}`);
					if (fail) throw new Error("fork handler broke");
					return event.entryId === "blocked" ? { cancel: true } : undefined;
				});
				api.on("session_before_fork", (event) => {
					seen.push(`second ${event.entryId}`);
					return undefined;
				});
			},
		]);
		const ctx = { messages: [] };
		assert.deepEqual(await navigation.runSessionBeforeFork({ entryId: "e1", position: "before" }, ctx), {});
		assert.deepEqual(await navigation.runSessionBeforeFork({ entryId: "blocked", position: "at" }, ctx), {
			cancel: true,
		});
		assert.deepEqual(seen, ["first e1 before", "second e1", "first blocked at"]);
		fail = true;
		await assert.rejects(
			navigation.runSessionBeforeFork({ entryId: "e2", position: "before" }, ctx),
			/fork handler broke/,
		);
		assert.equal(registry.eventOwner("session_before_fork"), "tree-navigation");
		assert.equal(registry.eventOwner("session_before_switch"), "tree-navigation");
	});

	it("a registry finds its navigation (treeNavigationOf); without one nobody is asked", async () => {
		const veto: Extension = (api) => {
			api.on("session_before_fork", () => ({ cancel: true }));
			api.on("session_before_switch", () => ({ cancel: true }));
		};
		const first = createTreeNavigation();
		const second = createTreeNavigation();
		const registry = await ExtensionRegistry.load([first.extension, second.extension, veto]);
		assert.equal(treeNavigationOf(registry), first, "the first navigation loaded owns the events");
		assert.match(registry.loadErrors[0].error.message, /already loaded/, "one navigation a registry");
		const ctx = { messages: [] };
		assert.deepEqual(await first.runSessionBeforeFork({ entryId: "e", position: "before" }, ctx), { cancel: true });
		assert.deepEqual(await first.runSessionBeforeSwitch({ reason: "new" }, ctx), { cancelled: true });

		const bare = await ExtensionRegistry.load([veto]);
		assert.equal(treeNavigationOf(bare), undefined);
		assert.deepEqual(bare.undefinedEvents().sort(), ["session_before_fork", "session_before_switch"]);
		// A navigation whose extension is in no registry has no handlers to ask: the fork and the switch go ahead.
		const unloaded = createTreeNavigation();
		assert.deepEqual(await unloaded.runSessionBeforeFork({ entryId: "e", position: "before" }, ctx), {});
		assert.deepEqual(await unloaded.runSessionBeforeSwitch({ reason: "resume" }, ctx), { cancelled: false });
	});
});

describe("P101 navigation lifetime", () => {
	it("unload withdraws the published owner, and reinstallation finds the live channels", async () => {
		const first = createTreeNavigation();
		const registry = await ExtensionRegistry.load([
			first.extension,
			(api) => {
				api.on("session_before_switch", () => ({ cancel: true }));
			},
		]);
		assert.equal(treeNavigationOf(registry), first);
		await registry.unload(first.extension.name);
		assert.equal(treeNavigationOf(registry), undefined);
		const next = createTreeNavigation();
		assert.deepEqual((await registry.add([next.extension])).errors, []);
		assert.equal(treeNavigationOf(registry), next);
		assert.deepEqual(await treeNavigationOf(registry)?.runSessionBeforeSwitch({ reason: "new" }, { messages: [] }), {
			cancelled: true,
		});
		await registry.dispose();
	});
	it("a failed setup never publishes its navigation", async () => {
		const registry = await ExtensionRegistry.load([]);
		const first = createTreeNavigation();
		const report = await registry.add([
			async (api) => {
				await first.extension.factory(api);
				assert.equal(treeNavigationOf(registry), undefined);
				throw Error("failed after defining navigation");
			},
		]);
		assert.match(report.errors[0].error.message, /failed after defining navigation/);
		assert.equal(treeNavigationOf(registry), undefined);
		const next = createTreeNavigation();
		await registry.add([next.extension]);
		assert.equal(treeNavigationOf(registry), next);
		await registry.dispose();
	});
});
