import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
// P111's comparison of the lightweight loop with the default Agent, since P114 against the public
// entries (@yophon/tau-kernel/loop and /loop/tools). p114-loop-entry.test.ts covers what P114 added.
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type ChatTransport,
	emptyUsage,
	TauError,
	type Tool,
	type ToolCall,
	textResult,
} from "../src/index.ts";
import { runLoop } from "../src/loop.ts";
import { fixedTools } from "../src/loop-tools.ts";

const call: ToolCall = { type: "toolCall", id: "c", name: "echo", arguments: { value: "ok" } };
const echo: Tool = {
	name: "echo",
	description: "echo",
	parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
	execute: async (args) => textResult(String(args.value)),
};

function script(answers: (string | ToolCall)[], requests: AgentMessage[][] = []): ChatTransport {
	return async function* (request) {
		requests.push(request.messages);
		const reply = answers.shift();
		if (reply === undefined) throw new Error("missing reply");
		if (typeof reply === "string") yield { type: "text_delta", delta: reply };
		else yield { type: "tool_call", toolCall: reply };
		yield {
			type: "response_end",
			message: {
				role: "assistant",
				api: "mock",
				provider: "mock",
				model: "m",
				usage: emptyUsage(),
				timestamp: 1,
				stopReason: typeof reply === "string" ? "stop" : "toolUse",
				content: typeof reply === "string" ? [{ type: "text", text: reply }] : [reply],
			},
		};
	};
}
async function collect(run: AsyncIterable<AgentEvent>) {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	const end = events.find((e) => e.type === "agent_end");
	assert.ok(end);
	return { events, messages: end.messages };
}
const stable = (value: unknown) =>
	JSON.parse(JSON.stringify(value, (key, v) => (key === "timestamp" || key === "durationMs" ? undefined : v)));

for (const tools of [false, true])
	test(`P111: Agent and standalone requests, messages and events agree, tools=${tools}`, async () => {
		const baseline: AgentMessage[][] = [];
		const actual: AgentMessage[][] = [];
		const replies = () => (tools ? [call, "answer"] : ["answer"]);
		const agent = new Agent({
			model: { id: "m" },
			systemPrompt: "short",
			transport: script(replies(), baseline),
			tools: tools ? [echo] : [],
		});
		const expected = await collect(agent.prompt("hi"));
		const result = await collect(
			runLoop({
				input: "hi",
				model: "m",
				systemPrompt: "short",
				transport: script(replies(), actual),
				tools: tools ? fixedTools([echo]) : undefined,
			}),
		);
		assert.equal(actual.length, tools ? 2 : 1);
		assert.deepEqual(stable(actual), stable(baseline));
		assert.deepEqual(stable(result.messages), stable(expected.messages));
		assert.deepEqual(
			result.events.map((e) => e.type),
			expected.events.map((e) => e.type),
		);
	});

test("P111: fork two prompts from a snapshot and resume without repeating the last prompt", async () => {
	const seed: AgentMessage[] = [{ role: "user", content: "first", timestamp: 1 }];
	const first = await collect(runLoop({ history: seed, model: "m", transport: script(["a"]) }));
	assert.equal(first.messages.length, 2);
	const [a, b] = await Promise.all(
		["x", "y"].map((input) =>
			collect(runLoop({ history: first.messages, input, model: "m", transport: script([input]) })),
		),
	);
	assert.notDeepEqual(a.messages, b.messages);
	assert.equal(a.messages[0], first.messages[0]);
	assert.notEqual(a.messages[0], seed[0]);
	assert.equal(first.messages.length, 2);
	assert.ok(Object.isFrozen(a.messages) && Object.isFrozen(a.messages[1]));
	assert.ok(!Object.isFrozen(seed[0]));
	await assert.rejects(collect(runLoop({ history: first.messages, model: "m", transport: script([]) })), {
		code: "invalid_state",
	});
});

test("P111: cancellation propagates and a closed consumer releases the stream", async () => {
	let closed = 0;
	const transport: ChatTransport = async function* ({ signal }) {
		try {
			yield { type: "text_delta", delta: "a" };
			if (signal?.aborted) throw new TauError("aborted", "cancelled");
		} finally {
			closed++;
		}
	};
	const controller = new AbortController();
	const run = runLoop({ model: "m", transport, input: "q", signal: controller.signal });
	await run.next();
	controller.abort();
	const result = await collect(run);
	assert.deepEqual(result.events.at(-1), { type: "agent_settled", aborted: true });
	const other = runLoop({ model: "m", transport, input: "q" });
	await other.next();
	await other.return(undefined);
	assert.equal(closed, 2);
	const broken = await collect(runLoop({ model: "m", transport, input: "q" }));
	const last = broken.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "error");
});

test("P111: disabled, unknown or invalid calls get paired failures and cannot run", async () => {
	let executed = 0;
	const tools = fixedTools([
		{
			...echo,
			execute: async () => {
				executed++;
				return textResult("oops");
			},
		},
	]);
	for (const attempt of [call, { ...call, name: "other" }, { ...call, arguments: {} }]) {
		const result = await collect(
			runLoop({
				model: "m",
				input: "q",
				transport: script([attempt, "end"]),
				tools: attempt === call ? undefined : tools,
			}),
		);
		const failure = result.messages.find((m) => m.role === "toolResult");
		assert.ok(failure?.isError && failure.toolCallId === call.id);
	}
	assert.equal(executed, 0);
});

test("P111: incomplete history and turn exhaustion do not replay side effects", async () => {
	const requests: AgentMessage[][] = [];
	await assert.rejects(
		collect(
			runLoop({
				model: "m",
				input: "q",
				transport: script([call, "never"], requests),
				maxTurns: 1,
				tools: fixedTools([echo]),
			}),
		),
		{ code: "max_turns" },
	);
	assert.equal(requests.length, 1);
	const { messages } = await collect(
		runLoop({ model: "m", input: "q", transport: script([call, "end"]), tools: fixedTools([echo]) }),
	);
	const history = messages.slice(
		0,
		messages.findIndex((m) => m.role === "toolResult"),
	);
	await assert.rejects(
		collect(runLoop({ model: "m", input: "again", history, transport: script(["never"], requests) })),
		{ code: "invalid_state" },
	);
	assert.equal(requests.length, 1);
});

test("P111: leaving after an assistant call cannot start the tool", async () => {
	let executed = 0;
	const tools = fixedTools([
		{
			...echo,
			execute: async () => {
				executed++;
				return textResult("late");
			},
		},
	]);
	const requests: AgentMessage[][] = [];
	for await (const event of runLoop({ model: "m", input: "q", transport: script([call], requests), tools })) {
		if (event.type === "assistant_message") break;
	}
	assert.equal(executed, 0);
	assert.equal(requests.length, 1);
});

test("P111: parallel results commit in request order, even when the second finishes first", async () => {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	const done: string[] = [];
	const tools = fixedTools([
		{
			...echo,
			execute: async ({ value }) => {
				if (value === "first") await wait;
				else release();
				done.push(String(value));
				return textResult(String(value));
			},
		},
	]);
	const calls = ["first", "second"].map((id) => ({ ...call, id, arguments: { value: id } }));
	const requests: AgentMessage[][] = [];
	const transport: ChatTransport = async function* (request) {
		requests.push(request.messages);
		if (requests.length > 1) return yield* script(["done"])(request);
		yield {
			type: "response_end",
			message: {
				role: "assistant",
				api: "mock",
				provider: "mock",
				model: "m",
				usage: emptyUsage(),
				timestamp: 1,
				stopReason: "toolUse",
				content: calls,
			},
		};
	};
	await collect(runLoop({ model: "m", input: "q", transport, tools }));
	assert.deepEqual(done, ["second", "first"]);
	assert.deepEqual(
		requests[1].filter((m) => m.role === "toolResult").map((m) => m.toolCallId),
		["first", "second"],
	);
});

test("P112: an async append failure prevents publication and dispatch even after streaming", async () => {
	const committed: string[] = [];
	const seen: string[] = [];
	let executions = 0;
	const run = runLoop({
		model: "m",
		input: "go",
		transport: script([call]),
		tools: fixedTools([
			{
				...echo,
				execute: async () => {
					executions++;
					return textResult("oops");
				},
			},
		]),
		async append(message) {
			await Promise.resolve();
			assert.ok(Object.isFrozen(message));
			if (message.role === "assistant") throw new Error("unavailable");
			committed.push(message.role);
		},
	});
	await assert.rejects(async () => {
		for await (const event of run) seen.push(event.type);
	}, /unavailable/);
	assert.deepEqual(committed, ["system", "user"]);
	assert.ok(!seen.includes("assistant_message"));
	assert.equal(executions, 0);
});

test("P111: a runnable standalone loop drops AgentCore, session and registry", async () => {
	for (const tools of [false, true]) {
		const bundle = await build({
			stdin: {
				contents: `export { runLoop } from "./loop.ts";${tools ? 'export { fixedTools } from "./loop-tools.ts";' : ""}`,
				resolveDir: resolve(import.meta.dirname, "../src"),
			},
			write: false,
			bundle: true,
			platform: "neutral",
			format: "esm",
			target: "es2020",
			minify: true,
			metafile: true,
		});
		const output = Object.values(bundle.metafile.outputs)[0];
		const includes = (file: string) =>
			Object.entries(output.inputs).some(([name, info]) => info.bytesInOutput > 0 && name.endsWith(`/${file}.ts`));
		for (const file of ["agent-core", "session", "session-coordinator", "extensions", "agent-binding", "nested-calls"])
			assert.ok(!includes(file), file);
		assert.ok(includes("turn-loop"));
		assert.equal(includes("tool-batch"), tools);
		assert.deepEqual(output.imports, []);
	}
});
