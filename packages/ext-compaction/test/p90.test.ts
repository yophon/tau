// P90: the editable working copy follows the session tree — a real Agent with a scripted transport,
// file and memory stores, the checkpoint journal on its own.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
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
} from "@yophon/tau-kernel";
import { NodeFileSystem } from "../../host-node/src/fs.ts";
import { fakePlatform, seededRandomBytes } from "../../kernel/test/helpers.ts";
import { CopyJournal } from "../src/editable-history.ts";
import type { ContextItem } from "../src/editable-items.ts";
import {
	createEditableContext,
	createMemoryStore,
	type EditableContextOptions,
	type EditableContextStore,
	serializeItems,
} from "../src/index.ts";

type Content = AssistantMessage["content"];
type Step = (request: readonly AgentMessage[]) => Content | string | Error;
type Item = Record<string, unknown>;
type Edits = Record<string, (items: Item[]) => Item[]>;

const dirs: string[] = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));
const newLog = () =>
	new InMemorySessionStore({ id: "s", cwd: "/", timestamp: "2026-12-14T00:00:00Z" }, seededRandomBytes());
const wire = (request: readonly AgentMessage[]) => JSON.stringify(request);
const user = (content: string): ContextItem => ({ role: "user", content, timestamp: 1 });
const RESTORED = /history changed[^"]*restored as saved at the nearest point/;
const REBUILT = /history changed[^"]*rebuilt from it/;

const failures: unknown[] = [];
const scripts: Step[][] = [];
const allStepsRan = () =>
	assert.ok(
		scripts.splice(0).every((steps) => steps.length === 0),
		"a scripted reply never ran",
	);

/** The host's file tool over the store: `rewrite` applies `edits[op]` to the stored copy. */
function rewriteTool(store: EditableContextStore, edits: Edits): Tool {
	return {
		name: "rewrite",
		description: "rewrite",
		parameters: { type: "object", properties: { op: { type: "string" } } },
		async execute(args) {
			const { items } = JSON.parse((await store.read("s")) ?? "{}") as { items: Item[] };
			await store.write("s", JSON.stringify({ items: edits[String(args.op)](items) }));
			return { content: [{ type: "text", text: "rewritten" }] };
		},
	};
}

async function open(log: InMemorySessionStore, steps: Step[], options: EditableContextOptions, edits: Edits = {}) {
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
			(api) => api.registerTool(rewriteTool(editable.store, edits)),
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
const leaf = (agent: Agent) => agent.sessionManager().getLeafId() ?? assert.fail("no leaf");
const moveTo = (agent: Agent, leafId: string) => agent.moveLeaf(() => ({ leafId }));
const rewrite = (op: string): Content => [{ type: "toolCall", id: `e-${op}`, name: "rewrite", arguments: { op } }];
const userId = (agent: Agent, text: string) =>
	agent
		.sessionManager()
		.getBranch()
		.find((entry) => entry.type === "message" && entry.message.role === "user" && entry.message.content === text)?.id ??
	assert.fail(`no user entry ${text}`);

test("P90: a fork inherits the edited copy; switching back restores each branch's, also after reopening (file store)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tau-p90-"));
	dirs.push(dir);
	const options = { fs: new NodeFileSystem(dir), path: join(dir, "transcript.json") };
	const tag: Edits = {
		tag: (items) => items.map((item) => (item.content === "one" ? { ...item, content: "ONE-A" } : item)),
	};
	const log = newLog();
	const first = await open(
		log,
		[
			() => "r1",
			() => rewrite("tag"),
			(request) => {
				assert.match(wire(request), /ONE-A/);
				return "r2";
			},
			() => "r3",
		],
		options,
		tag,
	);
	await run(first.agent, "one");
	await run(first.agent, "two");
	const fork = leaf(first.agent);
	await run(first.agent, "three");
	const tip = leaf(first.agent);

	const reopened = await open(
		log,
		[
			(request) => {
				const text = wire(request);
				assert.match(text, /ONE-A[\s\S]*r2[\s\S]*side/, "the edit made before the fork is inherited");
				assert.doesNotMatch(text, /"one"|"three"|"r3"/);
				assert.match(text, RESTORED);
				return "rs";
			},
			(request) => {
				const text = wire(request);
				assert.match(text, /ONE-A[\s\S]*three[\s\S]*r3[\s\S]*back/, "the first branch's copy comes back");
				assert.doesNotMatch(text, /"side"|"rs"|"one"/);
				assert.match(text, RESTORED);
				return "rb";
			},
		],
		options,
		tag,
	);
	await moveTo(reopened.agent, fork);
	await run(reopened.agent, "side");
	await moveTo(reopened.agent, tip);
	await run(reopened.agent, "back");
	assert.match(JSON.stringify(await log.getEntries()), /"one"/, "the log is untouched");
	allStepsRan();
});

test("P90: a pending edit survives a branch round trip and is still rolled back once refused", async () => {
	const log = newLog();
	const { agent } = await open(
		log,
		[
			() => "r1",
			() => rewrite("bad"),
			() => new Error("fetch failed: network error"),
			(request) => {
				assert.doesNotMatch(wire(request), /BAD/);
				return "rs";
			},
			(request) => {
				assert.match(wire(request), /BAD[\s\S]*again/, "the pending edit came back with its branch");
				return new HttpError(400, "messages: invalid");
			},
			(request) => {
				const text = wire(request);
				assert.doesNotMatch(text, /BAD/);
				assert.match(
					text,
					/"one"[\s\S]*"e-bad"[\s\S]*again[\s\S]*provider rejected/,
					"accepted copy, then what followed",
				);
				return "ok";
			},
		],
		{},
		{ bad: (items) => [{ role: "user", content: "BAD" }, ...items] },
	);
	await run(agent, "one");
	const base = leaf(agent);
	await run(agent, "two");
	const pending = leaf(agent);
	await moveTo(agent, base);
	await run(agent, "side");
	await moveTo(agent, pending);
	await run(agent, "again");
	allStepsRan();
});

test("P90: host edits and compactions keep copies they rewrote from coming back, also made while elsewhere", async () => {
	const store = createMemoryStore();
	const { agent } = await open(
		newLog(),
		[
			() => "r1",
			() => "r2",
			() => "rs",
			(request) => {
				const text = wire(request);
				assert.doesNotMatch(text, /SECRET/);
				assert.match(text, /REDACTED[\s\S]*r1[\s\S]*two[\s\S]*r2[\s\S]*a3/);
				assert.match(text, REBUILT);
				return "r3";
			},
			(request) => {
				// The other branch's projection has no edit: its own copy is valid there.
				assert.match(wire(request), /SECRET[\s\S]*side[\s\S]*rs[\s\S]*b2/);
				assert.match(wire(request), RESTORED);
				return "rb";
			},
			(request) => {
				const text = wire(request);
				assert.match(text, /LOG-SUMMARY[\s\S]*b2[\s\S]*rb[\s\S]*b3/);
				assert.doesNotMatch(text, /SECRET|side/);
				assert.match(text, REBUILT);
				return "rc";
			},
		],
		{ store },
	);
	await run(agent, "SECRET");
	const base = leaf(agent);
	await run(agent, "two");
	const tip = leaf(agent);
	await moveTo(agent, base);
	await run(agent, "side");
	const other = leaf(agent);
	// The host goes back and redacts the first prompt on that branch without running the agent.
	await moveTo(agent, tip);
	await agent.appendContextEdit(userId(agent, "SECRET"), { content: "REDACTED" });
	await run(agent, "a3");
	await moveTo(agent, other);
	await run(agent, "b2");
	await agent.appendCompaction({ summary: "LOG-SUMMARY", firstKeptEntryId: userId(agent, "b2"), tokensBefore: 100 });
	await run(agent, "b3");
	allStepsRan();
});

test("P90: normal appends grow the checkpoint linearly", async () => {
	const store = createMemoryStore();
	const steps: Step[] = Array.from({ length: 40 }, (_, i) => () => `reply ${i} ${"y".repeat(200)}`);
	const { agent } = await open(newLog(), steps, { store });
	const sizes: number[] = [];
	for (let i = 0; i < 40; i++) {
		await run(agent, `prompt ${i} ${"x".repeat(200)}`);
		sizes.push((await store.readCheckpoint("s"))?.length ?? 0);
	}
	const firstHalf = sizes[19] - sizes[0];
	const secondHalf = sizes[39] - sizes[20];
	assert.ok(secondHalf < firstHalf * 1.3, `growth ${firstHalf} then ${secondHalf}`);
	assert.ok(sizes[39] < 2 * ((await store.read("s")) ?? "").length, "about one copy of each item");
	allStepsRan();
});

test("P90: a P89 checkpoint is restored and upgraded", async () => {
	const log = newLog();
	const store = createMemoryStore();
	const first = await open(log, [() => "r1"], { store });
	await run(first.agent, "one");
	const legacy = { version: 1, sessionId: "s", anchor: leaf(first.agent), turns: 1, startedAt: 0 };
	await store.writeCheckpoint("s", JSON.stringify({ ...legacy, working: [user("LEGACY")], good: null, pending: null }));
	await store.write("s", serializeItems([user("LEGACY")]));
	const reopened = await open(
		log,
		[
			(request) => {
				assert.match(wire(request), /LEGACY[\s\S]*next/);
				assert.doesNotMatch(wire(request), /"one"|history changed/);
				return "r2";
			},
		],
		{ store },
	);
	await run(reopened.agent, "next");
	assert.equal(JSON.parse((await store.readCheckpoint("s")) ?? "{}").version, 2);
	allStepsRan();
});

test("P90 journal: deltas, round trip, wrong session, corrupt records and their dependents, stale hashes", () => {
	const journal = new CopyJournal("s", 0);
	journal.save({ anchor: "a", hash: "h1", working: [user("1")], good: null, pending: null });
	journal.save({ anchor: "b", hash: "h2", working: [user("1"), user("2")], good: null, pending: null });
	const c = {
		anchor: "c",
		hash: "h3",
		working: [user("E"), user("1"), user("2"), user("3")],
		good: [user("1"), user("2"), user("3")],
		pending: 1,
	};
	journal.save(c);
	journal.save(c);
	const text = JSON.stringify(journal);
	const data = JSON.parse(text);
	assert.equal(data.records.length, 3, "an unchanged copy adds no record");
	assert.deepEqual(
		data.records.map((rec: { w: { of: number | null; keep: number; add: unknown[] } }) => [
			rec.w.of,
			rec.w.keep,
			rec.w.add.length,
		]),
		[
			[null, 0, 1],
			[0, 1, 1],
			[null, 0, 4],
		],
	);
	assert.deepEqual([data.records[2].g.of, data.records[2].g.keep, data.records[2].g.add.length], [1, 2, 1]);
	const { index: _index, ...restored } = CopyJournal.parse(text, "s")?.find("c") ?? assert.fail("no record");
	assert.deepEqual(restored, c);
	assert.equal(CopyJournal.parse(text, "t"), undefined);
	assert.equal(CopyJournal.parse("{", "s"), undefined);

	for (const tamper of [
		(d: typeof data) => {
			d.records[1].w.add = [{ role: "system", content: "X" }];
		},
		(d: typeof data) => {
			d.records[1].w.keep = 5;
		},
		(d: typeof data) => {
			d.records[1].w.of = 1;
		},
	]) {
		const bad = structuredClone(data);
		tamper(bad);
		const parsed = CopyJournal.parse(JSON.stringify(bad), "s") ?? assert.fail("dropped whole");
		assert.deepEqual(parsed.find("a")?.working, [user("1")]);
		assert.equal(parsed.find("b"), undefined);
		assert.equal(parsed.find("c"), undefined, "built on the corrupt record");
		assert.equal(parsed.current(), undefined);
	}

	const checked = CopyJournal.parse(text, "s") ?? assert.fail("parse");
	checked.check(
		(anchor) =>
			new Map([
				["a", "h1"],
				["b", "rewritten"],
			]).get(anchor),
		() => true,
	);
	assert.ok(checked.find("a"));
	assert.equal(checked.find("b"), undefined, "a rewritten copy is dropped");
	const { index: _at, ...rebased } = checked.find("c") ?? assert.fail("another branch's copy built on it stays");
	assert.deepEqual(rebased, c);
	assert.equal(JSON.parse(JSON.stringify(checked)).records[1].g.of, null, "as a full copy");

	const v1 = {
		version: 1,
		sessionId: "s",
		anchor: "a",
		working: [user("L")],
		good: null,
		pending: null,
		turns: 2,
		startedAt: 5,
	};
	const legacy = CopyJournal.parse(JSON.stringify(v1), "s") ?? assert.fail("v1");
	assert.equal(legacy.turns, 2);
	assert.equal(legacy.current()?.hash, null);
	legacy.check(
		() => "hx",
		() => true,
	);
	assert.equal(legacy.current()?.hash, "hx");
	const refusedLegacy = CopyJournal.parse(JSON.stringify(v1), "s") ?? assert.fail("v1");
	refusedLegacy.check(
		() => "hx",
		() => false,
	);
	assert.equal(refusedLegacy.current(), undefined);
});
