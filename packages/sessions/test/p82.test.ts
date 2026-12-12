// P82: session consistency on JSONL files (docs/specs/phase-82-session-consistency.md). Concurrent
// writes through one SessionRecorder, branch moves with a summary, context edits and compaction
// across a reopen, and a failed optional label after a committed move — each checked against what a
// fresh open of the file restores.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	emptyUsage,
	type FileInfo,
	type FileSystem,
	messagesFromPath,
	messageText,
	restoreSession,
	type SessionEntry,
	type SessionMetadata,
	SessionRecorder,
	type SessionStore,
} from "@yophon/tau-kernel";
import { NodeFileSystem } from "../../host-node/src/fs.ts";
import { fakePlatform } from "../../kernel/test/helpers.ts";
import { JsonlSessionRepo } from "../src/index.ts";

/** NodeFileSystem whose writes fail while `failWhen` matches the text being written. */
class FlakyFileSystem implements FileSystem {
	readonly inner: NodeFileSystem;
	failWhen: ((content: string) => boolean) | undefined;
	failures = 0;

	constructor(inner: NodeFileSystem) {
		this.inner = inner;
	}

	get cwd(): string {
		return this.inner.cwd;
	}

	private check(content: string): void {
		if (this.failWhen?.(content)) {
			this.failures++;
			throw new Error("injected write failure");
		}
	}

	readTextFile(path: string): Promise<string> {
		return this.inner.readTextFile(path);
	}

	async writeTextFile(path: string, content: string): Promise<void> {
		this.check(content);
		await this.inner.writeTextFile(path, content);
	}

	async appendFile(path: string, content: string): Promise<void> {
		this.check(content);
		await this.inner.appendFile(path, content);
	}

	listDir(path: string): Promise<FileInfo[]> {
		return this.inner.listDir(path);
	}

	stat(path: string): Promise<FileInfo> {
		return this.inner.stat(path);
	}

	remove(path: string): Promise<void> {
		return this.inner.remove(path);
	}
}

async function withRepo(
	run: (context: { repo: JsonlSessionRepo; fs: FlakyFileSystem }) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "tau-p82-"));
	try {
		const fs = new FlakyFileSystem(new NodeFileSystem(dir));
		await run({ repo: new JsonlSessionRepo(fs, fakePlatform([]), dir, "/test"), fs });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "x",
		provider: "x",
		model: "m",
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 2,
	};
}

/** Answers every request with `re: <last user text>`. */
const echo: ChatTransport = (request) =>
	(async function* (): AsyncGenerator<ChatStreamEvent> {
		const lastUser = request.messages.findLast((message) => message.role === "user");
		yield { type: "response_end", message: assistant(`re: ${lastUser ? messageText(lastUser) : ""}`) };
	})();

async function drain(run: AsyncGenerator<AgentEvent>): Promise<void> {
	for await (const _event of run) {
		// drain
	}
}

/** The conversation as `role: text` lines, system messages left out. */
const lines = (messages: readonly AgentMessage[]): string[] =>
	messages.filter((message) => message.role !== "system").map((message) => `${message.role}: ${messageText(message)}`);

/** The message entry whose text is `text`. */
async function messageEntry(store: SessionStore, text: string): Promise<SessionEntry> {
	const found = (await store.getEntries()).find(
		(entry) => entry.type === "message" && messageText(entry.message) === text,
	);
	assert.ok(found, `no message entry "${text}"`);
	return found;
}

/** The parentId chain of `entries` is linear, in order, starting at `parentId`. */
function assertChain(entries: readonly SessionEntry[], parentId: string | null): void {
	let expected = parentId;
	for (const entry of entries) {
		assert.equal(entry.parentId, expected, `entry ${entry.id} (${entry.type}) is off the chain`);
		expected = entry.id;
	}
}

async function reopen(repo: JsonlSessionRepo, metadata: SessionMetadata): Promise<SessionStore> {
	return repo.open(metadata);
}

describe("P82: session consistency on JSONL files", () => {
	it("concurrent writes through one recorder survive the reopen as one ordered chain, first writes included", async () => {
		await withRepo(async ({ repo }) => {
			const store = await repo.create();
			const recorder = await SessionRecorder.open(store);
			// A fresh file holds non-message entries in memory until the first message writes it out.
			const first = await Promise.all([
				recorder.setName("concurrent"),
				recorder.appendCustom("state", { n: 0 }),
				recorder.recordMessage({ role: "user", content: "q0", timestamp: 1 }),
				recorder.recordMessage(assistant("a0")),
				recorder.recordMessage({ role: "user", content: "q1", timestamp: 3 }),
				recorder.appendCustom("state", { n: 1 }),
				recorder.recordMessage(assistant("a1")),
			]);
			// And once the file exists, appends to it.
			const second = await Promise.all([
				recorder.recordMessage({ role: "user", content: "q2", timestamp: 5 }),
				recorder.recordMessage(assistant("a2")),
				recorder.appendCustom("state", { n: 2 }),
				recorder.recordMessage({ role: "user", content: "q3", timestamp: 7 }),
				recorder.recordMessage(assistant("a3")),
			]);
			const written = [...first, ...second];
			assertChain(written, null);
			assert.equal(new Set(written.map((entry) => entry.id)).size, written.length);
			assert.equal(recorder.currentLeafId, written.at(-1)?.id);
			assert.equal(await store.getLeafId(), written.at(-1)?.id);

			const reopened = await reopen(repo, await store.getMetadata());
			assert.deepEqual(await reopened.getEntries(), written);
			assert.equal(await reopened.getLeafId(), written.at(-1)?.id);
			const restored = await restoreSession(reopened);
			assert.equal(restored.name, "concurrent");
			assert.deepEqual(lines(restored.messages), [
				"user: q0",
				"assistant: a0",
				"user: q1",
				"assistant: a1",
				"user: q2",
				"assistant: a2",
				"user: q3",
				"assistant: a3",
			]);
			assert.equal((await reopened.getMetadata()).messageCount, 8);
		});
	});

	it("a write that fails in a concurrent batch rejects alone; the writes after it chain on the last committed entry", async () => {
		await withRepo(async ({ repo, fs }) => {
			const store = await repo.create();
			const recorder = await SessionRecorder.open(store);
			const q0 = await recorder.recordMessage({ role: "user", content: "q0", timestamp: 1 });
			fs.failWhen = (content) => content.includes('"customType":"doomed"');
			const results = await Promise.allSettled([
				recorder.recordMessage(assistant("a0")),
				recorder.appendCustom("doomed", { n: 1 }),
				recorder.recordMessage({ role: "user", content: "q1", timestamp: 3 }),
				recorder.recordMessage(assistant("a1")),
			]);
			fs.failWhen = undefined;
			assert.equal(fs.failures, 1);
			assert.deepEqual(
				results.map((result) => result.status),
				["fulfilled", "rejected", "fulfilled", "fulfilled"],
			);
			const committed = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
			assertChain([q0, ...committed], null);
			assert.equal(recorder.currentLeafId, committed.at(-1)?.id);

			// The next write after the batch continues the same chain.
			const next = await recorder.recordMessage({ role: "user", content: "q2", timestamp: 5 });
			assert.equal(next.parentId, committed.at(-1)?.id);

			const reopened = await reopen(repo, await store.getMetadata());
			assert.deepEqual(await reopened.getEntries(), [q0, ...committed, next]);
			assert.ok(!(await reopened.getEntries()).some((entry) => entry.type === "custom"));
			assert.deepEqual(lines((await restoreSession(reopened)).messages), [
				"user: q0",
				"assistant: a0",
				"user: q1",
				"assistant: a1",
				"user: q2",
			]);
		});
	});

	it("a branch move with a summary, context edits and compactions before and after a reopen; the original branch stays as it was", async () => {
		await withRepo(async ({ repo }) => {
			const store = await repo.create();
			const agent = new Agent({ model: { id: "m" }, transport: echo, session: await SessionRecorder.open(store) });
			for (const text of ["q1", "q2", "q3"]) await drain(agent.prompt(text));
			const a1 = await messageEntry(store, "re: q1");
			const u2 = await messageEntry(store, "q2");
			const a2 = await messageEntry(store, "re: q2");

			// Original branch: an edit, then a compaction that keeps it from q2 on.
			await agent.appendContextEdit(a2.id, { content: [{ type: "text", text: "re: q2 (edited)" }] });
			await agent.appendCompaction({ summary: "before q2", firstKeptEntryId: u2.id, tokensBefore: 100 });
			const originalLeaf = await store.getLeafId();
			assert.ok(originalLeaf);
			const originalPath = (await store.getPathToRoot(originalLeaf)).map((entry) => entry.id);
			const originalMessages = [...agent.messages];
			assert.deepEqual(lines(originalMessages), [
				"compactionSummary: before q2",
				"user: q2",
				"assistant: re: q2 (edited)",
				"user: q3",
				"assistant: re: q3",
			]);

			// Move back to the first answer with a summary of what was left.
			const moved = await agent.moveLeaf(() => ({ leafId: a1.id, branchSummary: { summary: "left q2 and q3" } }));
			assert.equal(moved.moved, true);
			assert.equal(moved.oldLeafId, originalLeaf);
			assert.equal(moved.summaryEntry?.parentId, a1.id);
			assert.equal(moved.newLeafId, moved.summaryEntry?.id);
			assert.deepEqual(lines(agent.messages), ["user: q1", "assistant: re: q1", "branchSummary: left q2 and q3"]);

			// New branch, before the reopen: a turn, an edit and a compaction.
			await drain(agent.prompt("q4"));
			const u4 = await messageEntry(store, "q4");
			await agent.appendContextEdit(a1.id, { content: [{ type: "text", text: "re: q1 (edited)" }] });
			await agent.appendCompaction({ summary: "before q4", firstKeptEntryId: u4.id, tokensBefore: 50 });
			const beforeReopen = lines(agent.messages);
			assert.deepEqual(beforeReopen, ["compactionSummary: before q4", "user: q4", "assistant: re: q4"]);

			const reopened = await reopen(repo, await store.getMetadata());
			assert.deepEqual(await reopened.getEntries(), await store.getEntries());
			assert.equal(await reopened.getLeafId(), await store.getLeafId());
			assert.deepEqual((await restoreSession(reopened)).messages, [...agent.messages]);

			// After the reopen: a new agent picks the branch up, edits and compacts again.
			const resumed = new Agent({
				model: { id: "m" },
				transport: echo,
				session: await SessionRecorder.open(reopened),
			});
			await drain(resumed.prompt("q5"));
			const a4 = await messageEntry(reopened, "re: q4");
			const u5 = await messageEntry(reopened, "q5");
			await resumed.appendContextEdit(a4.id, null);
			assert.deepEqual(lines(resumed.messages), [
				"compactionSummary: before q4",
				"user: q4",
				"user: q5",
				"assistant: re: q5",
			]);
			await resumed.appendCompaction({ summary: "before q5", firstKeptEntryId: u5.id, tokensBefore: 30 });
			assert.deepEqual(lines(resumed.messages), ["compactionSummary: before q5", "user: q5", "assistant: re: q5"]);

			const final = await reopen(repo, await reopened.getMetadata());
			assert.deepEqual(await final.getEntries(), await reopened.getEntries());
			assert.deepEqual((await restoreSession(final)).messages, [...resumed.messages]);
			const finalPath = await final.getPathToRoot(await final.getLeafId());
			assertChain(finalPath, null);
			assert.ok(finalPath.some((entry) => entry.id === moved.summaryEntry?.id));

			// The original branch: same entries, same context, untouched by the move and the new branch.
			const originalAfter = await final.getPathToRoot(originalLeaf);
			assert.deepEqual(
				originalAfter.map((entry) => entry.id),
				originalPath,
			);
			assert.deepEqual(messagesFromPath(originalAfter).messages, originalMessages);
		});
	});

	for (const withSummary of [true, false]) {
		it(`a label that fails after a committed move${withSummary ? " and summary" : ""}: the agent reports it and shows the committed branch`, async () => {
			await withRepo(async ({ repo, fs }) => {
				const store = await repo.create();
				const agent = new Agent({ model: { id: "m" }, transport: echo, session: await SessionRecorder.open(store) });
				for (const text of ["q1", "q2"]) await drain(agent.prompt(text));
				const a1 = await messageEntry(store, "re: q1");
				const before = (await store.getEntries()).length;

				fs.failWhen = (content) => content.includes('"type":"label"');
				await assert.rejects(
					() =>
						agent.moveLeaf(() => ({
							leafId: a1.id,
							...(withSummary ? { branchSummary: { summary: "left q2" } } : {}),
							label: withSummary ? { text: "checkpoint" } : { text: "checkpoint", entryId: a1.id },
						})),
					/injected write failure/,
				);
				fs.failWhen = undefined;
				assert.equal(fs.failures, 1);
				assert.equal(agent.isIdle, true);

				// The leaf move (and summary) were written; the label was not.
				const written = (await store.getEntries()).slice(before);
				assert.deepEqual(
					written.map((entry) => entry.type),
					withSummary ? ["leaf", "branch_summary"] : ["leaf"],
				);
				const committed = withSummary
					? ["user: q1", "assistant: re: q1", "branchSummary: left q2"]
					: ["user: q1", "assistant: re: q1"];
				const onDisk = await reopen(repo, await store.getMetadata());
				assert.deepEqual(await onDisk.getEntries(), await store.getEntries());
				assert.deepEqual(lines((await restoreSession(onDisk)).messages), committed);
				assert.deepEqual(lines(agent.messages), committed);

				// The next turn continues the committed branch, and a reopen agrees.
				await drain(agent.prompt("q3"));
				const u3 = await messageEntry(store, "q3");
				assert.equal(u3.parentId, withSummary ? written[1].id : a1.id);
				assert.deepEqual(lines(agent.messages), [...committed, "user: q3", "assistant: re: q3"]);
				const final = await reopen(repo, await store.getMetadata());
				assert.deepEqual((await restoreSession(final)).messages, [...agent.messages]);
				assert.ok(!(await final.getEntries()).some((entry) => entry.type === "label"));
			});
		});
	}
});
