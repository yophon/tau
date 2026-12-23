// Session repositories and JSONL files (P69: moved from the kernel's session.test.ts, assertions
// unchanged; the metadata and old-file tests are new).
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	type AssistantMessage,
	emptyUsage,
	messageText,
	restoreSession,
	SessionError,
	SessionRecorder,
} from "@yophon/tau-kernel";
// The node host implements the FileSystem capability the JSONL repo runs on.
import { NodeFileSystem } from "../../host-node/src/fs.ts";
import { fakePlatform } from "../../kernel/test/helpers.ts";
import { InMemorySessionRepo, JsonlSessionRepo, type SessionRepo } from "../src/index.ts";

/** Contract tests both SessionRepo implementations must pass. */
function repoContract(name: string, makeRepo: () => Promise<{ repo: SessionRepo; cleanup(): Promise<void> }>): void {
	const assistantMessage = (text: string): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "test",
		model: "test",
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 2,
	});

	test(`${name}: create/append/reopen/list/delete round-trip`, async () => {
		const { repo, cleanup } = await makeRepo();
		try {
			const store = await repo.create();
			const recorder = await SessionRecorder.open(store);
			await recorder.recordMessage({ role: "user", content: "hello", timestamp: 1 });
			await recorder.recordMessage({ role: "custom", customType: "x", content: "note", display: true, timestamp: 2 });
			await recorder.appendCustom("state", { count: 42 });
			await recorder.setName("my session");

			const metadata = await store.getMetadata();
			assert.equal(metadata.name, "my session");

			const reopened = await repo.open(metadata);
			const restored = await restoreSession(reopened);
			assert.equal(restored.name, "my session");
			assert.deepEqual(
				restored.messages.map((m) => m.role),
				["user", "custom"],
			);
			assert.equal(messageText(restored.messages[0]), "hello");

			// custom entries persist but never enter the conversation.
			const entries = await reopened.getEntries();
			const customEntry = entries.find((entry) => entry.type === "custom");
			assert.deepEqual(customEntry?.type === "custom" && customEntry.data, { count: 42 });

			// parentId chain is linear; leaf points at the last entry.
			const path = await reopened.getPathToRoot(await reopened.getLeafId());
			assert.equal(path.length, 4);
			assert.equal(path[0].parentId, null);
			for (let i = 1; i < path.length; i++) assert.equal(path[i].parentId, path[i - 1].id);

			const listed = await repo.list();
			assert.equal(listed.length, 1);
			assert.equal(listed[0].name, "my session");
			await repo.delete(metadata);
			assert.equal((await repo.list()).length, 0);
		} finally {
			await cleanup();
		}
	});

	test(`${name}: fork semantics (full / at / before) and invalid targets`, async () => {
		const { repo, cleanup } = await makeRepo();
		try {
			const store = await repo.create();
			const recorder = await SessionRecorder.open(store);
			await recorder.recordMessage({ role: "user", content: "q1", timestamp: 1 });
			await recorder.recordMessage(assistantMessage("a1"));
			await recorder.recordMessage({ role: "user", content: "q2", timestamp: 3 });
			await recorder.recordMessage(assistantMessage("a2"));
			const source = await store.getMetadata();
			const [, e2, e3] = await store.getEntries();

			// Full copy: every entry, lineage recorded.
			const full = await repo.fork(source);
			assert.equal((await full.getEntries()).length, 4);
			assert.ok((await full.getMetadata()).parentSession);
			assert.notEqual((await full.getMetadata()).id, source.id);
			assert.deepEqual(
				(await restoreSession(full)).messages.map((m) => messageText(m)),
				["q1", "a1", "q2", "a2"],
			);

			// "before" (default) requires a user message and cuts above it.
			const before = await repo.fork(source, { entryId: e3.id });
			assert.deepEqual(
				(await restoreSession(before)).messages.map((m) => messageText(m)),
				["q1", "a1"],
			);

			// "at" includes the target entry.
			const at = await repo.fork(source, { entryId: e3.id, position: "at" });
			assert.deepEqual(
				(await restoreSession(at)).messages.map((m) => messageText(m)),
				["q1", "a1", "q2"],
			);

			// "before" a non-user message and unknown entries are invalid targets.
			for (const options of [{ entryId: e2.id }, { entryId: "missing" }]) {
				await assert.rejects(
					() => repo.fork(source, options),
					(error: unknown) => error instanceof SessionError && error.code === "invalid_fork_target",
				);
			}

			// Branches evolve independently after the fork.
			const forkRecorder = await SessionRecorder.open(before);
			await forkRecorder.recordMessage({ role: "user", content: "q3", timestamp: 5 });
			assert.equal((await store.getEntries()).length, 4);
			assert.deepEqual(
				(await restoreSession(before)).messages.map((m) => messageText(m)),
				["q1", "a1", "q3"],
			);
			assert.deepEqual(
				(await restoreSession(store)).messages.map((m) => messageText(m)),
				["q1", "a1", "q2", "a2"],
			);
		} finally {
			await cleanup();
		}
	});
}

repoContract("InMemorySessionRepo", async () => ({
	repo: new InMemorySessionRepo(fakePlatform([]), "/test"),
	cleanup: async () => {},
}));

repoContract("JsonlSessionRepo", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tau-session-"));
	return {
		repo: new JsonlSessionRepo(new NodeFileSystem(dir), fakePlatform([]), dir, "/test"),
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
});

test("JsonlSessionRepo fork: new file with parentSession header, lineage survives reopen", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tau-session-fork-"));
	try {
		const repo = new JsonlSessionRepo(new NodeFileSystem(dir), fakePlatform([]), dir, "/test");
		const store = await repo.create();
		const recorder = await SessionRecorder.open(store);
		await recorder.recordMessage({ role: "user", content: "q1", timestamp: 1 });
		const source = await store.getMetadata();

		const forked = await repo.fork(source);
		const forkedMeta = await forked.getMetadata();
		assert.ok(forkedMeta.filePath);
		assert.notEqual(forkedMeta.filePath, source.filePath);
		assert.equal(forkedMeta.parentSession, source.filePath);

		const reopened = await repo.open(forkedMeta);
		assert.equal((await reopened.getMetadata()).parentSession, source.filePath);
		assert.equal((await repo.list()).length, 2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("JsonlSessionRepo importFile copies a session file in, suffixes a taken name, opens one already here (P27)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tau-session-import-"));
	try {
		const fs = new NodeFileSystem(dir);
		const header = '{"type":"session","version":3,"id":"imp","timestamp":"t","cwd":"/elsewhere"}';
		const user =
			'{"type":"message","id":"u1","parentId":null,"timestamp":"2026-10-16T00:00:00.000Z","message":{"role":"user","content":"imported question","timestamp":1}}';
		await fs.writeTextFile(`${dir}/outside/s.jsonl`, `${header}\n${user}\n`);
		const repo = new JsonlSessionRepo(fs, fakePlatform([]), `${dir}/sessions`, "/test");

		const first = await repo.importFile(`${dir}/outside/s.jsonl`);
		assert.equal((await first.getMetadata()).filePath, `${dir}/sessions/s.jsonl`);
		assert.deepEqual(
			(await restoreSession(first)).messages.map((message) => messageText(message)),
			["imported question"],
		);
		const second = await repo.importFile(`${dir}/outside/s.jsonl`);
		assert.equal((await second.getMetadata()).filePath, `${dir}/sessions/s-1.jsonl`);
		const inPlace = await repo.importFile(`${dir}/sessions/s.jsonl`);
		assert.equal((await inPlace.getMetadata()).filePath, `${dir}/sessions/s.jsonl`);
		assert.equal((await repo.list()).length, 2);

		await fs.writeTextFile(`${dir}/outside/bad.jsonl`, '{"type":"nope"}\n');
		await assert.rejects(
			() => repo.importFile(`${dir}/outside/bad.jsonl`),
			(error: unknown) => error instanceof SessionError && error.code === "invalid_session",
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("JsonlSessionRepo rejects bad headers; skips malformed lines and repairs a missing final newline (P22)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tau-session-bad-"));
	try {
		const fs = new NodeFileSystem(dir);
		const repo = new JsonlSessionRepo(fs, fakePlatform([]), dir, "/test");
		await fs.writeTextFile(`${dir}/bad-header.jsonl`, '{"type":"nope"}\n');
		await assert.rejects(
			() => repo.open({ id: "x", cwd: "/test", timestamp: "t", filePath: `${dir}/bad-header.jsonl` }),
			(error: unknown) => error instanceof SessionError && error.code === "invalid_session",
		);
		// A crash mid-write leaves a malformed line and no final newline (pi parseSessionEntryLine,
		// session-jsonl-trailing-newline-0.84.4): the session still opens, and the next append
		// starts on a fresh line instead of gluing onto the half-written one.
		const header = '{"type":"session","version":3,"id":"a","timestamp":"t","cwd":"/test"}';
		const user =
			'{"type":"message","id":"u1","parentId":null,"timestamp":"2026-10-16T00:00:00.000Z","message":{"role":"user","content":"hi","timestamp":1}}';
		const filePath = `${dir}/bad-entry.jsonl`;
		await fs.writeTextFile(filePath, `${header}\nnot-json\n${user}\n{"type":"message","id":"u2","par`);
		const store = await repo.open({ id: "a", cwd: "/test", timestamp: "t", filePath });
		assert.deepEqual(
			(await store.getEntries()).map((entry) => entry.id),
			["u1"],
		);
		const recorder = await SessionRecorder.open(store);
		await recorder.recordMessage({ role: "user", content: "again", timestamp: 2 });
		const reopened = await repo.open({ id: "a", cwd: "/test", timestamp: "t", filePath });
		assert.deepEqual(
			(await restoreSession(reopened)).messages.map((message) => messageText(message)),
			["hi", "again"],
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("create({ parentSession }) records where a session came from (P37b /handoff)", async () => {
	const memory = new InMemorySessionRepo(fakePlatform([]), "/test");
	assert.equal((await (await memory.create({ parentSession: "source-id" })).getMetadata()).parentSession, "source-id");
	const dir = await mkdtemp(join(tmpdir(), "tau-session-parent-"));
	try {
		const repo = new JsonlSessionRepo(new NodeFileSystem(dir), fakePlatform([]), dir, "/test");
		const store = await repo.create({ parentSession: "/x/source.jsonl" });
		assert.equal((await store.getMetadata()).parentSession, "/x/source.jsonl");
		assert.equal((await (await repo.create()).getMetadata()).parentSession, undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a listed JSONL session reports what the opened one does: name, first message, count, last activity (P69)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tau-session-meta-"));
	try {
		const repo = new JsonlSessionRepo(new NodeFileSystem(dir), fakePlatform([]), dir, "/test");
		const store = await repo.create();
		const recorder = await SessionRecorder.open(store);
		const first = await recorder.recordMessage({
			role: "user",
			content: [
				{ type: "text", text: "first" },
				{ type: "text", text: "question " },
			],
			timestamp: 1,
		});
		await recorder.recordMessage({
			role: "assistant",
			content: [{ type: "text", text: "a1" }],
			api: "openai-completions",
			provider: "test",
			model: "test",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: 2,
		});
		await recorder.setName("named");
		await recorder.recordMessage({ role: "user", content: "second", timestamp: 3 });
		// A leaf move last: modified is its time, as before the move out of the kernel.
		await store.setLeafId(first.id);
		const live = await store.getMetadata();
		const [listed] = await repo.list();
		const opened = await (await repo.open(live)).getMetadata();
		for (const metadata of [live, listed, opened]) {
			assert.equal(metadata.name, "named");
			assert.equal(metadata.firstMessage, "first question");
			assert.equal(metadata.messageCount, 3);
		}
		const entries = await store.getEntries();
		assert.equal(entries.at(-1)?.type, "leaf");
		assert.equal(live.modified, entries.at(-1)?.timestamp);
		assert.equal(listed.modified, live.modified);
		assert.equal(opened.modified, live.modified);
		assert.deepEqual(opened, live);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a session file written before the move (P68, f8fa376) opens and restores the same (P69)", async () => {
	const fixture = join(import.meta.dirname, "..", "..", "..", "test-fixtures", "tau-p68-session.jsonl");
	const dir = await mkdtemp(join(tmpdir(), "tau-session-p68-"));
	try {
		await mkdir(join(dir, "s"), { recursive: true });
		const filePath = join(dir, "s", "2026-12-09T11-45-50.094Z_01a25a9f-c60d-7056-a553-07a4f7656f42.jsonl");
		await copyFile(fixture, filePath);
		const repo = new JsonlSessionRepo(new NodeFileSystem(dir), fakePlatform([]), join(dir, "s"), "/old-cwd");
		const expected = {
			id: "01a25a9f-c60d-7056-a553-07a4f7656f42",
			cwd: "/old-cwd",
			timestamp: "2026-12-09T11:45:50.094Z",
			modified: "2026-12-09T11:45:50.129Z",
			name: "旧会话",
			firstMessage: "第一个问题 hello",
			messageCount: 4,
		};
		const [listed] = await repo.list();
		const store = await repo.open(listed);
		for (const metadata of [listed, await store.getMetadata()]) {
			const { filePath: _filePath, parentSession: _parent, ...rest } = metadata;
			assert.deepEqual(rest, expected);
		}
		// The leaf was moved back to the first question: the active path is that message alone. The name was
		// given on the branch it left, and still is the session's (P124).
		assert.deepEqual(await restoreSession(store), {
			messages: [{ role: "user", content: "第一个问题 hello", timestamp: 1 }],
			name: "旧会话",
		});
		assert.equal((await store.getEntries()).length, 6);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a name given before the first message is on disk; a session nothing was written to leaves no file (P122)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tau-name-first-"));
	try {
		const repo = new JsonlSessionRepo(new NodeFileSystem(dir), fakePlatform([]), dir, dir);
		await repo.create();
		assert.deepEqual(await repo.list(), []);
		const recorder = await SessionRecorder.open(await repo.create());
		await recorder.setName("plan the trip");
		// Another process sees it, and the first message joins it.
		const [listed] = await new JsonlSessionRepo(new NodeFileSystem(dir), fakePlatform([]), dir, dir).list();
		assert.equal(listed?.name, "plan the trip");
		await recorder.recordMessage({ role: "user", content: "hello", timestamp: 1 });
		const restored = await restoreSession(await repo.open(listed));
		assert.equal(restored.name, "plan the trip");
		assert.deepEqual(
			restored.messages.map((message) => message.role),
			["user"],
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an entry after a write that failed half way starts on a line of its own (P127)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tau-session-full-disk-"));
	try {
		const fs = new NodeFileSystem(dir);
		const append = fs.appendFile.bind(fs);
		let full = false;
		fs.appendFile = async (path, text) => {
			if (!full) return append(path, text);
			await append(path, text.slice(0, 40));
			throw new Error("ENOSPC: no space left on device");
		};
		const repo = new JsonlSessionRepo(fs, fakePlatform([]), dir, "/test");
		const store = await repo.create();
		const recorder = await SessionRecorder.open(store);
		await recorder.recordMessage({ role: "user", content: "one", timestamp: 1 });
		full = true;
		await assert.rejects(() => recorder.recordMessage({ role: "user", content: "two", timestamp: 2 }));
		full = false;
		await recorder.recordMessage({ role: "user", content: "three", timestamp: 3 });
		await recorder.recordMessage({ role: "user", content: "four", timestamp: 4 });
		const [listed] = await repo.list();
		const { messages } = await restoreSession(await repo.open(listed));
		assert.deepEqual(
			messages.map((message) => messageText(message)),
			["one", "three", "four"],
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
