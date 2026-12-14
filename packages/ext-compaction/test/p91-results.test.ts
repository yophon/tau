// P91: oversized tool results previewed in the working copy, paged back from the log.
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
	type ToolResultMessage,
} from "@yophon/tau-kernel";
import { fakePlatform, seededRandomBytes } from "../../kernel/test/helpers.ts";
import type { ContextItem } from "../src/editable-items.ts";
import { createEditableResults, type EditableResultsOptions, RESULT_PREVIEW_MARKER } from "../src/editable-results.ts";

const lines = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `${tag} line ${i}`).join("\n");
const OUT: Record<string, string> = {
	big: lines("big", 150),
	other: lines("other", 150),
	small: "small",
	huge: lines("huge", 900),
};
type Content = AssistantMessage["content"];
type Step = (request: readonly AgentMessage[]) => Content | string;

const dump: Tool = {
	name: "dump",
	description: "dump",
	parameters: { type: "object", properties: { key: { type: "string" } } },
	execute: async (args) =>
		args.key === "image"
			? {
					content: [
						{ type: "text", text: OUT.big },
						{ type: "image", data: "AA==", mimeType: "image/png" },
					],
				}
			: { content: [{ type: "text", text: OUT[String(args.key)] ?? "" }] },
};
const call = (id: string, name: string, args: Record<string, unknown> = {}): Content[number] => ({
	type: "toolCall",
	id,
	name,
	arguments: args as never,
});
const newStore = () =>
	new InMemorySessionStore({ id: "s", cwd: "/", timestamp: "2026-12-13T00:00:00Z" }, seededRandomBytes());
const failures: unknown[] = [];

/** An Agent on `log` at `leaf` (default its leaf) with the paging tool and a `context` handler that previews. */
async function open(
	log: InMemorySessionStore,
	steps: Step[],
	options: EditableResultsOptions = { thresholdTokens: 100 },
	contextWindow?: number,
	leaf?: string,
) {
	const paging = createEditableResults(options);
	const agent = new Agent({
		model: { id: "m", ...(contextWindow !== undefined ? { contextWindow } : {}) },
		platform: fakePlatform([]),
		session: SessionRecorder.attach(log, leaf ?? (await log.getLeafId())),
		extensions: await ExtensionRegistry.load([
			(api: ExtensionAPI) => {
				paging.register(api);
				api.registerTool(dump);
				api.on("context", (event, ctx) => ({ messages: paging.preview(event.messages as ContextItem[], ctx) }));
			},
		]),
		transport: async function* (request) {
			let out: Content | string;
			try {
				const step = steps.shift();
				assert.ok(step, "unexpected request");
				out = step(request.messages);
			} catch (error) {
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
	const read = async (args: Record<string, unknown>) => {
		const tools = new Map<string, Tool>();
		paging.register({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as unknown as ExtensionAPI);
		const result = await tools.get(paging.toolName)?.execute(args, undefined, undefined, agent.extensionContext());
		assert.ok(result);
		return { error: result.isError === true, text: textOf(result) };
	};
	const preview = (items: ContextItem[]) => paging.preview(items, agent.extensionContext());
	return { agent, read, preview, steps };
}

async function run(agent: Agent, input: string): Promise<void> {
	for await (const _event of agent.prompt(input)) {
		/* drain */
	}
	if (failures.length > 0) throw failures.splice(0)[0];
}
const results = (messages: readonly AgentMessage[], callId: string) =>
	messages.filter((m): m is ToolResultMessage => m.role === "toolResult" && m.toolCallId === callId);
const textOf = (m: { content: readonly { type: string; text?: string }[] } | undefined) =>
	(m?.content ?? []).map((b) => b.text ?? "").join("");
const ITEM_ROLES = new Set(["user", "assistant", "toolResult", "custom"]);
const items = (agent: Agent) => agent.messages.filter((m): m is ContextItem => ITEM_ROLES.has(m.role));
const entryIds = async (log: InMemorySessionStore, callId: string) =>
	(await log.getEntries())
		.filter((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === callId)
		.map((e) => e.id);
const idIn = (text: string) => /with id "([^"]+)"/.exec(text)?.[1];

test("P91: a giant result is previewed before the request, paged back by entry id, and survives reopening", async () => {
	const log = newStore();
	let id: string | undefined;
	const { agent, steps } = await open(log, [
		() => [call("c1", "dump", { key: "big" }), call("c2", "dump", { key: "small" })],
		(messages) => {
			const preview = textOf(results(messages, "c1")[0]);
			assert.ok(preview.startsWith(`${RESULT_PREVIEW_MARKER}preview] Output of dump is ${OUT.big.length} chars`));
			assert.ok(preview.includes(OUT.big.slice(0, 100)) && preview.endsWith(OUT.big.slice(-50)));
			assert.ok(preview.length < OUT.big.length);
			assert.equal(textOf(results(messages, "c2")[0]), "small");
			id = idIn(preview);
			return [call("r1", "read_tool_result", { id, offset: 0 })];
		},
		(messages) => {
			// A page is over the threshold with its hint, yet never previewed itself.
			const page = textOf(results(messages, "r1")[0]);
			assert.equal(page, `${OUT.big.slice(0, 400)}\n[${OUT.big.length - 400} more chars; call again with offset 400]`);
			return "done";
		},
	]);
	await run(agent, "go");
	assert.equal(steps.length, 0);
	assert.deepEqual(await entryIds(log, "c1"), [id]);
	assert.equal(textOf(results(agent.messages, "c1")[0]), OUT.big, "the log keeps the original");

	const reopened = await open(log, []);
	const page = await reopened.read({ id, offset: 400, maxChars: 10_000 });
	assert.equal(page.error, false);
	assert.ok(page.text.startsWith(OUT.big.slice(400, 800)));
	assert.equal(idIn(textOf(results(reopened.preview(items(reopened.agent)), "c1")[0]) ?? ""), id);
	assert.equal((await reopened.read({ id, offset: OUT.big.length + 1 })).error, true);
	assert.equal((await reopened.read({ id, offset: -1 })).error, true);
});

test("P91: only unedited text-only results of the current branch are previewed or readable", async () => {
	const log = newStore();
	const first = await open(log, [
		() => ["big", "other", "image"].map((key, i) => call(`c${i + 1}`, "dump", { key })),
		() => [call("r1", "read_tool_result", { id: "nope" })],
		() => "done",
	]);
	await run(first.agent, "go");
	const [big] = await entryIds(log, "c1");
	const [other] = await entryIds(log, "c2");
	const [image] = await entryIds(log, "c3");
	const [page] = await entryIds(log, "r1");
	// A host's redaction: never previewed, never read back.
	await first.agent.extensionContext().appendContextEdit?.(other, { content: "[redacted]" });
	const ctxItems = items(first.agent);
	const shown = first.preview(ctxItems);
	assert.ok(textOf(results(shown, "c1")[0]).startsWith(RESULT_PREVIEW_MARKER));
	assert.equal(textOf(results(shown, "c2")[0]), "[redacted]");
	assert.equal(results(shown, "c3")[0], results(ctxItems, "c3")[0], "image results stay as they are");
	assert.equal(ctxItems.length, shown.length);
	for (const id of [other, image, page, "nope"]) assert.equal((await first.read({ id })).error, true, id);
	assert.equal((await first.read({ id: big })).error, false);

	// Another branch (from the first user message) cannot read the first branch's result.
	const user = (await log.getEntries()).find((e) => e.type === "message" && e.message.role === "user");
	assert.ok(user);
	const steps: Step[] = [() => [call("c1", "dump", { key: "big" })], () => "done"];
	const branch = await open(log, steps, undefined, undefined, user.id);
	await run(branch.agent, "again");
	assert.equal((await branch.read({ id: big })).error, true);
	const own = (await entryIds(log, "c1")).find((id) => id !== big);
	assert.equal(idIn(textOf(results(branch.preview(items(branch.agent)), "c1")[0])), own);
	assert.equal((await branch.read({ id: own })).error, false);
});

test("P91: duplicate call ids resolve by content; the meter stays, edited items are left alone", async () => {
	const log = newStore();
	const { agent, preview } = await open(log, [
		() => [call("call_0", "dump", { key: "big" })],
		() => [call("call_0", "dump", { key: "other" })],
		() => "done",
	]);
	await run(agent, "go");
	const [a, b] = await entryIds(log, "call_0");
	const base = items(agent);
	const [ra, rb] = results(base, "call_0");
	const meter = { type: "text" as const, text: "[tau] turn 2 | context ~1,000 tokens" };
	const edited = { ...ra, content: [{ type: "text" as const, text: `${OUT.big} (edited)` }] };
	const withMeter = { ...rb, content: [...rb.content, meter] };
	const [pa, pb] = results(preview(base), "call_0");
	assert.equal(idIn(textOf(pa)), a);
	assert.equal(idIn(textOf(pb)), b);
	const out = results(preview(base.map((m) => (m === ra ? edited : m === rb ? withMeter : m))), "call_0");
	assert.equal(out[0], edited);
	assert.equal(idIn(textOf(out[1])), b);
	assert.deepEqual(out[1].content.at(-1), meter);
	// Previewing again changes nothing: a preview no longer matches its log entry.
	const again = preview(preview(base));
	assert.deepEqual(again, preview(base));
});

test("P91: the automatic limit scales with the known window; without one nothing is previewed", async () => {
	const log = newStore();
	const steps: Step[] = [() => [call("c1", "dump", { key: "big" }), call("c2", "dump", { key: "huge" })], () => "done"];
	const first = await open(log, steps, {});
	await run(first.agent, "go");
	const [huge] = await entryIds(log, "c2");
	assert.deepEqual(first.preview(items(first.agent)), items(first.agent));
	assert.equal((await first.read({ id: huge })).error, true);
	// 40000-token window: 2000 tokens (8000 chars); big (~2.2k chars) stays, huge (~13k chars) is previewed.
	const windowed = await open(log, [], {}, 40_000);
	const shown = windowed.preview(items(windowed.agent));
	assert.equal(textOf(results(shown, "c1")[0]), OUT.big);
	assert.equal(idIn(textOf(results(shown, "c2")[0])), huge);
	const page = await windowed.read({ id: huge, maxChars: 100_000 });
	assert.ok(page.text.startsWith(OUT.huge.slice(0, 8000)) && page.text.includes("call again with offset 8000"));
	assert.throws(() => createEditableResults({ thresholdTokens: 0 }), RangeError);
});
