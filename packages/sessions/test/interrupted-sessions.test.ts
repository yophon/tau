// P85: interrupted sessions on real JSONL files (docs/specs/phase-85-interrupted-sessions.md).
// Recovery: a run that died between a tool call and its results is reopened; the first prompt or
// resume appends the missing results once (isError, execution status unknown) without running the
// tools. Integrity: a torn last line is tolerated; missing or circular parent links, duplicate ids
// and lines that cannot be entries fail the open instead of continuing a broken history.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
	messageText,
	restoreSession,
	type SessionEntry,
	SessionError,
	type SessionMetadata,
	SessionRecorder,
	type SessionStore,
	type StopReason,
	type Tool,
	type ToolResultMessage,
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

interface Context {
	dir: string;
	repo: JsonlSessionRepo;
	fs: FlakyFileSystem;
}

async function withRepo(run: (context: Context) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "tau-p85-"));
	try {
		const fs = new FlakyFileSystem(new NodeFileSystem(dir));
		await run({ dir, repo: new JsonlSessionRepo(fs, fakePlatform([]), dir, "/test"), fs });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------
// Messages, tools and a fake transport.
// ---------------------------------------------------------------------------

function assistant(text: string, stopReason: StopReason = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "x",
		provider: "x",
		model: "m",
		usage: emptyUsage(),
		stopReason,
		timestamp: 2,
	};
}

/** An assistant message calling `probe` once per id. */
function toolCalls(ids: readonly string[], stopReason: StopReason = "toolUse"): AssistantMessage {
	return {
		...assistant("", stopReason),
		content: ids.map((id) => ({ type: "toolCall" as const, id, name: "probe", arguments: { id } })),
	};
}

function toolResult(toolCallId: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "probe",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 3,
	};
}

/** A tool that counts its executions: recovery must never run it. */
function probeTool(): { tool: Tool; executions: string[] } {
	const executions: string[] = [];
	const tool: Tool = {
		name: "probe",
		description: "records that it ran",
		parameters: { type: "object", properties: { id: { type: "string" } } },
		execute: async (args) => {
			executions.push(String(args.id));
			return { content: [{ type: "text", text: "probed" }] };
		},
	};
	return { tool, executions };
}

/** Answers every request with plain text and keeps what each request sent. */
function recordingTransport(): { transport: ChatTransport; requests: AgentMessage[][] } {
	const requests: AgentMessage[][] = [];
	const transport: ChatTransport = (request) =>
		(async function* (): AsyncGenerator<ChatStreamEvent> {
			requests.push([...request.messages]);
			yield { type: "response_end", message: assistant("ok") };
		})();
	return { transport, requests };
}

async function drain(run: AsyncGenerator<AgentEvent>): Promise<void> {
	for await (const _event of run) {
		// drain
	}
}

async function openAgent(store: SessionStore, tool: Tool, transport: ChatTransport): Promise<Agent> {
	return new Agent({ model: { id: "m" }, transport, tools: [tool], session: await SessionRecorder.open(store) });
}

const resultText = (message: ToolResultMessage): string =>
	message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

/** Every tool result message in the file (all branches), in file order. */
async function fileToolResults(store: SessionStore): Promise<{ entry: SessionEntry; message: ToolResultMessage }[]> {
	return (await store.getEntries()).flatMap((entry) =>
		entry.type === "message" && entry.message.role === "toolResult" ? [{ entry, message: entry.message }] : [],
	);
}

/** The active path's messages (system messages left out) as `role: text` / `toolResult <id> <error?>` lines. */
async function activeLines(store: SessionStore): Promise<string[]> {
	const { messages } = await restoreSession(store);
	return messages
		.filter((message) => message.role !== "system")
		.map((message) => {
			if (message.role === "toolResult") return `toolResult ${message.toolCallId}${message.isError ? " error" : ""}`;
			if (message.role === "assistant") {
				const calls = message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []));
				if (calls.length > 0) return `assistant calls ${calls.join(",")}`;
			}
			return `${message.role}: ${messageText(message)}`;
		});
}

/** Asserts a recovered result: an error that says the outcome is unknown, for the probe call. */
function assertUnknownResult(message: ToolResultMessage, toolCallId: string): void {
	assert.equal(message.toolCallId, toolCallId);
	assert.equal(message.toolName, "probe");
	assert.equal(message.isError, true);
	assert.match(resultText(message), /unknown/i);
}

/**
 * A session that died after the assistant asked for `calls` and before all results were written:
 * `done` holds the calls whose real results made it to the file.
 */
async function interruptedSession(
	repo: JsonlSessionRepo,
	calls: readonly string[],
	done: readonly string[] = [],
	stopReason: StopReason = "toolUse",
): Promise<{ metadata: SessionMetadata; call: SessionEntry }> {
	const store = await repo.create();
	const recorder = await SessionRecorder.open(store);
	await recorder.recordMessage({ role: "user", content: "q", timestamp: 1 });
	const call = await recorder.recordMessage(toolCalls(calls, stopReason));
	for (const id of done) await recorder.recordMessage(toolResult(id, `real ${id}`));
	return { metadata: await store.getMetadata(), call };
}

const fileText = (metadata: SessionMetadata): Promise<string> => readFile(metadata.filePath as string, "utf8");

// ---------------------------------------------------------------------------
// Raw session files.
// ---------------------------------------------------------------------------

const HEADER = { type: "session", version: 3, id: "s", timestamp: "2026-12-11T00:00:00.000Z", cwd: "/test" };
const TIME = "2026-12-11T00:00:01.000Z";

function messageLine(
	id: string,
	parentId: string | null,
	message: AgentMessage,
): Extract<SessionEntry, { type: "message" }> {
	return { type: "message", id, parentId, timestamp: TIME, message };
}

const userLine = (id: string, parentId: string | null, text: string) =>
	messageLine(id, parentId, { role: "user", content: text, timestamp: 1 });

const leafLine = (id: string, leafId: string | null) => ({ type: "leaf", id, parentId: null, timestamp: TIME, leafId });

/** Writes a session file: the header, `entries` (objects or raw lines), then `tail` verbatim. */
async function writeSession(
	dir: string,
	name: string,
	entries: readonly (SessionEntry | Record<string, unknown> | string)[],
	tail = "",
): Promise<SessionMetadata> {
	const lines = [HEADER, ...entries].map((line) => (typeof line === "string" ? line : JSON.stringify(line)));
	const filePath = join(dir, name);
	await writeFile(filePath, `${lines.join("\n")}\n${tail}`);
	return { id: "s", cwd: "/test", timestamp: HEADER.timestamp, filePath };
}

const sessionError =
	(code: string, pattern?: RegExp) =>
	(error: unknown): boolean =>
		error instanceof SessionError && error.code === code && (pattern === undefined || pattern.test(error.message));

// ---------------------------------------------------------------------------
// Recovery through the agent (kernel P85) on real files.
// ---------------------------------------------------------------------------

describe("P85: interrupted sessions recover on real JSONL files", () => {
	it("opening only reads; the first prompt adds the one missing result, keeps the real one and runs no tool", async () => {
		await withRepo(async ({ repo }) => {
			const { metadata, call } = await interruptedSession(repo, ["c1", "c2"], ["c1"]);
			const before = await fileText(metadata);

			// Repeated opens, a restore and an agent on the store write nothing.
			await repo.open(metadata);
			const store = await repo.open(metadata);
			await restoreSession(store);
			const { tool, executions } = probeTool();
			const { transport, requests } = recordingTransport();
			const agent = await openAgent(store, tool, transport);
			assert.equal(await fileText(metadata), before);

			await drain(agent.prompt("next"));
			assert.deepEqual(executions, []);

			// The model saw the recovered result before the new question.
			assert.equal(requests.length, 1);
			const sent = requests[0].filter((message) => message.role !== "system");
			const sentResults = sent.filter((message): message is ToolResultMessage => message.role === "toolResult");
			assert.deepEqual(
				sentResults.map((message) => message.toolCallId),
				["c1", "c2"],
			);
			assertUnknownResult(sentResults[1], "c2");
			assert.equal(sent.at(-1)?.role, "user");

			const reopened = await repo.open(metadata);
			assert.deepEqual(await activeLines(reopened), [
				"user: q",
				"assistant calls c1,c2",
				"toolResult c1",
				"toolResult c2 error",
				"user: next",
				"assistant: ok",
			]);
			const results = await fileToolResults(reopened);
			assert.equal(results.length, 2);
			assert.equal(resultText(results[0].message), "real c1");
			assert.equal(results[0].message.isError, false);
			assertUnknownResult(results[1].message, "c2");
			// The recovered result chains after the real one, on the assistant's branch.
			assert.equal(results[0].entry.parentId, call.id);
			assert.equal(results[1].entry.parentId, results[0].entry.id);

			// Reopened again and continued: nothing is recovered twice.
			const again = await openAgent(await repo.open(metadata), tool, transport);
			await drain(again.prompt("again"));
			const final = await repo.open(metadata);
			assert.equal((await fileToolResults(final)).length, 2);
			assert.deepEqual((await activeLines(final)).slice(-4), [
				"user: next",
				"assistant: ok",
				"user: again",
				"assistant: ok",
			]);
			assert.deepEqual(executions, []);
		});
	});

	it("resume after a crash mid-write: the torn result line is skipped and every call gets an unknown result", async () => {
		await withRepo(async ({ repo }) => {
			const { metadata, call } = await interruptedSession(repo, ["c1", "c2"]);
			// The process died while writing c1's result: half a line, no newline.
			const torn = JSON.stringify({
				type: "message",
				id: "torn0001",
				parentId: call.id,
				timestamp: TIME,
				message: toolResult("c1", "real c1"),
			}).slice(0, 60);
			await writeFile(metadata.filePath as string, `${await fileText(metadata)}${torn}`);
			const before = await fileText(metadata);

			const store = await repo.open(metadata);
			assert.equal(await store.getLeafId(), call.id);
			assert.equal(await fileText(metadata), before);

			const { tool, executions } = probeTool();
			const { transport, requests } = recordingTransport();
			const agent = await openAgent(store, tool, transport);
			await drain(agent.resume());
			assert.deepEqual(executions, []);
			assert.equal(requests.length, 1);
			const sentResults = requests[0].filter((message): message is ToolResultMessage => message.role === "toolResult");
			assert.deepEqual(
				sentResults.map((message) => message.toolCallId),
				["c1", "c2"],
			);
			for (const message of sentResults) assertUnknownResult(message, message.toolCallId);

			// The torn fragment stays a line of its own; the appends start on a fresh line after it.
			const text = await fileText(metadata);
			assert.ok(text.startsWith(before));
			assert.ok(text.slice(before.length).startsWith("\n"));
			const reopened = await repo.open(metadata);
			assert.ok(!(await reopened.getEntries()).some((entry) => entry.id === "torn0001"));
			assert.deepEqual(await activeLines(reopened), [
				"user: q",
				"assistant calls c1,c2",
				"toolResult c1 error",
				"toolResult c2 error",
				"assistant: ok",
			]);
			// The listing skips the torn line as the open does (it starts like a message entry).
			const listed = await repo.list();
			assert.equal(listed.length, 1);
			assert.equal(listed[0].messageCount, (await reopened.getMetadata()).messageCount);
			assert.equal(listed[0].modified, (await reopened.getMetadata()).modified);
		});
	});

	for (const stopReason of ["error", "aborted"] as const) {
		it(`an ${stopReason} reply's tool calls are not recovered`, async () => {
			await withRepo(async ({ repo }) => {
				const { metadata } = await interruptedSession(repo, ["c1"], [], stopReason);
				const { tool, executions } = probeTool();
				const { transport } = recordingTransport();
				const agent = await openAgent(await repo.open(metadata), tool, transport);
				await drain(agent.prompt("next"));
				assert.deepEqual(executions, []);
				const reopened = await repo.open(metadata);
				assert.deepEqual(await fileToolResults(reopened), []);
				assert.deepEqual((await activeLines(reopened)).slice(-2), ["user: next", "assistant: ok"]);
			});
		});
	}

	it("recovery stays on the active branch: an abandoned branch's open calls are left, a sibling's results do not count", async () => {
		await withRepo(async ({ repo }) => {
			const store = await repo.create();
			const recorder = await SessionRecorder.open(store);
			const q = await recorder.recordMessage({ role: "user", content: "q", timestamp: 1 });
			const call = await recorder.recordMessage(toolCalls(["c1"]));
			const real = await recorder.recordMessage(toolResult("c1", "real c1"));
			const answer = await recorder.recordMessage(assistant("done"));
			// Branch 2 under q: a call that never got a result, then abandoned for branch 3.
			await recorder.moveTo(q.id);
			const open = await recorder.recordMessage(toolCalls(["c9"]));
			// Branch 3: back on the first call, before its (sibling) result — the active path lacks it.
			await recorder.moveTo(call.id);
			const metadata = await store.getMetadata();
			const otherPaths = [answer.id, open.id];
			const before = await Promise.all(otherPaths.map(async (id) => (await store.getPathToRoot(id)).map((e) => e.id)));

			const { tool, executions } = probeTool();
			const { transport } = recordingTransport();
			const agent = await openAgent(await repo.open(metadata), tool, transport);
			await drain(agent.prompt("next"));
			assert.deepEqual(executions, []);

			const reopened = await repo.open(metadata);
			assert.deepEqual(await activeLines(reopened), [
				"user: q",
				"assistant calls c1",
				"toolResult c1 error",
				"user: next",
				"assistant: ok",
			]);
			const results = await fileToolResults(reopened);
			assert.deepEqual(
				results.map(({ message }) => message.toolCallId),
				["c1", "c1"],
			);
			assert.equal(results[0].entry.id, real.id);
			assert.equal(results[1].entry.parentId, call.id);
			assertUnknownResult(results[1].message, "c1");
			assert.ok(!results.some(({ message }) => message.toolCallId === "c9"));
			// The other branches are as they were.
			assert.deepEqual(
				await Promise.all(otherPaths.map(async (id) => (await reopened.getPathToRoot(id)).map((e) => e.id))),
				before,
			);
		});
	});

	it("a recovery write that fails stops the prompt before its input; the next prompt finishes the recovery once", async () => {
		await withRepo(async ({ repo, fs }) => {
			const { metadata } = await interruptedSession(repo, ["c1", "c2"]);
			const { tool, executions } = probeTool();
			const { transport, requests } = recordingTransport();
			const agent = await openAgent(await repo.open(metadata), tool, transport);

			// c1's result is written, c2's fails.
			fs.failWhen = (content) => content.includes('"toolCallId":"c2"');
			let failed = false;
			try {
				await drain(agent.prompt("next"));
			} catch {
				failed = true;
			}
			fs.failWhen = undefined;
			assert.ok(fs.failures >= 1);
			assert.equal(agent.isIdle, true);
			assert.deepEqual(executions, []);
			assert.equal(requests.length, 0, "no request over a history that still lacks a result");
			const halfway = await repo.open(metadata);
			const lines = await activeLines(halfway);
			assert.ok(!lines.includes("user: next"), "the input is not committed after an unrecovered call");
			assert.ok(!lines.includes("toolResult c2 error"));
			assert.ok(failed || lines.at(-1) !== "user: next");

			await drain(agent.prompt("next"));
			assert.deepEqual(executions, []);
			const reopened = await repo.open(metadata);
			assert.deepEqual(await activeLines(reopened), [
				"user: q",
				"assistant calls c1,c2",
				"toolResult c1 error",
				"toolResult c2 error",
				"user: next",
				"assistant: ok",
			]);
			const results = await fileToolResults(reopened);
			assert.deepEqual(
				results.map(({ message }) => message.toolCallId),
				["c1", "c2"],
			);
			for (const { message } of results) assertUnknownResult(message, message.toolCallId);
		});
	});
});

// ---------------------------------------------------------------------------
// JSONL integrity (sessions P85).
// ---------------------------------------------------------------------------

describe("P85: JSONL integrity", () => {
	it("a torn last line opens without a write; the next append starts on a fresh line and both reopen", async () => {
		await withRepo(async ({ dir, repo }) => {
			const metadata = await writeSession(
				dir,
				"torn.jsonl",
				[userLine("u1", null, "hi"), messageLine("a1", "u1", assistant("hello"))],
				'{"type":"message","id":"u2","parentId":"a1","timest',
			);
			const before = await fileText(metadata);
			const store = await repo.open(metadata);
			assert.equal(await fileText(metadata), before);
			assert.equal(await store.getLeafId(), "a1");
			assert.deepEqual(await activeLines(store), ["user: hi", "assistant: hello"]);

			await (await SessionRecorder.open(store)).recordMessage({ role: "user", content: "again", timestamp: 3 });
			const reopened = await repo.open(metadata);
			assert.deepEqual(await activeLines(reopened), ["user: hi", "assistant: hello", "user: again"]);
			const listed = await repo.list();
			assert.equal(listed.length, 1);
			assert.equal(listed[0].messageCount, 3);
			assert.deepEqual(listed[0], await reopened.getMetadata());
		});
	});

	it("an active path whose parent line was lost fails the open instead of continuing a truncated history", async () => {
		await withRepo(async ({ dir, repo }) => {
			// a1's line was corrupted mid-file; u2 still names it as its parent.
			const metadata = await writeSession(dir, "lost.jsonl", [
				userLine("u1", null, "hi"),
				'{"type":"message","id":"a1","parentId":"u1",garbage',
				userLine("u2", "a1", "more"),
			]);
			await assert.rejects(() => repo.open(metadata), sessionError("invalid_session", /a1/));
		});
	});

	for (const [name, entries] of [
		["self-parent", [userLine("u1", "u1", "hi")]],
		["two-entry cycle", [userLine("u1", "u2", "hi"), userLine("u2", "u1", "more")]],
		["cycle above a root-less tail", [userLine("u1", "u3", "a"), userLine("u2", "u1", "b"), userLine("u3", "u2", "c")]],
	] as const) {
		it(`a ${name} on the active path fails the open instead of hanging`, async () => {
			await withRepo(async ({ dir, repo }) => {
				const metadata = await writeSession(dir, "cycle.jsonl", entries);
				await assert.rejects(() => repo.open(metadata), sessionError("invalid_session", /own ancestor/));
			});
		});
	}

	it("a leaf entry that points at a missing entry fails the open", async () => {
		await withRepo(async ({ dir, repo }) => {
			const metadata = await writeSession(dir, "leaf.jsonl", [userLine("u1", null, "hi"), leafLine("l1", "gone")]);
			await assert.rejects(() => repo.open(metadata), sessionError("invalid_session", /gone/));
		});
	});

	it("duplicate entry ids fail the open", async () => {
		await withRepo(async ({ dir, repo }) => {
			const metadata = await writeSession(dir, "dup.jsonl", [
				userLine("u1", null, "hi"),
				userLine("u2", "u1", "one"),
				userLine("u2", "u1", "two"),
			]);
			await assert.rejects(() => repo.open(metadata), sessionError("invalid_session", /duplicate entry id u2/));
		});
	});

	for (const [name, line, pattern] of [
		[
			"no parentId",
			{ type: "message", id: "u2", timestamp: TIME, message: { role: "user", content: "x" } },
			/parentId/,
		],
		["a numeric parentId", { ...userLine("u2", null, "x"), parentId: 7 }, /parentId/],
		["a message entry without a message", { type: "message", id: "u2", parentId: "u1", timestamp: TIME }, /message/],
		["a message without a role", { ...userLine("u2", "u1", "x"), message: { content: "x" } }, /message/],
		["a leaf entry without a leafId", { type: "leaf", id: "l1", parentId: null, timestamp: TIME }, /leafId/],
	] as const) {
		it(`an entry line with ${name} fails the open as invalid_entry`, async () => {
			await withRepo(async ({ dir, repo }) => {
				const metadata = await writeSession(dir, "bad.jsonl", [userLine("u1", null, "hi"), line]);
				await assert.rejects(() => repo.open(metadata), sessionError("invalid_entry", pattern));
			});
		});
	}

	it("corruption off the active path: the session opens; walks into it and writes under it fail without touching the file", async () => {
		await withRepo(async ({ dir, repo }) => {
			const metadata = await writeSession(dir, "offpath.jsonl", [
				userLine("u1", null, "hi"),
				userLine("x1", "x2", "loop a"),
				userLine("x2", "x1", "loop b"),
				userLine("o1", "lost", "orphan"),
				messageLine("a1", "u1", assistant("hello")),
				leafLine("l1", "a1"),
			]);
			const store = await repo.open(metadata);
			assert.deepEqual(await activeLines(store), ["user: hi", "assistant: hello"]);
			const before = await fileText(metadata);

			await assert.rejects(() => store.getPathToRoot("x1"), sessionError("invalid_entry", /own ancestor/));
			await assert.rejects(() => store.getPathToRoot("o1"), sessionError("invalid_entry", /lost/));
			await assert.rejects(() => store.setLeafId("x2"), sessionError("invalid_entry", /own ancestor/));
			await assert.rejects(() => store.setLeafId("nowhere"), sessionError("not_found"));
			await assert.rejects(
				() => store.appendEntry(userLine("n1", "o1", "under the orphan")),
				sessionError("invalid_entry", /lost/),
			);
			assert.equal(await fileText(metadata), before);
			assert.equal(await store.getLeafId(), "a1");

			// The active branch still takes writes, and a reopen agrees.
			await (await SessionRecorder.open(store)).recordMessage({ role: "user", content: "next", timestamp: 3 });
			assert.deepEqual(await activeLines(await repo.open(metadata)), ["user: hi", "assistant: hello", "user: next"]);
		});
	});

	it("appends that would break the tree are refused before the write", async () => {
		await withRepo(async ({ repo }) => {
			const store = await repo.create();
			const recorder = await SessionRecorder.open(store);
			const u1 = await recorder.recordMessage({ role: "user", content: "hi", timestamp: 1 });
			const metadata = await store.getMetadata();
			const before = await fileText(metadata);
			await assert.rejects(
				() => store.appendEntry(userLine(u1.id, null, "same id")),
				sessionError("invalid_entry", /already taken/),
			);
			await assert.rejects(
				() => store.appendEntry(userLine("n1", "missing", "no parent")),
				sessionError("invalid_entry", /missing/),
			);
			assert.equal(await fileText(metadata), before);
			assert.deepEqual(await activeLines(await repo.open(metadata)), ["user: hi"]);
		});
	});

	it("unknown entry types stay chain links: restored past, appended after and kept in the file", async () => {
		await withRepo(async ({ dir, repo }) => {
			const future = { type: "future_thing", id: "f1", parentId: "u1", timestamp: TIME, payload: { x: 1 } };
			const futureLine = JSON.stringify(future);
			const metadata = await writeSession(dir, "future.jsonl", [
				userLine("u1", null, "hi"),
				futureLine,
				messageLine("a1", "f1", assistant("hello")),
				{ type: "future_leafless", id: "f2", parentId: "a1", timestamp: TIME },
			]);
			const store = await repo.open(metadata);
			assert.equal(await store.getLeafId(), "f2");
			assert.deepEqual(
				(await store.getPathToRoot("f2")).map((entry) => entry.id),
				["u1", "f1", "a1", "f2"],
			);
			assert.deepEqual(await activeLines(store), ["user: hi", "assistant: hello"]);

			const next = await (await SessionRecorder.open(store)).recordMessage({
				role: "user",
				content: "next",
				timestamp: 3,
			});
			assert.equal(next.parentId, "f2");
			const reopened = await repo.open(metadata);
			assert.deepEqual(await activeLines(reopened), ["user: hi", "assistant: hello", "user: next"]);
			assert.ok((await fileText(metadata)).includes(futureLine));
			assert.deepEqual(await reopened.getEntry("f1"), future);
		});
	});

	it("importing a structurally corrupt file fails and leaves no copy behind", async () => {
		await withRepo(async ({ dir }) => {
			const source = await writeSession(dir, "corrupt.jsonl", [userLine("u1", "u2", "a"), userLine("u2", "u1", "b")]);
			const target = join(dir, "imported");
			const repo = new JsonlSessionRepo(new NodeFileSystem(dir), fakePlatform([]), target, "/test");
			await assert.rejects(() => repo.importFile(source.filePath as string), sessionError("invalid_session"));
			await assert.rejects(() => readdir(target), { code: "ENOENT" });
		});
	});
});
