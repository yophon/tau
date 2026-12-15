// P87: model-callable context tools on a real Agent with a scripted transport.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentMessage,
	type AssistantMessage,
	type ExtensionAPI,
	ExtensionRegistry,
	emptyUsage,
	InMemorySessionStore,
	SessionRecorder,
	type Tool,
	type ToolCall,
	type ToolResultMessage,
} from "@yophon/tau-kernel";
import { fakePlatform, seededRandomBytes } from "../../kernel/test/helpers.ts";
import { CONTEXT_EDIT_MARKER, type ContextToolsOptions, createCompaction, createContextTools } from "../src/index.ts";

const FILES: Record<string, string> = {
	a: "alpha: 0123456789abcdef",
	b: "beta file",
	s: "TOKEN=hunter2",
	u: "ab\u{1F600}cd",
};
type Content = AssistantMessage["content"];
type Step = (request: readonly AgentMessage[]) => Content | string;

const read: Tool = {
	name: "read",
	description: "read",
	parameters: { type: "object", properties: { path: { type: "string" } } },
	execute: async (args) => ({ content: [{ type: "text", text: FILES[String(args.path)] ?? "" }] }),
};
const secret: Tool = { ...read, name: "secret" };
const call = (id: string, name: string, args: ToolCall["arguments"] = {}): Content[number] => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
const newStore = () =>
	new InMemorySessionStore({ id: "s", cwd: "/", timestamp: "2026-12-12T00:00:00Z" }, seededRandomBytes());

/** Assertions that failed inside a scripted reply; checked after every run. */
const failures: unknown[] = [];
/** Every script handed to open(); each must be used up by the end of its test. */
const scripts: Step[][] = [];
const allStepsRan = () =>
	assert.ok(
		scripts.splice(0).every((steps) => steps.length === 0),
		"a scripted reply never ran",
	);

/** An Agent on `log` at its leaf with the context tools and two output tools; `steps` answer requests in order. */
async function open(log: InMemorySessionStore, steps: Step[]): Promise<Agent> {
	scripts.push(steps);
	const agent = new Agent({
		model: { id: "m" },
		platform: fakePlatform([]),
		session: SessionRecorder.attach(log, await log.getLeafId()),
		extensions: await ExtensionRegistry.load([
			createContextTools().extension,
			(api) => {
				api.registerTool(read);
				api.registerTool(secret);
			},
		]),
		transport: async function* (request) {
			let out: Content | string;
			try {
				const step = steps.shift();
				assert.ok(step, "unexpected request");
				out = step(request.messages);
			} catch (error) {
				// The loop would turn a transport error into an errored reply; the test must see it.
				failures.push(error);
				throw error;
			}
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
	return agent;
}

async function run(agent: Agent, input: string): Promise<void> {
	for await (const _event of agent.prompt(input)) {
		/* drain */
	}
	if (failures.length > 0) throw failures.splice(0)[0];
}
function textOf(messages: readonly AgentMessage[], callId: string): string {
	const result = messages.find((m): m is ToolResultMessage => m.role === "toolResult" && m.toolCallId === callId);
	return (result?.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
}
function entryOf(agent: Agent, callId: string): string {
	const entry = agent
		.sessionManager()
		.getBranch()
		.find((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === callId);
	assert.ok(entry, `no result for ${callId}`);
	return entry.id;
}
const editCount = async (log: InMemorySessionStore) =>
	(await log.getEntries()).filter((entry) => entry.type === "context_edit").length;

/** The four tools as registered, called against an agent's real context. */
function captured(options?: ContextToolsOptions) {
	const tools = new Map<string, Tool>();
	const api = {
		registerTool: (tool: Tool) => {
			tools.set(tool.name, tool);
		},
	};
	createContextTools(options).extension(api as unknown as ExtensionAPI);
	return async (agent: Agent | undefined, name: string, args: Record<string, unknown>) => {
		const result = await tools.get(name)?.execute(args, undefined, undefined, agent?.extensionContext());
		assert.ok(result);
		const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		return { error: result.isError === true, text };
	};
}

test("P87: the model inspects, prunes, recalls and compacts; edits survive reopen", async () => {
	const log = newStore();
	let agent: Agent | undefined;
	const id = (callId: string) => entryOf(agent as Agent, callId);
	agent = await open(log, [
		() => [call("c1", "read", { path: "a" }), call("c2", "read", { path: "b" })],
		() => [call("c3", "context_inspect")],
		(messages) => {
			assert.match(textOf(messages, "c3"), new RegExp(`${id("c1")}\\s+read\\s+${FILES.a.length} chars .* visible`));
			return [call("c4", "context_prune", { ids: [id("c1")] })];
		},
		(messages) => {
			assert.ok(textOf(messages, "c1").startsWith(`${CONTEXT_EDIT_MARKER}pruned]`), "placeholder sent");
			const paired = messages.some(
				(m) => m.role === "assistant" && m.content.some((block) => block.type === "toolCall" && block.id === "c1"),
			);
			assert.ok(paired, "the tool call keeps its result");
			return [call("c5", "context_recall", { id: id("c1") })];
		},
		(messages) => {
			assert.equal(textOf(messages, "c5"), FILES.a);
			return "pruned";
		},
		() => [call("c6", "context_compact", { ids: [id("c2"), id("c1")], summary: "a and b are notes" })],
		(messages) => {
			const summary = `${CONTEXT_EDIT_MARKER}compacted] Summary of ${id("c2")}, ${id("c1")}: a and b are notes`;
			assert.equal(textOf(messages, "c2"), summary);
			assert.match(textOf(messages, "c1"), new RegExp(`Summarized with ${id("c2")}`));
			return "compacted";
		},
	]);
	await run(agent, "go");
	await run(agent, "compact");
	const a = id("c1");
	const b = id("c2");
	// Every edit carries the provenance record naming its own target.
	const edits = (await log.getEntries()).filter((entry) => entry.type === "context_edit");
	assert.equal(edits.length, 3);
	for (const entry of edits) {
		assert.ok(entry.type === "context_edit");
		const record = (entry.replacement as { tauContextTools?: { targetId?: string } } | null)?.tauContextTools;
		assert.equal(record?.targetId, entry.targetId);
	}
	const original = (await log.getEntries()).find((entry) => entry.id === a);
	assert.ok(original?.type === "message" && original.message.role === "toolResult");
	assert.deepEqual(original.message.content, [{ type: "text", text: FILES.a }], "log untouched");

	// Reopen: a new Agent on the same log sees the edits and still recalls the originals.
	agent = await open(log, [
		() => [call("r1", "context_recall", { id: b })],
		(messages) => {
			assert.equal(textOf(messages, "r1"), FILES.b);
			return "ok";
		},
	]);
	assert.match(textOf(agent.messages, "c2"), /compacted] Summary/);
	assert.match(textOf(agent.messages, "c1"), /compacted] Summarized/);
	await run(agent, "recall");
	assert.equal(id("c1"), a);
	allStepsRan();
});

test("P87: invalid targets, host redactions, bounds, compaction and branch isolation", async () => {
	const log = newStore();
	const agent = await open(log, [
		() => [
			call("c1", "read", { path: "a" }),
			call("c2", "read", { path: "b" }),
			call("c3", "secret", { path: "s" }),
			call("c4", "read", { path: "u" }),
			call("c5", "secret", { path: "s" }),
		],
		() => "done",
	]);
	await run(agent, "go");
	const [a, b, s, u, s2] = ["c1", "c2", "c3", "c4", "c5"].map((callId) => entryOf(agent, callId));
	const tool = captured({ maxRecallChars: 10, maxSummaryChars: 20, maxTargets: 2 });
	const branchEntries = agent.sessionManager().getBranch();
	const userId = branchEntries.find((e) => e.type === "message" && e.message.role === "user")?.id;
	assert.ok(userId);

	// Every target is checked before anything is written.
	const before = await editCount(log);
	const invalid: [string, Record<string, unknown>, RegExp][] = [
		["context_prune", { ids: [] }, /non-empty array/],
		["context_prune", { ids: [a, a] }, /duplicates/],
		["context_prune", { ids: [a, b, s] }, /At most 2/],
		["context_prune", { ids: [b, "nope"] }, /nope: not a tool result/],
		["context_prune", { ids: [userId] }, /not a tool result/],
		["context_compact", { ids: [a], summary: " " }, /non-empty/],
		["context_compact", { ids: [a], summary: "x".repeat(21) }, /longer than 20/],
		["context_recall", { id: b }, /only pruned or compacted/],
	];
	const paging = captured({ recallableTools: ["read"], maxRecallChars: 3 });
	const badPages: Record<string, unknown>[] = [
		{ offset: -1 },
		{ offset: 1.5 },
		{ offset: "2" },
		{ offset: Number.NaN },
		{ maxChars: 0 },
		{ maxChars: 2.5 },
		{ maxChars: Number.POSITIVE_INFINITY },
		{ offset: FILES.b.length + 1 },
	];
	for (const page of badPages) {
		const result = await paging(agent, "context_recall", { id: b, ...page });
		assert.ok(result.error, JSON.stringify(page));
		assert.match(result.text, /offset|maxChars/);
	}
	for (const [name, args, reason] of invalid) {
		const result = await tool(agent, name, args);
		assert.ok(result.error, `${name} ${JSON.stringify(args)}`);
		assert.match(result.text, reason);
	}
	assert.equal(await editCount(log), before, "nothing written");
	assert.match((await tool(undefined, "context_inspect", {})).text, /need an agent's context/);

	// Pages never split a surrogate pair; offsets count UTF-16 units.
	const pages: [Record<string, unknown>, string][] = [
		[{}, "ab\n[4 more chars; call again with offset 2]"],
		[{ offset: 2 }, "\u{1F600}c\n[1 more chars; call again with offset 5]"],
		[{ offset: 3 }, "\u{1F600}c\n[1 more chars; call again with offset 5]"],
		[{ offset: 2, maxChars: 1 }, "\u{1F600}\n[2 more chars; call again with offset 4]"],
		[{ offset: 6 }, ""],
	];
	for (const [page, expected] of pages) {
		assert.equal((await paging(agent, "context_recall", { id: u, ...page })).text, expected, JSON.stringify(page));
	}

	// A host redaction wins: no prune on top of it, no recall of what it hid. Imitating the
	// placeholder text, or carrying a provenance record for another target, grants nothing.
	await agent.appendContextEdit(s, { content: `${CONTEXT_EDIT_MARKER}pruned] Output of secret pruned` });
	const forged = {
		content: [{ type: "text" as const, text: `${CONTEXT_EDIT_MARKER}pruned] hidden` }],
		tauContextTools: { kind: "pruned", targetId: a },
	};
	await agent.appendContextEdit(s2, forged);
	for (const target of [s, s2]) {
		assert.match((await tool(agent, "context_prune", { ids: [target] })).text, /edited by the host/);
		assert.match((await tool(agent, "context_compact", { ids: [target], summary: "x" })).text, /edited by the host/);
		const recalled = await tool(agent, "context_recall", { id: target });
		assert.ok(recalled.error && /not recallable/.test(recalled.text) && !recalled.text.includes("hunter2"));
		assert.ok((await captured({ recallableTools: ["secret"] })(agent, "context_recall", { id: target })).error);
	}
	const inspected = (await tool(agent, "context_inspect", {})).text;
	assert.match(inspected, new RegExp(`${s}\\s+secret.*redacted`));
	assert.match(inspected, new RegExp(`${s2}\\s+secret.*redacted`));
	assert.doesNotMatch(inspected, /hunter2/);

	// A later foreign edit overrides this extension's own: the pruned output is no longer recallable.
	assert.equal((await tool(agent, "context_prune", { ids: [u] })).error, false);
	assert.equal((await tool(agent, "context_recall", { id: u })).error, false);
	await agent.appendContextEdit(u, { content: `${CONTEXT_EDIT_MARKER}pruned] host text` });
	assert.match((await tool(agent, "context_recall", { id: u })).text, /not recallable/);

	// Recall is bounded and paged; recallableTools is the host's trust in unedited outputs.
	assert.equal((await tool(agent, "context_prune", { ids: [a] })).error, false);
	assert.equal((await tool(agent, "context_prune", { ids: [a] })).text, "Pruned 0 tool result(s) (already pruned).");
	const page = `${FILES.a.slice(0, 10)}\n[${FILES.a.length - 10} more chars; call again with offset 10]`;
	assert.equal((await tool(agent, "context_recall", { id: a })).text, page);
	const next = await tool(agent, "context_recall", { id: a, offset: 10, maxChars: 4 });
	assert.ok(next.text.startsWith(`${FILES.a.slice(10, 14)}\n[`));
	const trusting = captured({ recallableTools: ["read"] });
	assert.equal((await trusting(agent, "context_recall", { id: b })).text, FILES.b);
	assert.ok((await trusting(agent, "context_recall", { id: s })).error);

	// After a compaction drops them from context, managed results are still recallable, not editable.
	const last = agent.sessionManager().getLeafId();
	assert.ok(last);
	await agent.appendCompaction({ summary: "earlier work", firstKeptEntryId: last, tokensBefore: 0 });
	assert.match((await tool(agent, "context_inspect", {})).text, new RegExp(`${a}\\s+read.*out_of_context`));
	assert.equal((await captured()(agent, "context_recall", { id: a })).text, FILES.a);
	assert.match((await tool(agent, "context_prune", { ids: [b] })).text, /no longer in the model's context/);

	// A sibling branch's results are unknown here; another session's agent sees none of them.
	const branch = await open(log, [() => [call("d1", "read", { path: "b" })], () => "done"]);
	await branch.moveLeaf(() => ({ leafId: userId }));
	await run(branch, "branch");
	const listed = (await tool(branch, "context_inspect", {})).text;
	assert.ok(listed.includes(entryOf(branch, "d1")) && !listed.includes(a) && !listed.includes(b));
	assert.match((await tool(branch, "context_recall", { id: a })).text, /not a tool result on the current branch/);
	assert.ok((await tool(branch, "context_prune", { ids: [a] })).error);
	const other = await open(newStore(), []);
	assert.match((await tool(other, "context_recall", { id: a })).text, /not a tool result on the current branch/);
	allStepsRan();
});

test("P87: numeric options are finite positive integers; recallableTools is a list of names", () => {
	for (const name of ["maxRecallChars", "maxSummaryChars", "maxTargets"] as const) {
		for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10" as unknown as number]) {
			const options: ContextToolsOptions = {};
			options[name] = value;
			assert.throws(() => createContextTools(options), RangeError, `${name}=${String(value)}`);
		}
		const options: ContextToolsOptions = {};
		options[name] = 1;
		assert.doesNotThrow(() => createContextTools(options));
	}
	const notNames = ["read" as unknown as string[], [1] as unknown as string[]];
	for (const value of notNames) assert.throws(() => createContextTools({ recallableTools: value }), TypeError);
});

test("P87: compaction's extension registers no context tools (opt-in only)", () => {
	const names: string[] = [];
	const api = {
		on: () => () => undefined,
		defineEvent: () => undefined,
		service: () => undefined,
		provide: () => {},
		registerTool: (tool: Tool) => {
			names.push(tool.name);
		},
	};
	createCompaction().extension(api as unknown as ExtensionAPI);
	assert.deepEqual(names, []);
});
