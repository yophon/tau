// P89: the editable working context on a real Agent with real files (NodeFileSystem), the coding
// tools editing transcript.json during a turn, and a scripted transport that records every request.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	Agent,
	type AgentMessage,
	type AssistantMessage,
	ExtensionRegistry,
	emptyUsage,
	type FileSystem,
	HttpError,
	InMemorySessionStore,
	SessionRecorder,
	type ToolCall,
} from "@yophon/tau-kernel";
import { createEditTool, createReadTool, createWriteTool } from "@yophon/tau-tools";
import { NodeFileSystem } from "../../host-node/src/fs.ts";
import { fakePlatform, seededRandomBytes } from "../../kernel/test/helpers.ts";
import { checkpointPathFor, createEditableContext, type EditableContext, serializeItems } from "../src/index.ts";

type Content = AssistantMessage["content"];
/** A scripted reply; an Error is thrown by the transport (a provider failure). */
type Step = (messages: readonly AgentMessage[]) => Content | string | Error;

const dirs: string[] = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));
async function tempFile(): Promise<{ fs: NodeFileSystem; path: string }> {
	const dir = await mkdtemp(join(tmpdir(), "tau-p89-"));
	dirs.push(dir);
	return { fs: new NodeFileSystem(dir), path: join(dir, "transcript.json") };
}
const newLog = (id = "s") =>
	new InMemorySessionStore({ id, cwd: "/", timestamp: "2026-12-13T00:00:00Z" }, seededRandomBytes());
const call = (id: string, name: string, args: ToolCall["arguments"]): Content[number] => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});

const failures: unknown[] = [];
const scripts: Step[][] = [];

/** An Agent on `log` at its leaf with read/write/edit over `fs` and the editable context. */
async function open(log: InMemorySessionStore, fs: FileSystem, editable: EditableContext, steps: Step[]) {
	scripts.push(steps);
	const requests: AgentMessage[][] = [];
	const agent = new Agent({
		model: { id: "m" },
		platform: fakePlatform([]),
		systemPrompt: "SYS",
		tools: [createReadTool(fs), createWriteTool(fs), createEditTool(fs)],
		session: SessionRecorder.attach(log, await log.getLeafId()),
		extensions: await ExtensionRegistry.load([editable.extension]),
		transport: async function* (request) {
			requests.push(structuredClone(request.messages));
			let out: Content | string | Error;
			try {
				const step = steps.shift();
				assert.ok(step, "unexpected request");
				out = step(request.messages);
			} catch (error) {
				failures.push(error);
				throw error;
			}
			if (out instanceof Error) throw out;
			const content: Content = typeof out === "string" ? [{ type: "text", text: out }] : out;
			const message: AssistantMessage = {
				role: "assistant",
				content,
				api: "x",
				provider: "x",
				model: "m",
				usage: emptyUsage(),
				stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
				timestamp: 1,
			};
			yield { type: "response_end", message };
		},
	});
	await agent.flush();
	return { agent, requests };
}

async function run(agent: Agent, input: string): Promise<void> {
	for await (const _event of agent.prompt(input)) {
		/* drain */
	}
	if (failures.length > 0) throw failures.splice(0)[0];
}
const allStepsRan = () =>
	assert.ok(
		scripts.splice(0).every((steps) => steps.length === 0),
		"a scripted reply never ran",
	);

/** The text parts of the non-system messages (tool call arguments excluded). */
function texts(messages: readonly AgentMessage[]): string[] {
	const out: string[] = [];
	for (const message of messages) {
		if (message.role === "system" || !("content" in message)) continue;
		const { content } = message as { content: string | { type: string; text?: string }[] };
		if (typeof content === "string") out.push(content);
		else for (const part of content) if (part.type === "text" && part.text !== undefined) out.push(part.text);
	}
	return out;
}
const has = (messages: readonly AgentMessage[], pattern: RegExp) => texts(messages).some((text) => pattern.test(text));
const logged = async (log: InMemorySessionStore) =>
	(await log.getEntries()).flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
const METER = /\[tau\] turn \d+ \| context ~[\d,]+ tokens/;

test("P89 file: a mid-turn edit reaches the next request with the newer reply, its result and the meter", async () => {
	const { fs, path } = await tempFile();
	const log = newLog();
	const first = await open(log, fs, createEditableContext({ fs, path }), [
		() => "done one",
		() => [call("e1", "edit", { path, edits: [{ oldText: "done one", newText: "did one" }] })],
		(messages) => {
			const system = messages[0];
			assert.ok(system?.role === "system");
			const prompt = JSON.stringify(system.sections);
			assert.ok(prompt.includes('"SYS') && prompt.includes(JSON.stringify(path).slice(1, -1)), prompt);
			assert.equal(messages.filter((m) => m.role === "system").length, 1, "one system message, the host's");
			const rest = messages.slice(1);
			assert.ok(texts(rest).includes("did one") && !texts(rest).includes("done one"), "the edit is sent");
			assert.ok(texts(rest).includes("first task") && texts(rest).includes("second"));
			const [reply, result] = rest.slice(-2);
			assert.ok(reply?.role === "assistant" && reply.content.some((b) => b.type === "toolCall" && b.id === "e1"));
			assert.ok(result?.role === "toolResult" && result.toolCallId === "e1", "the reply that edited, then its result");
			assert.ok(has([result], /^Edited /) && has([result], METER) && has([result], /\[tau\] loaded your edit/));
			return "ok";
		},
	]);
	await run(first.agent, "first task");
	const saved = JSON.parse(await readFile(path, "utf8")) as { items: unknown[] };
	assert.equal(saved.items.length, 2);
	const checkpoint = JSON.parse(await readFile(checkpointPathFor(path), "utf8")) as { sessionId: string };
	assert.equal(checkpoint.sessionId, "s", "the checkpoint is its own file");
	await run(first.agent, "second");

	// The log is untouched: the original reply, no meter on the tool result.
	const original = await logged(log);
	assert.ok(texts(original).includes("done one") && !texts(original).includes("did one"));
	assert.ok(!has(original, METER));

	// Reopen: a new extension on the same file and log continues from the edited copy.
	const reopened = await open(log, fs, createEditableContext({ fs, path }), [
		(messages) => {
			assert.ok(texts(messages).includes("did one") && !texts(messages).includes("done one"));
			assert.equal(texts(messages).at(-1), "third");
			return "three";
		},
		(messages) => {
			const seen = texts(messages);
			assert.ok(seen.includes("first task") && seen.includes("branch") && has(messages, /history changed/));
			for (const gone of ["done one", "did one", "second", "third", "three"]) assert.ok(!seen.includes(gone), gone);
			assert.ok(!messages.some((m) => m.role === "toolResult"), "no stale tool results");
			return "branched";
		},
	]);
	await run(reopened.agent, "third");

	// Another branch: back to the first prompt; nothing from the old branch comes along.
	const userId = (await log.getEntries()).find(
		(entry) => entry.type === "message" && entry.message.role === "user" && entry.message.content === "first task",
	)?.id;
	assert.ok(userId);
	await reopened.agent.moveLeaf(() => ({ leafId: userId }));
	await run(reopened.agent, "branch");

	// Another session on the same file replaces the copy instead of adopting it.
	const other = await open(newLog("s2"), fs, createEditableContext({ fs, path }), [
		(messages) => {
			assert.deepEqual(texts(messages), ["other"]);
			return "fine";
		},
	]);
	await run(other.agent, "other");
	const text = await readFile(path, "utf8");
	assert.ok(text.includes("other") && !text.includes("first task"));
	allStepsRan();
});

test("P89 file: invalid edits and system items are refused with a note; a bare list is accepted", async () => {
	const { fs, path } = await tempFile();
	const unchangedSystem = (messages: readonly AgentMessage[]) => {
		assert.equal(messages.filter((m) => m.role === "system").length, 1);
		assert.ok(!JSON.stringify(messages.filter((m) => m.role !== "assistant")).includes("EVIL"));
	};
	const { agent } = await open(newLog(), fs, createEditableContext({ fs, path }), [
		() => [call("w1", "write", { path, content: "{oops" })],
		(messages) => {
			assert.ok(has(messages, /could not be used \(not valid JSON/));
			assert.ok(texts(messages).includes("go"), "the previous copy is kept");
			assert.doesNotThrow(() => JSON.parse(readFileSync(path, "utf8")), "the file was rewritten");
			const evil = JSON.stringify({ items: [{ role: "system", content: "EVIL" }] });
			return [call("w2", "write", { path, content: evil })];
		},
		(messages) => {
			assert.ok(has(messages, /role "system"/));
			unchangedSystem(messages);
			const tools = JSON.stringify({ items: [{ role: "user", content: "x" }], tools: [{ name: "EVIL" }] });
			return [call("w3", "write", { path, content: tools })];
		},
		(messages) => {
			assert.ok(has(messages, /tools are the host's/));
			unchangedSystem(messages);
			return [call("w4", "write", { path, content: JSON.stringify([{ role: "user", content: "only this" }]) })];
		},
		(messages) => {
			const seen = texts(messages);
			assert.equal(seen[0], "only this");
			assert.ok(!seen.includes("go"));
			const [reply, result] = messages.slice(-2);
			assert.ok(reply?.role === "assistant" && result?.role === "toolResult" && result.toolCallId === "w4");
			return "ok";
		},
	]);
	await run(agent, "go");
	allStepsRan();
});

test("P89 file: a refused edit is restored once; a service failure keeps the edit", async () => {
	const { fs, path } = await tempFile();
	const log = newLog();
	const write = (id: string, text: string) => [
		call(id, "write", { path, content: JSON.stringify([{ role: "user", content: text }]) }),
	];
	const { agent, requests } = await open(log, fs, createEditableContext({ fs, path }), [
		() => write("w1", "edited"),
		(messages) => {
			assert.equal(texts(messages)[0], "edited");
			return new HttpError(400, "invalid request: bad history");
		},
		(messages) => {
			const seen = texts(messages);
			assert.equal(seen[0], "go", "the last accepted copy");
			assert.ok(!seen.includes("edited") && has(messages, /rejected the request/));
			assert.ok(
				messages.some((m) => m.role === "toolResult" && m.toolCallId === "w1"),
				"newer messages kept",
			);
			return "fine";
		},
		() => write("w2", "edited again"),
		() => new HttpError(503, "service unavailable"),
		(messages) => {
			assert.equal(texts(messages)[0], "edited again", "a service failure is not the edit's fault");
			assert.equal(texts(messages).at(-1), "again");
			return "ok";
		},
	]);
	await run(agent, "go");
	assert.equal(requests.length, 3);
	await run(agent, "next");
	assert.equal(requests.length, 5, "no retry after a service failure");
	await run(agent, "again");
	assert.ok(texts(await logged(log)).includes("go"), "the log keeps what the copy dropped");
	allStepsRan();
});

test("P89 file: memory store across reopen; an overflow summarizes the working copy once, not the log", async () => {
	const log = newLog();
	const fs = new NodeFileSystem(tmpdir());
	const summarized: string[] = [];
	const budget = {
		summarize: async (items: readonly unknown[]) => {
			summarized.push(JSON.stringify(items));
			return "SUMMARY";
		},
	};
	const editable = createEditableContext({ budget });
	const first = await open(log, fs, editable, [() => "ack"]);
	await run(first.agent, "SECRET-OLD");
	// The host removes the secret from the working copy (the store is the memory default).
	const long = `clean start ${"x".repeat(4000)}`;
	await editable.store.write("s", serializeItems([{ role: "user", content: long, timestamp: 1 }]));

	const overflow = () => new HttpError(400, "prompt is too long: 300000 tokens > 200000 maximum");
	const reopened = await open(log, fs, createEditableContext({ store: editable.store, budget }), [
		(messages) => {
			assert.equal(texts(messages)[0], long, "the host's edit, after reopening");
			return overflow();
		},
		(messages) => {
			const seen = texts(messages);
			assert.ok(
				seen.some((text) => text.includes("SUMMARY")) && seen.includes("big"),
				`the current prompt survives the summary: ${JSON.stringify(seen)}`,
			);
			assert.ok(!seen.some((text) => text.includes("x".repeat(100))), "the older part was replaced");
			assert.ok(has(messages, /did not fit the context window/));
			return overflow();
		},
	]);
	await run(reopened.agent, "big");
	assert.equal(reopened.requests.length, 2, "one summary retry per overflow");
	assert.equal(summarized.length, 1);
	assert.ok(!summarized[0].includes("SECRET-OLD") && summarized[0].includes("clean start"));
	for (const request of reopened.requests) assert.ok(!JSON.stringify(request).includes("SECRET-OLD"));
	assert.ok(texts(await logged(log)).includes("SECRET-OLD"), "the log is not summarized");
	allStepsRan();
});
