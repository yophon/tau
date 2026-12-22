// P114: the lightweight loop as public entries. "./loop" runs the standard turn loop over a host's own
// messages with no value path to AgentCore, the session log, the extension registry or the tool batch;
// "./loop/tools" adds a fixed tool set. `append` tells the host, with each message, whether the run
// requests the model again after it (info.final). standalone-loop.test.ts compares the loop with the Agent.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { NO_TOOLS_TEXT } from "../src/compose.ts";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type ChatTransport,
	emptyUsage,
	TauError,
	type Tool,
	type ToolCall,
	type TransportRequest,
	textResult,
} from "../src/index.ts";
import { inspectHistory, type LoopOptions, runLoop } from "../src/loop.ts";
import { fixedTools } from "../src/loop-tools.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const KERNEL = join(ROOT, "packages", "kernel");
const SRC = join(KERNEL, "src");

const callOf = (id: string, name = "tool"): ToolCall => ({ type: "toolCall", id, name, arguments: { id } });

/** A tool whose result asks to end the run for the ids in `ending` (true: for every call). */
function tool(ending: boolean | string[] = false, ran: string[] = []): Tool {
	return {
		name: "tool",
		description: "tool",
		parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
		execute: async ({ id }) => {
			ran.push(String(id));
			const terminate = typeof ending === "boolean" ? ending : ending.includes(String(id));
			return { ...textResult(String(id)), terminate };
		},
	};
}

/** One reply per request: a text answer or the tool calls of one batch. */
function script(replies: (string | ToolCall[])[], requests: TransportRequest[] = []): ChatTransport {
	return async function* (request) {
		requests.push(request);
		const reply = replies.shift();
		if (reply === undefined) throw new Error("missing reply");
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
				content: typeof reply === "string" ? [{ type: "text", text: reply }] : reply,
			},
		};
	};
}

/** Run to the end; `stored` is what append saw: each message's role (a result's call id) and its final flag. */
async function run(options: Omit<LoopOptions, "model" | "append">) {
	const stored: [string, boolean][] = [];
	const events: AgentEvent[] = [];
	const loop = runLoop({
		model: "m",
		...options,
		append(message, info) {
			stored.push([message.role === "toolResult" ? message.toolCallId : message.role, info.final]);
		},
	});
	for await (const event of loop) events.push(event);
	return { stored, events };
}

const stable = (value: unknown) =>
	JSON.parse(JSON.stringify(value, (key, v) => (key === "timestamp" || key === "durationMs" ? undefined : v)));

test("P114: a reply without tool calls is final; a tool call and its result are not", async () => {
	const answer = await run({ input: "hi", systemPrompt: "short", transport: script(["answer"]) });
	assert.deepEqual(answer.stored, [
		["system", false],
		["user", false],
		["assistant", true],
	]);
	const requests: TransportRequest[] = [];
	const called = await run({
		input: "hi",
		transport: script([[callOf("a")], "answer"], requests),
		tools: fixedTools([tool()]),
	});
	assert.equal(requests.length, 2);
	assert.deepEqual(called.stored, [
		["system", false],
		["user", false],
		["assistant", false],
		["a", false],
		["assistant", true],
	]);
});

test("P114: only the last result of a batch whose every result asks to end is final", async () => {
	const requests: TransportRequest[] = [];
	const ran: string[] = [];
	const unanimous = await run({
		input: "go",
		transport: script([[callOf("a"), callOf("b")]], requests),
		tools: fixedTools([tool(true, ran)]),
	});
	assert.equal(requests.length, 1);
	assert.deepEqual(ran.sort(), ["a", "b"]);
	assert.deepEqual(unanimous.stored.slice(-3), [
		["assistant", false],
		["a", false],
		["b", true],
	]);
	assert.equal(unanimous.events.at(-2)?.type, "agent_end");

	for (const ending of [["a"], ["b"]]) {
		const again: TransportRequest[] = [];
		const mixed = await run({
			input: "go",
			transport: script([[callOf("a"), callOf("b")], "answer"], again),
			tools: fixedTools([tool(ending)]),
		});
		assert.equal(again.length, 2, `terminate from ${ending}`);
		assert.deepEqual(mixed.stored.slice(-4), [
			["assistant", false],
			["a", false],
			["b", false],
			["assistant", true],
		]);
	}

	// Sequential execution commits each result as it finishes: the first is not final, the last is.
	const sequential = await run({
		input: "go",
		transport: script([[callOf("a"), callOf("b")]]),
		tools: fixedTools([{ ...tool(true), executionMode: "sequential" }]),
	});
	assert.deepEqual(sequential.stored.slice(-2), [
		["a", false],
		["b", true],
	]);
});

test("P114: a batch that ends the run matches the default Agent's requests, messages and events", async () => {
	const baseline: TransportRequest[] = [];
	const actual: TransportRequest[] = [];
	const calls = () => [[callOf("a"), callOf("b")]];
	const agent = new Agent({ model: { id: "m" }, transport: script(calls(), baseline), tools: [tool(true)] });
	const expected: AgentEvent[] = [];
	for await (const event of agent.prompt("go")) expected.push(event);
	const { events } = await run({ input: "go", transport: script(calls(), actual), tools: fixedTools([tool(true)]) });
	assert.equal(actual.length, 1);
	assert.deepEqual(stable(actual.map((r) => r.messages)), stable(baseline.map((r) => r.messages)));
	assert.deepEqual(
		events.map((e) => e.type),
		expected.map((e) => e.type),
	);
	const end = events.find((e) => e.type === "agent_end");
	assert.deepEqual(stable(end?.messages), stable(agent.messages));
});

test("P114: a refused, failed or cancelled reply", async () => {
	// No tools: the call gets the paired refusal noToolExecution gives, and the model is asked again.
	const refused = await run({ input: "go", transport: script([[callOf("a")], "answer"]) });
	assert.deepEqual(refused.stored.slice(-3), [
		["assistant", false],
		["a", false],
		["assistant", true],
	]);
	const end = refused.events.find((e) => e.type === "agent_end");
	const result = end?.messages.find((m) => m.role === "toolResult");
	assert.ok(result?.isError);
	assert.deepEqual(result.content, [{ type: "text", text: `${NO_TOOLS_TEXT}: tool` }]);

	// A failed reply ends the run, and its calls never run: final, whatever calls it carries.
	const ran: string[] = [];
	const failing: ChatTransport = async function* () {
		yield { type: "tool_call", toolCall: callOf("a") };
		throw new Error("connection lost");
	};
	const failed = await run({ input: "go", transport: failing, tools: fixedTools([tool(false, ran)]) });
	assert.deepEqual(failed.stored.at(-1), ["assistant", true]);
	assert.deepEqual(ran, []);
	const last = failed.events.find((e) => e.type === "agent_end")?.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "error");
	assert.deepEqual(inspectHistory([last]).pending, []);

	const controller = new AbortController();
	const cancelled: ChatTransport = async function* ({ signal }) {
		yield { type: "text_delta", delta: "partial" };
		controller.abort();
		if (signal?.aborted) throw new TauError("aborted", "cancelled");
	};
	const aborted = await run({ input: "go", transport: cancelled, signal: controller.signal });
	assert.deepEqual(aborted.stored.at(-1), ["assistant", true]);
	assert.deepEqual(aborted.events.at(-1), { type: "agent_settled", aborted: true });
});

test("P114: a run that stops at the turn limit or because its consumer left ends on a message that is not final", async () => {
	const stored: [string, boolean][] = [];
	const options = (replies: (string | ToolCall[])[]): LoopOptions => ({
		model: "m",
		input: "go",
		transport: script(replies),
		tools: fixedTools([tool()]),
		append: (message, info) => void stored.push([message.role, info.final]),
	});
	await assert.rejects(
		async () => {
			for await (const _event of runLoop({ ...options([[callOf("a")], "never"]), maxTurns: 1 })) {
				// drain
			}
		},
		{ code: "max_turns" },
	);
	assert.deepEqual(stored.at(-1), ["toolResult", false]);

	stored.length = 0;
	for await (const event of runLoop(options([[callOf("a")]]))) {
		if (event.type === "assistant_message") break;
	}
	// The call was cancelled before it started; its paired result leaves the history resumable.
	assert.deepEqual(stored.at(-1), ["toolResult", false]);

	// The standard loop's guard: three replies in a row cut off inside a tool call end the run.
	stored.length = 0;
	let requests = 0;
	const cutOff: ChatTransport = async function* () {
		requests++;
		yield {
			type: "response_end",
			message: {
				role: "assistant",
				api: "mock",
				provider: "mock",
				model: "m",
				usage: emptyUsage(),
				timestamp: 1,
				stopReason: "length",
				content: [callOf(`c${requests}`)],
			},
		};
	};
	const ran: string[] = [];
	const events: string[] = [];
	for await (const event of runLoop({ ...options([]), transport: cutOff, tools: fixedTools([tool(true, ran)]) }))
		events.push(event.type);
	assert.equal(requests, 3);
	assert.deepEqual(ran, []);
	assert.deepEqual(events.slice(-2), ["agent_end", "agent_settled"]);
	assert.deepEqual(stored.at(-1), ["toolResult", false]);
});

test("P114: maxTurns is AgentOptions.maxTurnsPerPrompt — none when omitted, and checked before anything is stored", async () => {
	const turns = 24;
	const replies = [...Array.from({ length: turns }, (_, i) => [callOf(`c${i}`)]), "answer"];
	const requests: TransportRequest[] = [];
	const { stored } = await run({ input: "go", transport: script(replies, requests), tools: fixedTools([tool()]) });
	assert.equal(requests.length, turns + 1);
	assert.deepEqual(stored.at(-1), ["assistant", true]);

	for (const maxTurns of [0, -1, Number.NaN]) {
		const none = await run({ input: "go", transport: script(["never"]), maxTurns }).catch((error) => error);
		assert.ok(none instanceof TauError && none.code === "invalid_options", String(maxTurns));
	}
	const appended: AgentMessage[] = [];
	const invalid = runLoop({
		model: "m",
		input: "go",
		transport: script(["never"]),
		maxTurns: 0,
		append: (message) => void appended.push(message),
	});
	await assert.rejects(invalid.next(), { code: "invalid_options" });
	assert.deepEqual(appended, []);
	// Tools are fixedTools()'s value, not a tool list.
	const wrong = runLoop({ model: "m", input: "go", transport: script(["never"]), tools: [tool()] as never });
	await assert.rejects(wrong.next(), { code: "invalid_options" });
});

test("P114: thinkingLevel reaches every request, as the Agent's does", async () => {
	const baseline: TransportRequest[] = [];
	const actual: TransportRequest[] = [];
	const agent = new Agent({
		model: { id: "m" },
		thinkingLevel: "high",
		transport: script([[callOf("a")], "answer"], baseline),
		tools: [tool()],
	});
	for await (const _event of agent.prompt("go")) {
		// drain
	}
	await run({
		input: "go",
		thinkingLevel: "high",
		transport: script([[callOf("a")], "answer"], actual),
		tools: fixedTools([tool()]),
	});
	assert.deepEqual(
		actual.map((r) => [r.model, r.thinkingLevel]),
		baseline.map((r) => [r.model, r.thinkingLevel]),
	);
	assert.deepEqual(
		actual.map((r) => r.thinkingLevel),
		["high", "high"],
	);
	const plain: TransportRequest[] = [];
	await run({ input: "go", transport: script(["answer"], plain) });
	assert.ok(!("thinkingLevel" in plain[0]));
});

test("P114: fixedTools needs no platform; a timeout takes the host's sleep", async () => {
	assert.throws(() => fixedTools([tool()], { timeoutMs: 50 }), { code: "invalid_options" });
	assert.throws(() => fixedTools([tool(), tool()]), { code: "unsupported" });
	assert.throws(() => fixedTools([{ ...tool(), exposure: "deferred" }]), { code: "unsupported" });

	const slept: number[] = [];
	const slow: Tool = {
		...tool(),
		// Cooperative: it ends when its own signal aborts.
		execute: (_args, signal) =>
			new Promise((done) => signal?.addEventListener("abort", () => done(textResult("stopped")), { once: true })),
	};
	const tools = fixedTools([slow], {
		timeoutMs: 50,
		sleep: async (ms) => {
			slept.push(ms);
		},
	});
	const { events } = await run({ input: "go", transport: script([[callOf("a")], "answer"]), tools });
	assert.deepEqual(slept, [50]);
	const result = events.find((e) => e.type === "tool_result");
	assert.ok(result?.result.isError);
	assert.match(JSON.stringify(result.result.content), /timed out after 50 ms/);
});

function exportedNames(file: string): string[] {
	const source = readFileSync(join(SRC, file), "utf8");
	const names = new Set<string>();
	const declaration =
		/^export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|class|interface|type|const|let)\s+([A-Za-z_$][\w$]*)/gm;
	for (const match of source.matchAll(declaration)) names.add(match[1]);
	for (const match of source.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}/gm)) {
		for (const part of match[1].split(",")) {
			const name = part.trim().replace(/^type\s+/, "");
			if (name) names.add(name);
		}
	}
	return [...names].sort();
}

test("P114: the package exports ./loop and ./loop/tools, published from dist, with an opaque tool set", async () => {
	const pkg = JSON.parse(readFileSync(join(KERNEL, "package.json"), "utf8"));
	assert.equal(pkg.exports["./loop"], "./src/loop.ts");
	assert.equal(pkg.exports["./loop/tools"], "./src/loop-tools.ts");
	const lib = await import(pathToFileURL(join(ROOT, "scripts", "release-lib.mjs")).href);
	const published = lib.toPublishManifest(pkg, "kernel").exports;
	assert.deepEqual(published["./loop"], { types: "./dist/loop.d.ts", default: "./dist/loop.js" });
	assert.deepEqual(published["./loop/tools"], { types: "./dist/loop-tools.d.ts", default: "./dist/loop-tools.js" });
	// The committer and the tool port stay internal: a host gets LoopTools and passes it on.
	assert.deepEqual(exportedNames("loop.ts"), [
		"HistoryState",
		"LoopOptions",
		"LoopTools",
		"inspectHistory",
		"runLoop",
		"toolResultMessage",
	]);
	assert.deepEqual(exportedNames("loop-tools.ts"), ["fixedTools"]);
});

// Static imports only: `import type` / `export type` are erased (as kernel-surface.test.ts reads them).
const STATIC_IMPORT = /^(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?["'](\.[^"']+)["']/gm;

function valueGraph(entry: string): Set<string> {
	const seen = new Set([entry]);
	const queue = [entry];
	while (queue.length > 0) {
		const file = queue.shift() as string;
		for (const match of readFileSync(file, "utf8").matchAll(STATIC_IMPORT)) {
			const next = resolve(dirname(file), match[1]);
			if (!existsSync(next) || seen.has(next)) continue;
			seen.add(next);
			queue.push(next);
		}
	}
	return seen;
}

test("P114: the loop entry has no value path to the agent, the session log, the registry or the tool batch", () => {
	const loop = valueGraph(join(SRC, "loop.ts"));
	for (const name of [
		"agent.ts",
		"agent-core.ts",
		"index.ts",
		"session.ts",
		"session-coordinator.ts",
		"extensions.ts",
		"extension-dispatch.ts",
		"agent-binding.ts",
		"nested-calls.ts",
		"tool-batch.ts",
		"tool-scheduling.ts",
		"batch-tools.ts",
		"platform.ts",
		"loop-tools.ts",
	]) {
		assert.ok(!loop.has(join(SRC, name)), `loop.ts reaches ${name}`);
	}
	const tools = valueGraph(join(SRC, "loop-tools.ts"));
	assert.ok(tools.has(join(SRC, "tool-batch.ts")));
	for (const name of ["agent.ts", "agent-core.ts", "index.ts", "session-coordinator.ts", "extensions.ts", "loop.ts"]) {
		assert.ok(!tools.has(join(SRC, name)), `loop-tools.ts reaches ${name}`);
	}
});

/**
 * Measured as scripts/review/kernel-size.mjs does, rounded up to 50. P111's fixture was 22,501 and
 * 35,323 bytes; the reviews' correctness fixes took the entries to 22,721 and 35,467 (queued messages
 * going back after a failed write, the frozen reply and tool result, cancel-before-close with isolated
 * abort listeners, the call id and maxTurns checks — docs/specs/phase-114-loop-entry.md has the
 * breakdown). P122 took them to 23,770 and 37,161: failed replies left out of requests, a run left early
 * played to its end, toolResultMessage and the checks that say what is wrong with `tools` and `history`.
 * Growth past these is a decision.
 */
const LIMITS = { loop: 23_800, tools: 37_200 };

test("P114: bundled, the loop carries no agent, session log, registry or tool batch, within its size limits", async (t) => {
	const sizes: Record<string, number> = {};
	for (const withTools of [false, true]) {
		const bundle = await build({
			stdin: {
				contents: `export { runLoop } from "@yophon/tau-kernel/loop";${withTools ? 'export { fixedTools } from "@yophon/tau-kernel/loop/tools";' : ""}`,
				resolveDir: ROOT,
			},
			bundle: true,
			write: false,
			metafile: true,
			format: "esm",
			platform: "neutral",
			target: "es2020",
			minify: true,
			legalComments: "none",
		});
		const output = Object.values(bundle.metafile.outputs)[0];
		const carried = (file: string) =>
			Object.entries(output.inputs).some(([name, input]) => input.bytesInOutput > 0 && name.endsWith(`/${file}.ts`));
		for (const file of [
			"agent",
			"agent-core",
			"session",
			"session-coordinator",
			"extensions",
			"extension-dispatch",
			"extension-scope",
			"agent-binding",
			"nested-calls",
			"batch-tools",
			"platform",
		]) {
			assert.ok(!carried(file), `${file}.ts is bundled (tools=${withTools})`);
		}
		assert.ok(carried("turn-loop") && carried("loop-commit") && carried("loop-input"));
		assert.equal(carried("tool-batch"), withTools);
		assert.equal(carried("tool-scheduling"), withTools);
		assert.deepEqual(output.imports, []);
		sizes[withTools ? "tools" : "loop"] = bundle.outputFiles[0].contents.length;
	}
	t.diagnostic(`esbuild minified ESM: loop ${sizes.loop} B, loop with fixed tools ${sizes.tools} B`);
	assert.ok(sizes.loop <= LIMITS.loop, `the loop is ${sizes.loop} B, over ${LIMITS.loop}`);
	assert.ok(sizes.tools <= LIMITS.tools, `the loop with tools is ${sizes.tools} B, over ${LIMITS.tools}`);
});

// Review fixes (2026-12-15).

test("P114: a reply that uses one tool call id twice is refused before it is stored, and no tool runs", async () => {
	const ran: string[] = [];
	const stored: string[] = [];
	const seen: string[] = [];
	const loop = runLoop({
		model: "m",
		input: "go",
		transport: script([[callOf("a"), callOf("a")]]),
		tools: fixedTools([tool(false, ran)]),
		append: (message) => void stored.push(message.role),
	});
	await assert.rejects(
		async () => {
			for await (const event of loop) seen.push(event.type);
		},
		{ code: "invalid_response" },
	);
	assert.deepEqual(ran, []);
	assert.deepEqual(stored, ["system", "user"]);
	assert.ok(!seen.includes("assistant_message") && !seen.includes("tool_start"));
});

test("P114: a consumer cannot change what runs or what is stored through an event", async () => {
	const ran: string[] = [];
	const stored: AgentMessage[] = [];
	const requests: TransportRequest[] = [];
	const loop = runLoop({
		model: "m",
		input: "go",
		transport: script([[callOf("a")], "answer"], requests),
		tools: fixedTools([tool(false, ran)]),
		append: (message) => void stored.push(message),
	});
	for await (const event of loop) {
		if (event.type === "assistant_message") {
			// The loop runs the reply's calls from this object: it is the stored one, frozen all the way down.
			assert.equal(event.message, stored.at(-1));
			assert.throws(() => event.message.content.push(callOf("b")), TypeError);
			assert.throws(() => {
				(event.message as { stopReason: string }).stopReason = "error";
			}, TypeError);
		}
		if (event.type === "tool_start") {
			assert.throws(() => {
				event.toolCall.id = "changed";
			}, TypeError);
			assert.throws(() => {
				event.toolCall.arguments.id = "changed";
			}, TypeError);
		}
		// The result object of the event is the consumer's own: asking to end there ends nothing.
		if (event.type === "tool_result") event.result.terminate = true;
	}
	assert.deepEqual(ran, ["a"]);
	assert.equal(requests.length, 2);
	assert.deepEqual(
		stored.map((m) => (m.role === "assistant" ? m.content.length : m.role)),
		["system", "user", 1, "toolResult", 1],
	);
	const result = stored.find((m) => m.role === "toolResult");
	assert.ok(result && Object.isFrozen(result) && Object.isFrozen(result.content));
});

test("P114: a batch that unanimously asks to end is final also when the run was cancelled or its consumer left", async () => {
	// Cancelled while the tool ran, and the tool still asked to end: nothing is left to ask the model.
	const controller = new AbortController();
	const ending: Tool = {
		...tool(),
		execute: async ({ id }) => {
			controller.abort();
			return { ...textResult(String(id)), terminate: true };
		},
	};
	const cancelled = await run({
		input: "go",
		transport: script([[callOf("a")]]),
		tools: fixedTools([ending]),
		signal: controller.signal,
	});
	assert.deepEqual(cancelled.stored.at(-1), ["a", true]);
	assert.deepEqual(cancelled.events.at(-1), { type: "agent_settled", aborted: true });

	// A parallel batch has run in full when its first result is published: leaving there stores the rest.
	const stored: [string, boolean][] = [];
	const loop = runLoop({
		model: "m",
		input: "go",
		transport: script([[callOf("a"), callOf("b")]]),
		tools: fixedTools([tool(true)]),
		append: (message, info) =>
			void stored.push([message.role === "toolResult" ? message.toolCallId : message.role, info.final]),
	});
	for await (const event of loop) {
		if (event.type === "tool_result") break;
	}
	assert.deepEqual(stored.slice(-2), [
		["a", false],
		["b", true],
	]);
});

test("P114: a cancelled batch whose results carry no terminate is not final, and its history resumes", async () => {
	const controller = new AbortController();
	const ran: string[] = [];
	// Sequential: the first call cancels the run, so the second never starts and gets the abort error.
	const cancelling: Tool = {
		...tool(true, ran),
		executionMode: "sequential",
		execute: async ({ id }) => {
			ran.push(String(id));
			controller.abort();
			return { ...textResult(String(id)), terminate: true };
		},
	};
	const history: AgentMessage[] = [];
	const finals: boolean[] = [];
	const loop = runLoop({
		model: "m",
		input: "go",
		transport: script([[callOf("a"), callOf("b")]]),
		tools: fixedTools([cancelling]),
		signal: controller.signal,
		append: (message, info) => {
			history.push(message);
			finals.push(info.final);
		},
	});
	const events: AgentEvent[] = [];
	for await (const event of loop) events.push(event);
	assert.deepEqual(events.at(-1), { type: "agent_settled", aborted: true });
	assert.deepEqual(ran, ["a"]);
	const last = history.at(-1);
	assert.ok(last?.role === "toolResult" && last.toolCallId === "b" && last.isError);
	assert.deepEqual(finals.slice(-2), [false, false]);
	assert.deepEqual(inspectHistory(history).pending, []);

	const requests: TransportRequest[] = [];
	const resumed = await run({ history, transport: script(["answer"], requests), tools: fixedTools([cancelling]) });
	assert.equal(requests.length, 1);
	assert.deepEqual(resumed.stored.at(-1), ["assistant", true]);
});

test("P114: a consumer that leaves is not held by a transport that waits for the cancellation", async () => {
	for (const leave of ["return", "throw"] as const) {
		let released = false;
		const waiting: ChatTransport = async function* ({ signal }) {
			try {
				yield { type: "text_delta", delta: "partial" };
				yield { type: "text_delta", delta: "more" };
			} finally {
				// A channel that only lets go once its request was cancelled.
				if (!signal?.aborted) await new Promise<void>((done) => signal?.addEventListener("abort", () => done()));
				released = true;
			}
		};
		const loop = runLoop({ model: "m", input: "go", transport: waiting });
		assert.equal((await loop.next()).value?.type, "text_delta");
		const left =
			leave === "return"
				? loop.return(undefined).then(() => "left")
				: loop.throw(new Error("consumer failed")).then(
						() => "left",
						(error: Error) => error.message,
					);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const held = new Promise<string>((done) => {
			timer = setTimeout(() => done("held"), 2000);
		});
		const outcome = await Promise.race([left, held]);
		clearTimeout(timer);
		assert.equal(outcome, leave === "return" ? "left" : "consumer failed");
		assert.equal(released, true);
	}
});

test("P114: maxTurns must be a number", async () => {
	for (const maxTurns of ["1", "24", true, [3], null]) {
		const appended: AgentMessage[] = [];
		const loop = runLoop({
			model: "m",
			input: "go",
			transport: script(["never"]),
			maxTurns: maxTurns as never,
			append: (message) => void appended.push(message),
		});
		await assert.rejects(loop.next(), { code: "invalid_options" }, JSON.stringify(maxTurns));
		assert.deepEqual(appended, []);
	}
});

// Second review (2026-12-15).

test("P114: a consumer that leaves during a tool whose abort listener throws still gets the tool's result stored", async () => {
	for (const cancelThrows of [false, true]) {
		let finish: () => void = () => {};
		const gate = new Promise<void>((done) => {
			finish = done;
		});
		const noisy: Tool = {
			...tool(),
			execute: async ({ id }, signal, onUpdate) => {
				signal?.addEventListener("abort", () => {
					throw new Error("listener broke");
				});
				onUpdate?.("working");
				await gate;
				return textResult(String(id));
			},
		};
		// A host signal whose removeEventListener throws makes the cancellation itself throw.
		const broken = {
			aborted: false,
			addEventListener() {},
			removeEventListener() {
				throw new Error("cannot remove");
			},
		};
		const stored: AgentMessage[] = [];
		const loop = runLoop({
			model: "m",
			input: "go",
			transport: script([[callOf("a")]]),
			tools: fixedTools([noisy]),
			append: (message) => void stored.push(message),
			...(cancelThrows ? { signal: broken } : {}),
		});
		const leave = async () => {
			for await (const event of loop) {
				if (event.type === "tool_update") {
					finish();
					break;
				}
			}
		};
		// Even when cancelling throws, the driver is closed and the batch in flight is recorded.
		if (cancelThrows) await assert.rejects(leave(), /cannot remove/);
		else await leave();
		const result = stored.at(-1);
		assert.ok(result?.role === "toolResult" && !result.isError, `cancelThrows=${cancelThrows}`);
		assert.deepEqual(result.content, [{ type: "text", text: "a" }]);
	}
});

test("P114: a tool_result event cannot be used to edit the stored result, and the tool keeps its own object", async () => {
	const kept: { content: { type: "text"; text: string }[]; details: { lines: string[] } }[] = [];
	const keeping: Tool = {
		...tool(),
		execute: async ({ id }) => {
			const result = { content: [{ type: "text" as const, text: String(id) }], details: { lines: [String(id)] } };
			kept.push(result);
			return result;
		},
	};
	const stored: AgentMessage[] = [];
	const requests: TransportRequest[] = [];
	const loop = runLoop({
		model: "m",
		input: "go",
		transport: script([[callOf("a")], "answer"], requests),
		tools: fixedTools([keeping]),
		append: (message) => void stored.push(message),
	});
	for await (const event of loop) {
		if (event.type !== "tool_result") continue;
		assert.throws(() => {
			(event.result.content[0] as { text: string }).text = "edited";
		}, TypeError);
		assert.throws(() => event.result.content.push({ type: "text", text: "added" }), TypeError);
		assert.throws(() => {
			(event.result.details as { lines: string[] }).lines.push("edited");
		}, TypeError);
		// The tool's object stays the tool's: not frozen, and editing it afterwards changes no history.
		assert.ok(!Object.isFrozen(kept[0].content) && !Object.isFrozen(kept[0].details));
		kept[0].content[0].text = "tool edited";
		kept[0].details.lines.push("tool edited");
	}
	const result = stored.find((m) => m.role === "toolResult");
	assert.ok(result && Object.isFrozen(result.content));
	assert.deepEqual(result.content, [{ type: "text", text: "a" }]);
	assert.deepEqual(result.details, { lines: ["a"] });
	const sent = requests[1].messages.find((m) => m.role === "toolResult");
	assert.deepEqual(sent?.content, [{ type: "text", text: "a" }]);
});
