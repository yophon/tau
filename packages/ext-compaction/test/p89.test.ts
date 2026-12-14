// P89: the editable working context on a real Agent with a scripted transport (memory store; the
// file store and reopening from files are p89-files' concern).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentMessage,
	type AssistantMessage,
	ExtensionRegistry,
	emptyUsage,
	HttpError,
	InMemorySessionStore,
	SessionRecorder,
	type Tool,
	type ToolCall,
} from "@yophon/tau-kernel";
import { fakePlatform, seededRandomBytes } from "../../kernel/test/helpers.ts";
import {
	createEditableContext,
	createMemoryStore,
	type EditableContextOptions,
	type EditableContextStore,
} from "../src/index.ts";

type Content = AssistantMessage["content"];
/** A scripted reply: content, text, or an error the transport throws. */
type Step = (request: readonly AgentMessage[]) => Content | string | Error;
type Item = Record<string, unknown>;

const call = (id: string, name: string, args: ToolCall["arguments"] = {}): Content[number] => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
const newLog = (id = "s") =>
	new InMemorySessionStore({ id, cwd: "/", timestamp: "2026-12-14T00:00:00Z" }, seededRandomBytes());
const wire = (request: readonly AgentMessage[]) => JSON.stringify(request);
const tooLong = () => new HttpError(400, "prompt is too long: 300000 tokens > 200000 maximum");

const failures: unknown[] = [];
const scripts: Step[][] = [];
const allStepsRan = () =>
	assert.ok(
		scripts.splice(0).every((steps) => steps.length === 0),
		"a scripted reply never ran",
	);

/** The host's file tool, for the memory store: `rewrite` applies `edits[op]` to the stored working copy. */
function rewriteTool(store: EditableContextStore, edits: Record<string, (items: Item[]) => unknown>): Tool {
	return {
		name: "rewrite",
		description: "rewrite",
		parameters: { type: "object", properties: { op: { type: "string" } } },
		async execute(args, _signal, _onUpdate, ctx) {
			const id = ctx?.sessionManager?.getSessionId() ?? "";
			const { items } = JSON.parse((await store.read(id)) ?? "{}") as { items: Item[] };
			const edited = edits[String(args.op)](items);
			await store.write(id, typeof edited === "string" ? edited : JSON.stringify({ items: edited }));
			return { content: [{ type: "text", text: "rewritten" }] };
		},
	};
}
const read: Tool = {
	name: "read",
	description: "read",
	parameters: { type: "object", properties: {} },
	execute: async (args) => ({
		content: [{ type: "text", text: args.large ? `${"a".repeat(8000)}MIDDLE${"z".repeat(8000)}` : "FILE-A" }],
		details: { host: "HOST-ONLY" },
	}),
};

async function open(
	log: InMemorySessionStore,
	steps: Step[],
	options: EditableContextOptions,
	edits: Record<string, (items: Item[]) => unknown> = {},
): Promise<{ agent: Agent; store: EditableContextStore; requests: AgentMessage[][] }> {
	scripts.push(steps);
	const editable = createEditableContext(options);
	const requests: AgentMessage[][] = [];
	const agent = new Agent({
		model: { id: "m" },
		systemPrompt: "BASE",
		platform: fakePlatform([]),
		session: SessionRecorder.attach(log, await log.getLeafId()),
		extensions: await ExtensionRegistry.load([
			editable.extension,
			(api) => {
				api.registerTool(read);
				api.registerTool(rewriteTool(editable.store, edits));
			},
		]),
		transport: async function* (request) {
			requests.push([...request.messages]);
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
			const toolUse = content.some((block) => block.type === "toolCall");
			const message: AssistantMessage = {
				role: "assistant",
				content,
				api: "x",
				provider: "x",
				model: "m",
				usage: emptyUsage(),
				stopReason: toolUse ? "toolUse" : "stop",
				timestamp: 1,
			};
			yield { type: "response_end", message };
		},
	});
	await agent.flush();
	return { agent, store: editable.store, requests };
}

async function run(agent: Agent, input: string): Promise<void> {
	for await (const _event of agent.prompt(input)) {
		/* drain */
	}
	if (failures.length > 0) throw failures.splice(0)[0];
}
const logText = async (log: InMemorySessionStore) => JSON.stringify(await log.getEntries());
const userText = (text: string) => ({ role: "user", content: text });

test("P89: edits apply before the request and mid-turn, newer messages stay, the log and system stay the host's", async () => {
	const log = newLog();
	const dropRead = (items: Item[]) => items.filter((item) => !wire([item as unknown as AgentMessage]).includes("c1"));
	const { agent, store } = await open(
		log,
		[
			(request) => {
				assert.equal(request[0]?.role, "system", "the current system message leads");
				assert.match(wire(request), /BASE/);
				return [call("c1", "read")];
			},
			(request) => {
				assert.match(wire(request), /FILE-A/);
				assert.doesNotMatch(wire(request), /HOST-ONLY/, "host-only result fields stay in the log");
				assert.match(
					wire(request),
					/\[tau\] turn 1 \| context ~[\d,]+ tokens \| total in 0 \(cached 0\) out 0 \| [\d.]+ min elapsed"/,
					"meter on the tool turn's last result",
				);
				return "first done";
			},
			// Second prompt: the model drops the read from its copy during the turn.
			() => [call("e1", "rewrite", { op: "dropRead" })],
			(request) => {
				const text = wire(request);
				assert.doesNotMatch(text, /FILE-A|"c1"/, "the edit applies within the turn");
				assert.match(text, /"e1"[\s\S]*rewritten/, "the turn's call and result follow the edit");
				assert.match(text, /loaded your edit of the working context \(\d+ -> \d+ items, 2 newer kept after it\)/);
				return "dropped";
			},
			// Third prompt: a system message and a broken pair are not edits it may make.
			() => [call("e2", "rewrite", { op: "system" })],
			(request) => {
				assert.equal(request.filter((m) => m.role === "system").length, 1);
				assert.doesNotMatch(wire(request), /HACKED/);
				assert.match(wire(request), /could not be used \(items\[0\] has role \\"system\\"/);
				return "kept";
			},
		],
		{},
		{ dropRead, system: (items) => [{ role: "system", content: "HACKED" }, ...items] },
	);
	await run(agent, "one");
	await run(agent, "two");
	await run(agent, "three");
	// The log keeps everything the model dropped; the stored copy is the model's.
	assert.match(await logText(log), /FILE-A[\s\S]*HOST-ONLY/);
	const copy = (await store.read("s")) ?? "";
	assert.doesNotMatch(copy, /FILE-A|HACKED|HOST-ONLY/);
	assert.match(copy, /kept/);
	allStepsRan();
});

test("P89: a refused edit is restored once with a note; a network failure or a second refusal is not retried", async () => {
	const log = newLog();
	const bad = (items: Item[]) => [userText("BAD"), ...items];
	const keep = (items: Item[]) => [userText("KEEP"), ...items];
	const refuse = (request: readonly AgentMessage[]) =>
		wire(request).includes("BAD") ? new HttpError(400, "messages: invalid") : undefined;
	const { agent, requests } = await open(
		log,
		[
			() => "hello",
			() => [call("e1", "rewrite", { op: "bad" })],
			(request) => refuse(request) ?? assert.fail("the edit should be in this request"),
			(request) => {
				assert.doesNotMatch(wire(request), /"BAD"/);
				assert.match(wire(request), /provider rejected the request built from your edited working context \(HTTP 400/);
				assert.match(wire(request), /"e1"/, "the turn's own messages survive the restore");
				return "recovered";
			},
			// A network failure is not the edit's fault: it stays.
			() => [call("e2", "rewrite", { op: "keep" })],
			() => new Error("fetch failed: network error"),
			(request) => {
				assert.match(wire(request), /KEEP/);
				return "still there";
			},
			// The restored copy refused too: no second restore.
			() => [call("e3", "rewrite", { op: "bad" })],
			() => new HttpError(400, "messages: invalid"),
			() => new HttpError(400, "messages: invalid"),
		],
		{},
		{ bad, keep },
	);
	await run(agent, "hi");
	await run(agent, "edit");
	assert.equal(requests.length, 4);
	await run(agent, "net");
	await run(agent, "again");
	await run(agent, "bad again");
	assert.equal(requests.length, 10);
	allStepsRan();
});

test("P89: a refused empty edit made right after an accepted one restores that one with what followed, once; the meter counts the copy", async () => {
	const log = newLog();
	const count = (text: string, part: string) => text.split(part).length - 1;
	const contextTokens = (text: string) => Number(/context ~([\d,]+)/.exec(text)?.[1].replace(/,/g, ""));
	const { agent } = await open(
		log,
		[
			() => "hello",
			// Edit B drops the large first prompt.
			() => [call("e1", "rewrite", { op: "dropFirst" })],
			(request) => {
				const text = wire(request);
				assert.doesNotMatch(text, /FIRST/);
				assert.ok(contextTokens(text) < 1000, "the meter measures the edited copy, not the log");
				// B goes through; this turn makes the empty edit C.
				return [call("e2", "rewrite", { op: "empty" })];
			},
			(request) => {
				assert.doesNotMatch(wire(request), /"e1"/, "the empty edit applies");
				return new HttpError(400, "messages: invalid");
			},
			(request) => {
				const text = wire(request);
				assert.doesNotMatch(text, /FIRST/, "B is restored, not the copy before it");
				assert.match(text, /"edit"[\s\S]*"id":"e1"[\s\S]*"id":"e2"[\s\S]*provider rejected/);
				for (const id of ["e1", "e2"]) {
					assert.equal(count(text, `"id":"${id}"`), 1);
					assert.equal(count(text, `"toolCallId":"${id}"`), 1);
				}
				return "recovered";
			},
		],
		{},
		{ dropFirst: (items) => items.filter((item) => !wire([item as never]).includes("FIRST")), empty: () => [] },
	);
	await run(agent, `FIRST ${"x".repeat(40000)}`);
	await run(agent, "edit");
	assert.match(await logText(log), /FIRST/);
	allStepsRan();
});

test("P89: a malformed checkpoint is discarded; a host's edit of a message already in the copy rebuilds it", async () => {
	const hacked = [{ role: "system", content: "HACKED" }];
	const bad = [
		{ anchor: null, working: hacked, good: null, pending: null },
		{ anchor: null, working: [userText("OLD")], good: hacked, pending: 0 },
		{ anchor: null, working: [{ ...userText("OLD"), tools: [] }], good: null, pending: null },
	];
	for (const [index, fields] of bad.entries()) {
		const store = createMemoryStore();
		await store.writeCheckpoint("s", JSON.stringify({ version: 1, sessionId: "s", turns: 0, startedAt: 0, ...fields }));
		const { agent } = await open(
			newLog(),
			[
				(request) => {
					assert.equal(request.filter((m) => m.role === "system").length, 1, `checkpoint ${index}`);
					assert.doesNotMatch(wire(request), /HACKED|OLD/, `checkpoint ${index}`);
					return "fresh";
				},
			],
			{ store },
		);
		await run(agent, "hi");
	}

	const store = createMemoryStore();
	const { agent } = await open(
		newLog(),
		[
			() => "r1",
			(request) => {
				const text = wire(request);
				assert.doesNotMatch(text, /SECRET/);
				assert.match(text, /REDACTED[\s\S]*r1[\s\S]*two[\s\S]*history changed/);
				return "r2";
			},
		],
		{ store },
	);
	await run(agent, "SECRET");
	const secretId = agent
		.sessionManager()
		.getBranch()
		.find((entry) => entry.type === "message" && entry.message.role === "user")?.id;
	assert.ok(secretId);
	await agent.appendContextEdit(secretId, { content: "REDACTED" });
	await run(agent, "two");
	assert.doesNotMatch(`${await store.read("s")}${await store.readCheckpoint("s")}`, /SECRET/);
	allStepsRan();
});

test("P89: branches rebuild the copy, sessions stay apart, a reopened agent adopts an edit made meanwhile", async () => {
	const log = newLog();
	const store = createMemoryStore();
	const shared = { store };
	const first = await open(log, [() => "r1", () => "r2"], shared);
	await run(first.agent, "one");
	await run(first.agent, "two");
	const userId = first.agent
		.sessionManager()
		.getBranch()
		.find((entry) => entry.type === "message" && entry.message.role === "user")?.id;
	assert.ok(userId);

	// A sibling branch: nothing of the other branch comes along.
	const branch = await open(
		log,
		[
			(request) => {
				const text = wire(request);
				assert.match(text, /one[\s\S]*side/);
				assert.doesNotMatch(text, /two|r2/);
				assert.match(text, /history changed/);
				return "r3";
			},
		],
		shared,
	);
	await branch.agent.moveLeaf(() => ({ leafId: userId }));
	await run(branch.agent, "side");

	// The host edits the copy between runs; a new agent on the same log and store adopts it.
	const text = (await store.read("s")) ?? "";
	await store.write("s", text.replace('"one"', '"ONE-EDITED"'));
	const reopened = await open(
		log,
		[
			(request) => {
				assert.match(wire(request), /ONE-EDITED[\s\S]*side[\s\S]*r3[\s\S]*more/);
				return "r4";
			},
		],
		shared,
	);
	await run(reopened.agent, "more");

	// Another session on the same store sees none of it.
	const other = await open(
		newLog("t"),
		[
			(request) => {
				assert.doesNotMatch(wire(request), /one|ONE|side/i);
				return "fresh";
			},
		],
		shared,
	);
	await run(other.agent, "hello");
	assert.doesNotMatch((await store.read("t")) ?? "", /ONE/);
	allStepsRan();
});

test("P89: an overflow summarizes the working copy once and runs the turn again; budget false leaves it", async () => {
	const big = "x".repeat(4000);
	const summaries: number[] = [];
	const budget = {
		summarize: async (items: readonly unknown[]) => {
			summaries.push(items.length);
			return "EARLIER";
		},
	};
	const { agent, requests } = await open(
		newLog(),
		[
			() => "r1",
			() => tooLong(),
			(request) => {
				assert.doesNotMatch(wire(request), /xxxx/, "history summarized, not resent");
				assert.match(wire(request), /EARLIER[\s\S]*did not fit the context window/);
				return tooLong();
			},
			(request) => {
				assert.match(wire(request), /EARLIER[\s\S]*three/);
				assert.doesNotMatch(wire(request), /xxxx/);
				return "fits";
			},
		],
		{ budget },
	);
	await run(agent, big);
	await run(agent, "two");
	assert.equal(requests.length, 3, "one summarize-and-retry per overflow");
	assert.deepEqual(summaries, [2]);
	await run(agent, "three");

	const off = await open(newLog(), [() => "r1", () => tooLong()], { budget: false });
	await run(off.agent, big);
	await run(off.agent, "two");
	assert.equal(off.requests.length, 2);
	allStepsRan();
});

test("P89: options are checked", () => {
	const store = createEditableContext().store;
	assert.throws(() => createEditableContext({ store, path: "/w.json" }), TypeError);
	assert.throws(() => createEditableContext({ fs: {} as never }), TypeError);
	assert.equal(createEditableContext({ path: "/w.json" }).store.path, "/w.json");
});

test("P91: refusing a mid-task summary restores every tool pair and the original request once", async () => {
	const input = "keep this exact request";
	const log = newLog();
	const large = "x".repeat(12000);
	const { agent, requests } = await open(
		log,
		[
			() => [call("early", "read", { path: large })],
			() => [call("recent", "read")],
			() => tooLong(),
			(request) => {
				const text = wire(request);
				assert.match(text, /keep this exact request[\s\S]*SHORT[\s\S]*recent/);
				assert.doesNotMatch(text, /xxxx/);
				return new HttpError(400, "messages: invalid");
			},
			(request) => {
				const text = wire(request);
				assert.ok(text.includes(large));
				assert.doesNotMatch(text, /SHORT/);
				assert.equal(text.split(input).length, 2);
				for (const id of ["early", "recent"]) {
					assert.equal(text.split(`"id":"${id}"`).length, 2);
					assert.equal(text.split(`"toolCallId":"${id}"`).length, 2);
				}
				return "finished";
			},
		],
		{ budget: { summarize: async () => "SHORT" } },
	);
	await run(agent, input);
	assert.equal(requests.length, 5);
	assert.ok((await logText(log)).includes(large));
	allStepsRan();
});

test("P91: a real agent can page from the preview without storing the full output in its copy", async () => {
	const log = newLog();
	const { agent, store } = await open(
		log,
		[
			() => [call("big", "read", { large: true })],
			(request) => {
				const last = request.at(-1);
				assert.ok(last?.role === "toolResult" && last.content[0]?.type === "text");
				assert.doesNotMatch(wire(request), /MIDDLE|HOST-ONLY/);
				assert.match(wire(request), /\[tau\] turn 1/);
				const id = /read_tool_result with id "([^"]+)"/.exec(last.content[0].text)?.[1];
				assert.ok(id);
				return [call("page", "read_tool_result", { id, offset: 8000, maxChars: 6 })];
			},
			(request) => {
				assert.match(wire(request), /MIDDLE/);
				assert.doesNotMatch(wire(request), /HOST-ONLY/);
				return "finished";
			},
		],
		{ results: { thresholdTokens: 1000 } },
	);
	await run(agent, "inspect the middle");
	assert.ok((await logText(log)).includes("a".repeat(8000)));
	assert.ok(!(await store.read("s"))?.includes("a".repeat(8000)));
	allStepsRan();
});
