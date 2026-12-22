// P94: one Agent body, two loop drivers. The standard Agent keeps its loop; MiniAgent
// (test-fixtures/mini-agent/mini.ts) runs a one-shot driver on the same run lifecycle, log, input state,
// commits and cancellation, refuses what it does not do, and bundles without the standard loop.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { MINI_TOOL_REFUSAL, MiniAgent } from "../../../test-fixtures/mini-agent/mini.ts";
import { AgentCore } from "../src/agent-core.ts";
import {
	Agent,
	type AgentEvent,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	ExtensionRegistry,
	emptyUsage,
	type SystemMessage,
	TauError,
	type Tool,
	type ToolCall,
	type TransportRequest,
	textResult,
} from "../src/index.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const SRC = join(ROOT, "packages", "kernel", "src");
const MINI = join(ROOT, "test-fixtures", "mini-agent", "mini.ts");

interface Reply {
	text: string;
	toolCalls?: ToolCall[];
	/** Hold the reply after its first delta until this resolves (or the request is aborted). */
	gate?: Promise<void>;
}

/** A scripted transport: one reply per request, streamed as deltas, ending in response_end. */
function scripted(provider: string, replies: Reply[], seen: TransportRequest[]): ChatTransport {
	const transport = async function* (request: TransportRequest): AsyncGenerator<ChatStreamEvent> {
		seen.push(request);
		const reply = replies.shift();
		if (!reply) throw new TauError("stream_error", `${provider}: no scripted reply left`);
		const [first, ...rest] = reply.text.match(/.{1,3}/g) ?? [""];
		yield { type: "text_delta", delta: first };
		if (reply.gate) await untilAborted(reply.gate, request);
		for (const delta of rest) yield { type: "text_delta", delta };
		for (const toolCall of reply.toolCalls ?? []) yield { type: "tool_call", toolCall };
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: reply.text }, ...(reply.toolCalls ?? [])],
			api: "script",
			provider,
			model: request.model ?? "unknown",
			usage: emptyUsage(),
			stopReason: reply.toolCalls?.length ? "toolUse" : "stop",
			timestamp: Date.now(),
		};
		yield { type: "response_end", message };
	} as ChatTransport;
	transport.provider = provider;
	transport.api = "script";
	return transport;
}

/** Resolve with the gate; reject as a real transport does when the request's signal aborts. */
function untilAborted(gate: Promise<void>, request: TransportRequest): Promise<void> {
	return new Promise((resolvePromise, reject) => {
		const signal = request.signal;
		const onAbort = (): void => reject(new TauError("aborted", "Request aborted"));
		if (signal?.aborted) return onAbort();
		signal?.addEventListener("abort", onAbort, { once: true });
		gate.then(() => {
			signal?.removeEventListener("abort", onAbort);
			resolvePromise();
		}, reject);
	});
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolvePromise: () => void = () => {};
	const promise = new Promise<void>((r) => {
		resolvePromise = r;
	});
	return { promise, resolve: resolvePromise };
}

async function collect(run: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

const call = (id: string, name: string): ToolCall => ({ type: "toolCall", id, name, arguments: {} });

function textOf(message: object): string {
	const content = "content" in message ? message.content : "";
	if (typeof content === "string") return content;
	return (content as { type: string; text?: string }[])
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
}

test("P94: MiniAgent answers one streamed question on the shared Agent body", async () => {
	const seen: TransportRequest[] = [];
	const settled: boolean[] = [];
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("agent_settled", (event) => {
				settled.push(event.aborted);
			});
		},
	]);
	const agent = new MiniAgent({
		model: { id: "mini-model" },
		transport: scripted("mini", [{ text: "hello there" }], seen),
		systemPrompt: "Be brief.",
		extensions: registry,
	});
	assert.ok(agent instanceof AgentCore);
	assert.ok(!(agent instanceof Agent), "MiniAgent is not the standard Agent");
	const events = await collect(agent.prompt("hi"));
	assert.deepEqual(
		events.map((event) => event.type),
		["text_delta", "text_delta", "text_delta", "text_delta", "assistant_message", "agent_end", "agent_settled"],
	);
	assert.deepEqual(
		agent.messages.map((message) => message.role),
		["system", "user", "assistant"],
	);
	assert.equal((agent.messages[0] as SystemMessage).sections?.prompt, "Be brief.");
	assert.equal(textOf(agent.messages[2]), "hello there");
	assert.equal(seen.length, 1);
	assert.equal(seen[0].model, "mini-model");
	assert.deepEqual(settled, [false]);
	assert.equal(agent.isIdle, true);
	// The log is the agent's: every message has an entry, and the session usage is the agent's count.
	assert.ok(agent.messages.every((message) => agent.entryIdOf(message) !== undefined));
});

test("P94: MiniAgent refuses tool calls with paired error results and never runs the tool", async () => {
	let ran = 0;
	const echo: Tool = {
		name: "echo",
		description: "echo",
		parameters: { type: "object", properties: {} },
		execute: async () => {
			ran++;
			return textResult("echoed");
		},
	};
	const seen: TransportRequest[] = [];
	const settled: boolean[] = [];
	// P108: MiniAgent runs no tools, so tools come from an extension (registered, never declared).
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.registerTool(echo);
			api.on("agent_settled", (event) => {
				settled.push(event.aborted);
			});
		},
	]);
	const agent = new MiniAgent({
		model: { id: "mini-model" },
		transport: scripted("mini", [{ text: "let me", toolCalls: [call("c1", "echo")] }, { text: "plain" }], seen),
		extensions: registry,
	});
	const events: AgentEvent[] = [];
	await assert.rejects(
		async () => {
			for await (const event of agent.prompt("use echo")) events.push(event);
		},
		(error: unknown) =>
			error instanceof TauError && error.code === "unsupported" && /does not run tools/.test(error.message),
	);
	assert.equal(ran, 0);
	assert.deepEqual(
		events.slice(-2).map((event) => event.type),
		["tool_start", "tool_result"],
	);
	assert.deepEqual(
		agent.messages.map((message) => message.role),
		["user", "assistant", "toolResult"],
	);
	const result = agent.messages[2];
	assert.ok(result.role === "toolResult" && result.isError && textOf(result) === MINI_TOOL_REFUSAL);
	// The run reached the loop, so it settled without the consumer; the slot is free again.
	assert.deepEqual(settled, [false]);
	assert.equal(agent.isIdle, true);
	// The transcript stays valid (verifyTranscript), and MiniAgent never declared tools.
	await collect(agent.prompt("again"));
	assert.equal(textOf(agent.messages.at(-1) as AssistantMessage), "plain");
	for (const request of seen) {
		assert.ok(request.messages.every((message) => message.role !== "system" || !message.toolsAdded));
	}
});

test("P94: MiniAgent resumes valid unfinished input and refuses what it does not support", async () => {
	const seen: TransportRequest[] = [];
	const agent = new MiniAgent({
		model: { id: "mini-model" },
		transport: scripted("mini", [{ text: "resumed answer" }, { text: "another answer" }], seen),
	});
	await agent.appendMessage({ role: "user", content: "pending question", timestamp: Date.now() });
	const events = await collect(agent.resume());
	assert.deepEqual(events.at(-1), { type: "agent_settled", aborted: false });
	assert.deepEqual(
		agent.messages.map((message) => message.role),
		["user", "assistant"],
	);
	assert.equal(textOf(seen[0].messages.at(-1) as { content: unknown }), "pending question");

	// A conversation that ends in the reply has nothing to resume.
	await assert.rejects(
		collect(agent.resume()),
		(error: unknown) => error instanceof TauError && error.code === "invalid_state",
	);
	// Image input, queued input and length continuation are the standard loop's.
	await assert.rejects(
		collect(agent.prompt([{ type: "image", data: "AAAA", mimeType: "image/png" }])),
		(error: unknown) => error instanceof TauError && error.code === "unsupported",
	);
	await agent.appendMessage({ role: "user", content: "another question", timestamp: Date.now() });
	await assert.rejects(
		async () => {
			for await (const event of agent.resume())
				if (event.type === "assistant_message") assert.equal(await agent.followUp("later"), "queued");
		},
		(error: unknown) => error instanceof TauError && error.code === "unsupported",
	);
	await assert.rejects(
		collect(agent.prompt("now")),
		(error: unknown) => error instanceof TauError && error.code === "unsupported" && /follow-up/.test(error.message),
	);
	assert.equal(agent.clearQueue().followUp.length, 1, "refused input stays queued, never consumed");
	assert.equal(agent.isIdle, true);
	assert.throws(
		() => new MiniAgent({ model: { id: "m" }, transport: scripted("mini", [], []), continueAfterLength: 1 }),
		(error: unknown) => error instanceof TauError && error.code === "unsupported",
	);
	assert.equal(seen.length, 2, "nothing refused reached the transport");
});

test("P94: cancelling a MiniAgent run mid-stream records the aborted reply and frees the slot", async () => {
	const seen: TransportRequest[] = [];
	const never = new Promise<void>(() => {});
	const agent = new MiniAgent({
		model: { id: "mini-model" },
		transport: scripted("mini", [{ text: "partial reply", gate: never }, { text: "after" }], seen),
	});
	const run = agent.startPrompt("long question");
	const events: AgentEvent[] = [];
	const firstDelta = deferred();
	run.subscribe((event) => {
		events.push(event);
		if (event.type === "text_delta") firstDelta.resolve();
	});
	await firstDelta.promise;
	assert.equal(agent.isIdle, false);
	run.abort("stop");
	await run.done;
	assert.deepEqual(events.at(-1), { type: "agent_settled", aborted: true });
	const reply = agent.messages.at(-1) as AssistantMessage;
	assert.equal(reply.stopReason, "aborted");
	assert.equal(agent.isIdle, true);
	await collect(agent.prompt("next"));
	assert.equal(textOf(agent.messages.at(-1) as AssistantMessage), "after");
});

test("P94: an Agent and a MiniAgent in one process share no queue, log, model or hidden tool", async () => {
	const stdSeen: TransportRequest[] = [];
	const miniSeen: TransportRequest[] = [];
	const toolGate = deferred();
	const toolStarted = deferred();
	const echo: Tool = {
		name: "echo",
		description: "echo",
		parameters: { type: "object", properties: {} },
		execute: async () => {
			toolStarted.resolve();
			await toolGate.promise;
			return textResult("echoed");
		},
	};
	const secret: Tool = {
		name: "secret",
		description: "secret",
		parameters: { type: "object", properties: {} },
		execute: async () => textResult("secret ran"),
		prepareLoadout: () => ({ hiddenDeclarations: ["secret"] }),
	};
	const std = new Agent({
		model: { id: "std-model" },
		transport: scripted("std", [{ text: "calling", toolCalls: [call("s1", "echo")] }, { text: "std done" }], stdSeen),
		tools: [echo, secret],
	});
	const miniFirst = deferred();
	const mini = new MiniAgent({
		model: { id: "mini-model" },
		transport: scripted(
			"mini",
			[{ text: "mini partial", gate: new Promise(() => {}) }, { text: "mini again" }],
			miniSeen,
		),
		// P108: an agent that runs no tools takes the same tools from an extension, never declared.
		extensions: await ExtensionRegistry.load([
			(api) => {
				api.registerTool(echo);
				api.registerTool(secret);
			},
		]),
	});

	const stdRun = std.startPrompt("std question");
	const stdEvents: AgentEvent[] = [];
	stdRun.subscribe((event) => {
		stdEvents.push(event);
	});
	await toolStarted.promise;
	const miniRun = mini.startPrompt("mini question");
	const miniEvents: AgentEvent[] = [];
	miniRun.subscribe((event) => {
		miniEvents.push(event);
		if (event.type === "text_delta") miniFirst.resolve();
	});
	await miniFirst.promise;

	// Interleaved input: steering goes to the agent it was given to, only.
	assert.equal(await std.steer("std steer"), "queued");
	assert.equal(std.hasQueuedMessages(), true);
	assert.equal(mini.hasQueuedMessages(), false);
	std.setModel("std-model-2");
	assert.equal(mini.model, "mini-model");

	miniRun.abort("cancel mini");
	await miniRun.done;
	assert.equal(std.isIdle, false, "cancelling the mini run leaves the standard run going");
	toolGate.resolve();
	await stdRun.done;

	assert.deepEqual(miniEvents.at(-1), { type: "agent_settled", aborted: true });
	assert.deepEqual(stdEvents.at(-1), { type: "agent_settled", aborted: false });
	assert.ok(stdEvents.some((event) => event.type === "user_message" && textOf(event.message) === "std steer"));
	assert.equal(std.hasQueuedMessages(), false);

	// Logs: each holds its own conversation only.
	const stdText = std.messages.map(textOf).join("|");
	const miniText = mini.messages.map(textOf).join("|");
	assert.doesNotMatch(stdText, /mini/);
	assert.doesNotMatch(miniText, /std/);
	assert.deepEqual(
		std.messages.filter((message) => message.role !== "system").map((message) => message.role),
		["user", "assistant", "toolResult", "user", "assistant"],
	);
	assert.deepEqual(
		mini.messages.map((message) => message.role),
		["user", "assistant"],
	);
	// Models: the switch reached the standard agent's next request, not the mini one's.
	assert.deepEqual(
		stdSeen.map((request) => request.model),
		["std-model", "std-model-2"],
	);
	assert.deepEqual(
		miniSeen.map((request) => request.model),
		["mini-model"],
	);
	// Hidden tools: the standard loadout hides `secret` from its requests; the mini agent declared none.
	const declared = (request: TransportRequest): string[] =>
		request.messages.flatMap((message) =>
			message.role === "system" ? (message.toolsAdded ?? []).map((tool) => tool.name) : [],
		);
	assert.ok(declared(stdSeen[0]).includes("echo"));
	assert.ok(!declared(stdSeen[0]).includes("secret"));
	assert.ok(!declared((await std.nextRequest()).request as TransportRequest).includes("secret"));
	assert.deepEqual(declared(miniSeen[0]), []);
	// The cancelled agent still answers on its own.
	await collect(mini.prompt("mini follow"));
	assert.equal(textOf(mini.messages.at(-1) as AssistantMessage), "mini again");
});

// Static imports only: `import type` / `export type` are erased (as scripts/check-structure.mjs reads them).
const STATIC_IMPORT = /^(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?["'](\.[^"']+)["']/gm;

function valueGraph(entry: string): Map<string, string | undefined> {
	const via = new Map<string, string | undefined>([[entry, undefined]]);
	const queue = [entry];
	while (queue.length > 0) {
		const file = queue.shift() as string;
		for (const match of readFileSync(file, "utf8").matchAll(STATIC_IMPORT)) {
			const next = resolve(dirname(file), match[1]);
			if (!existsSync(next) || via.has(next)) continue;
			via.set(next, file);
			queue.push(next);
		}
	}
	return via;
}

test("P94: the custom entry has no value path to the standard loop or the default entry", () => {
	const forbidden = ["turn-loop.ts", "agent.ts", "index.ts"].map((name) => join(SRC, name));
	for (const entry of [MINI, join(SRC, "agent-core.ts"), join(SRC, "loop-contract.ts")]) {
		const graph = valueGraph(entry);
		for (const file of forbidden) {
			const chain: string[] = [];
			for (let at: string | undefined = file; at !== undefined && graph.has(at); at = graph.get(at)) {
				chain.unshift(relative(ROOT, at));
			}
			assert.ok(!graph.has(file), `${relative(ROOT, entry)} reaches ${chain.join(" → ")}`);
		}
	}
	// The default entry is the one that picks the standard loop.
	assert.ok(valueGraph(join(SRC, "agent.ts")).has(join(SRC, "turn-loop.ts")));
});

async function bundle(contents: string): Promise<{ bytes: Uint8Array; inputs: Record<string, number> }> {
	const output = await build({
		stdin: { contents, resolveDir: ROOT },
		bundle: true,
		write: false,
		metafile: true,
		format: "esm",
		platform: "neutral",
		target: "es2020",
		minify: true,
		legalComments: "none",
	});
	const inputs = Object.values(output.metafile.outputs)[0].inputs;
	return {
		bytes: output.outputFiles[0].contents,
		inputs: Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.bytesInOutput])),
	};
}

const loopBytes = (inputs: Record<string, number>): number =>
	Object.entries(inputs)
		.filter(([name]) => /(^|\/)turn-loop\.ts$/.test(name))
		.reduce((sum, [, bytes]) => sum + bytes, 0);

test("P94: a MiniAgent bundle carries no standard loop bytes, is smaller, and answers for real", async (t) => {
	const standard = await bundle("export {Agent} from './packages/kernel/src/index.ts'");
	const mini = await bundle("export {MiniAgent} from './test-fixtures/mini-agent/mini.ts'");
	t.diagnostic(
		`esbuild minified ESM: Agent ${standard.bytes.length} B (turn-loop ${loopBytes(standard.inputs)} B), MiniAgent ${mini.bytes.length} B (turn-loop ${loopBytes(mini.inputs)} B)`,
	);
	assert.ok(loopBytes(standard.inputs) > 0, "the standard entry bundles the standard loop");
	assert.equal(loopBytes(mini.inputs), 0, "the mini entry bundles no standard loop bytes");
	assert.ok(
		!Object.keys(mini.inputs).some((name) => /kernel\/src\/(agent|index)\.ts$/.test(name)),
		"the mini entry bundles neither the default entry nor the barrel",
	);
	assert.ok(mini.bytes.length < standard.bytes.length);

	// The bundled MiniAgent runs a real streamed question and answer.
	const source = new TextDecoder().decode(mini.bytes);
	const module = (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)) as {
		MiniAgent: typeof MiniAgent;
	};
	const seen: TransportRequest[] = [];
	const agent = new module.MiniAgent({
		model: { id: "bundled" },
		transport: scripted("mini", [{ text: "bundled answer" }], seen),
	});
	const events = await collect(agent.prompt("from the bundle"));
	assert.equal(events.at(-1)?.type, "agent_settled");
	assert.equal(textOf(agent.messages.at(-1) as AssistantMessage), "bundled answer");
	assert.equal(seen[0].model, "bundled");
});
