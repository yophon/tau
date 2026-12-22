// Pack smoke: prove the published artifact works for a real consumer. Packs
// @yophon/tau-kernel and @yophon/tau-providers (P70: the OpenAI-compatible client
// left the kernel), installs the tarballs into a bare temp project, then (1)
// runs a two-turn scripted agent loop through the built JS — P100: and replaces the loop and
// the tool execution through ./compose and ./standard, P117: and drives an agent and the loop with
// ./testing's scripted transport — and (2) typechecks a
// consumer TS file against the shipped d.ts, the composition entries' included. (3) P24e: packs ext-tool-search and
// ext-codemode too and runs a codemode script from the installed layout, so the
// pi-codemode worker and wasm resolve as they will after `npm i` (needs the
// registry for @earendil-works/pi-codemode).
// (4) P25: the CLI's TUI from an installed layout — its built tui/ modules next
// to the packed kernel and protocol (P57: the TUI is a protocol client; a small
// scripted server answers it here) and the exact ink/react/string-width versions
// the CLI pins, loaded and rendered once. The CLI tarball itself pins its internal deps
// to registry URLs (shrinkwrap), so the full cli install runs after publishing.
// (5) P36: host-node from its tarball (smoke-pack-host-node.mjs): photon's wasm
// and the image worker resolve from dist, and a background command runs.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withPublishManifest } from "./release-lib.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const kernelDir = join(root, "packages/kernel");
const packageDir = (dir) => join(root, "packages", dir);
const workDir = join(tmpdir(), `tau-pack-smoke-${Date.now()}`);
mkdirSync(workDir, { recursive: true });

function commandForPlatform(command) {
	return process.platform === "win32" && (command === "npm" || command === "npx") ? `${command}.cmd` : command;
}

function run(command, args, options = {}) {
	const result = spawnSync(commandForPlatform(command), args, {
		cwd: options.cwd,
		encoding: "utf8",
		shell: process.platform === "win32",
		stdio: ["inherit", "pipe", "pipe"],
	});
	if (result.status !== 0) {
		throw new Error(`Command failed: ${command} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
	}
	return result;
}

const CONSUMER_MJS = `
import { Agent, createIncrementalUtf8Decoder } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

const encoder = new TextEncoder();
function sse(payloads) {
	const bytes = encoder.encode([...payloads.map((p) => \`data: \${JSON.stringify(p)}\\n\\n\`), "data: [DONE]\\n\\n"].join(""));
	const chunks = [];
	for (let i = 0; i < bytes.length; i += 3) chunks.push(bytes.slice(i, i + 3));
	let index = 0;
	return {
		ok: true,
		status: 200,
		text: async () => "",
		body: {
			getReader: () => ({
				read: async () => (index >= chunks.length ? { done: true } : { done: false, value: chunks[index++] }),
				cancel: () => undefined,
			}),
		},
	};
}

const turns = [
	sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "echo", arguments: '{"text":"你好"}' } }] }, finish_reason: "tool_calls" }] }]),
	sse([{ choices: [{ delta: { content: "回声：你好 ☀️" }, finish_reason: "stop" }] }]),
];
let call = 0;
const platform = {
	fetch: async () => turns[call++],
	createUtf8Decoder: createIncrementalUtf8Decoder,
	randomBytes: (n) => new Uint8Array(n),
};
let echoed;
const agent = new Agent({
	model: { id: "m" },
	transport: createOpenAICompatTransport({ baseUrl: "https://fake.test/v1", model: "m" }, platform),
	platform,
	tools: [{
		name: "echo",
		description: "echo",
		parameters: { type: "object", properties: { text: { type: "string" } } },
		execute: async (args) => { echoed = args.text; return { content: [{ type: "text", text: String(args.text) }] }; },
	}],
});
let text = "";
for await (const event of agent.prompt("说你好")) {
	if (event.type === "text_delta") text += event.delta;
}
if (text !== "回声：你好 ☀️" || echoed !== "你好") {
	throw new Error(\`unexpected result: text=\${text} echoed=\${echoed}\`);
}
console.log("pack smoke runtime ok");
`;

// P100: replace parts from the installed tarball — a host's own driver and the standard loop without tools
// (./compose, ./standard) — and the standard parts reproduce the default Agent's tool run.
const COMPOSE_MJS = `
import assert from "node:assert/strict";
import { AgentCore, createNestedCalls, createSessionLog, NO_TOOLS_TEXT, noToolExecution, pullResponse } from "@yophon/tau-kernel/compose";
import { batchToolExecution, createTurnLoop } from "@yophon/tau-kernel/standard";
import { emptyUsage } from "@yophon/tau-kernel";

const replies = (list) => {
	const transport = async function* (request) {
		const reply = list.shift();
		yield { type: "text_delta", delta: reply.text };
		for (const toolCall of reply.calls ?? []) yield { type: "tool_call", toolCall };
		yield { type: "response_end", message: { role: "assistant", content: [{ type: "text", text: reply.text }, ...(reply.calls ?? [])],
			api: "fake", provider: "fake", model: request.model, usage: emptyUsage(), stopReason: reply.calls ? "toolUse" : "stop", timestamp: Date.now() } };
	};
	transport.provider = "fake";
	transport.api = "fake";
	return transport;
};
const oneShot = (ports) => ({
	async *prompt(input, signal) {
		const ctx = ports.hooks.context();
		if (input === "cancel") {
			ports.run.enterLoop();
			yield { type: "text_delta", delta: "" };
			assert.equal(signal.aborted, true);
			return "aborted";
		}
		await ports.commit.commitMessage({ role: "user", content: input, timestamp: Date.now() }, ctx);
		ports.run.enterLoop();
		try {
			const partial = { role: "assistant", content: [], api: "fake", provider: "fake", model: ports.model.model, usage: emptyUsage(), stopReason: "pending", timestamp: Date.now() };
			const stream = ports.model.transport({ messages: [...ports.session.messages], signal, model: ports.model.model });
			const streamed = yield* pullResponse(ports.hooks, stream, partial, ctx, partial.timestamp, signal);
			const { message } = await ports.commit.commitReply(streamed.message ?? partial, ctx);
			yield { type: "assistant_message", message };
			yield { type: "agent_end", messages: ports.session.messages };
			return "completed";
		} finally {
			ports.run.exitLoop();
		}
	},
	resume: async function* () { throw new Error("one-shot"); },
});
const text = (agent) => agent.messages.at(-1).content.map((block) => block.text ?? "").join("");
const drain = async (run) => { for await (const _event of run) {} };
let ran = 0;
const echo = { name: "echo", description: "echo", parameters: { type: "object", properties: {} }, execute: async () => { ran++; return { content: [{ type: "text", text: "ran" }] }; } };
const call = { type: "toolCall", id: "c1", name: "echo", arguments: {} };

const custom = new AgentCore({ model: { id: "m" }, transport: replies([{ text: "own driver" }, { text: "again" }]) },
	{ loop: oneShot });
await drain(custom.prompt("hi"));
if (text(custom) !== "own driver") throw new Error(\`custom driver: \${text(custom)}\`);

const pending = custom.prompt("cancel");
await pending.next();
custom.abort();
assert.deepEqual((await pending.next()).value, { type: "agent_settled", aborted: true });
await drain(pending);
await assert.rejects(drain(custom.resume()), /one-shot/);
assert.equal(custom.isIdle, true);
await drain(custom.prompt("second"));
assert.equal(text(custom), "again");
assert.deepEqual(custom.messages.map(m => m.role), ["user", "assistant", "user", "assistant"]);
assert.deepEqual(custom.getDeclaredTools(), []);
const parts = { loop: createTurnLoop, session: createSessionLog, tools: noToolExecution };
try {
	new AgentCore({ model: { id: "m" }, transport: replies([]), tools: [echo] }, parts);
	throw new Error("explicit tools must be rejected when tool execution is disabled");
} catch (error) {
	if (error.code !== "unsupported") throw error;
}
const toolless = new AgentCore({ model: { id: "m" }, transport: replies([{ text: "calling", calls: [call] }, { text: "done" }]) }, parts);
await drain(toolless.prompt("go"));
const refused = toolless.messages.find((message) => message.role === "toolResult");
if (ran !== 0 || !JSON.stringify(refused.content).includes(NO_TOOLS_TEXT) || toolless.getDeclaredTools().length !== 0) {
	throw new Error("the composition without tools ran or declared a tool");
}

const standard = new AgentCore({ model: { id: "m" }, transport: replies([{ text: "calling", calls: [call] }, { text: "done" }]), tools: [echo] },
	{ loop: createTurnLoop, session: createSessionLog, tools: batchToolExecution });
await drain(standard.prompt("go"));
if (ran !== 1 || text(standard) !== "done") throw new Error("the standard parts did not run the tool");

// P113: every part the host's own — a session log of the three required members (messages, record,
// flushWrites), a loop, the model channel above and a tool execution — answers through one tool call.
const stored = [];
const ownLog = ({ seed }) => {
	let messages = Object.freeze([...seed]);
	return {
		get messages() { return messages; },
		async record(message) {
			messages = Object.freeze([...messages, message]);
			stored.push(message.role);
			return String(messages.length);
		},
		async flushWrites() {},
	};
};
const toolLoop = (ports) => ({
	async *prompt(input, signal) {
		const ctx = ports.hooks.context();
		await ports.session.recoverInterruptedBatch();
		await ports.commit.commitMessage({ role: "user", content: input, timestamp: Date.now() }, ctx);
		ports.run.enterLoop();
		try {
			for (;;) {
				const view = ports.tools.requestTools();
				const partial = { role: "assistant", content: [], api: "fake", provider: "fake", model: ports.model.model, usage: emptyUsage(), stopReason: "pending", timestamp: Date.now() };
				const stream = ports.model.transport({ messages: [...ports.session.messages], tools: ports.tools.computeLoadout().declared, signal, model: ports.model.model });
				const streamed = yield* pullResponse(ports.hooks, stream, partial, ctx, partial.timestamp, signal);
				const { message } = await ports.commit.commitReply(streamed.message ?? partial, ctx);
				yield { type: "assistant_message", message };
				const calls = message.content.filter((block) => block.type === "toolCall");
				if (calls.length === 0) break;
				yield* ports.tools.runSequential(calls, view, ctx, signal, { messages: [], entryIds: [], terminate: [] });
			}
			yield { type: "agent_end", messages: ports.session.messages };
			return "completed";
		} finally {
			ports.run.exitLoop();
		}
	},
	resume: async function* () { throw new Error("prompt only"); },
});
const ownTools = (host) => {
	const runSequential = async function* (calls, tools, ctx, signal, batch) {
		for (const toolCall of calls) {
			yield { type: "tool_start", toolCall };
			const outcome = await tools.get(toolCall.name).execute(toolCall.arguments, signal, undefined, host.toolContext(ctx, toolCall.id, signal));
			yield await host.commit(toolCall, outcome, ctx, batch);
		}
	};
	return { runsTools: true, createNestedCalls, runSequential, runParallel: runSequential, runNested: async () => { throw new Error("no nested calls"); } };
};
const own = new AgentCore({ model: { id: "m" }, transport: replies([{ text: "calling", calls: [call] }, { text: "all my own parts" }]), tools: [echo] },
	{ loop: toolLoop, session: ownLog, tools: ownTools });
ran = 0;
const ownEvents = [];
for await (const event of own.prompt("go")) ownEvents.push(event.type);
assert.equal(ran, 1);
assert.equal(text(own), "all my own parts");
assert.deepEqual(stored, ["user", "assistant", "toolResult", "assistant"]);
assert.deepEqual(own.messages.map((message) => message.role), stored);
assert.deepEqual(ownEvents.filter((type) => type !== "text_delta"), ["assistant_message", "tool_start", "tool_result", "assistant_message", "agent_end", "agent_settled"]);
// What the three members cannot back is refused, not dropped.
assert.throws(() => own.sessionManager(), { code: "unsupported" });
await assert.rejects(own.setSessionName("name"), { code: "unsupported" });
assert.equal(stored.length, 4);
console.log("pack smoke compose ok");
`;

// P114: the lightweight loop from the installed tarball (./loop, ./loop/tools) — a host that keeps its
// own messages asks once, then runs one tool call and the answer after it, with no Agent.
const LOOP_MJS = `
import assert from "node:assert/strict";
import { emptyUsage } from "@yophon/tau-kernel";
import { inspectHistory, runLoop } from "@yophon/tau-kernel/loop";
import { fixedTools } from "@yophon/tau-kernel/loop/tools";

const replies = (list) => async function* (request) {
	const reply = list.shift();
	yield { type: "response_end", message: { role: "assistant", content: reply.calls ?? [{ type: "text", text: reply.text }],
		api: "fake", provider: "fake", model: request.model, usage: emptyUsage(), stopReason: reply.calls ? "toolUse" : "stop", timestamp: Date.now() } };
};
// The host's own store: each message with whether the run ends on it.
const store = [];
const append = (message, info) => { store.push({ message, final: info.final }); };
const history = () => store.map((row) => row.message);
const rows = () => store.map((row) => [row.message.role, row.final]);

for await (const _event of runLoop({ model: "m", input: "hi", transport: replies([{ text: "hello" }]), append })) {}
assert.deepEqual(rows(), [["user", false], ["assistant", true]]);

let echoed;
const tools = fixedTools([{
	name: "echo",
	description: "echo",
	parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	execute: async (args) => { echoed = args.text; return { content: [{ type: "text", text: String(args.text) }] }; },
}]);
const call = { type: "toolCall", id: "c1", name: "echo", arguments: { text: "你好" } };
let end;
const types = [];
for await (const event of runLoop({ model: "m", input: "echo", history: history(), tools, append, transport: replies([{ calls: [call] }, { text: "done" }]) })) {
	types.push(event.type);
	if (event.type === "agent_end") end = event.messages;
}
assert.equal(echoed, "你好");
assert.deepEqual(rows().slice(2), [["system", false], ["user", false], ["assistant", false], ["toolResult", false], ["assistant", true]]);
assert.deepEqual(types, ["assistant_message", "tool_start", "tool_result", "assistant_message", "agent_end", "agent_settled"]);
assert.deepEqual(end.map((message) => message.role), history().map((message) => message.role));
assert.deepEqual(inspectHistory(history()).pending, []);
await assert.rejects(runLoop({ model: "m", history: history(), transport: replies([]) }).next(), { code: "invalid_state" });
console.log("pack smoke loop ok");
`;

// P114: the loop entries' declarations resolve from dist; the tool set is opaque to the host.
const LOOP_TS = `
import type { AgentEvent, AgentMessage, ChatTransport, Tool } from "@yophon/tau-kernel";
import { inspectHistory, type LoopOptions, type LoopTools, runLoop } from "@yophon/tau-kernel/loop";
import { fixedTools } from "@yophon/tau-kernel/loop/tools";

declare const transport: ChatTransport;
const tool: Tool = {
	name: "t",
	description: "d",
	parameters: { type: "object" },
	execute: async () => ({ content: [{ type: "text" as const, text: "" }] }),
};
const tools: LoopTools = fixedTools([tool], { timeoutMs: 1000, sleep: async () => {} });
const stored: { message: AgentMessage; final: boolean }[] = [];
const options: LoopOptions = {
	model: "m",
	transport,
	input: "hi",
	history: stored.map((row) => row.message),
	systemPrompt: "s",
	thinkingLevel: "low",
	maxTurns: 4,
	tools,
	append: (message, info) => {
		stored.push({ message, final: info.final });
	},
};
const events: AsyncGenerator<AgentEvent> = runLoop(options);
const { last, pending } = inspectHistory(stored.map((row) => row.message));
const role: AgentMessage["role"] | undefined = last?.role;
const ids: string[] = pending.map((call) => call.id);
// @ts-expect-error A tool list is not a LoopTools: only fixedTools() makes one.
const wrong: LoopOptions = { model: "m", transport, tools: [tool] };
void events;
void role;
void ids;
void wrong;
`;

// P117: the scripted model channel for tests from the installed tarball (./testing), driving the
// default Agent and the lightweight loop.
const TESTING_MJS = `
import assert from "node:assert/strict";
import { Agent } from "@yophon/tau-kernel";
import { runLoop } from "@yophon/tau-kernel/loop";
import { assistantMessage, scriptedTransport } from "@yophon/tau-kernel/testing";

let echoed;
const echo = {
	name: "echo",
	description: "echo",
	parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	execute: async (args) => { echoed = args.text; return { content: [{ type: "text", text: String(args.text) }] }; },
};
const transport = scriptedTransport([{ toolCalls: [{ name: "echo", arguments: { text: "你好" } }] }, "回声：你好 ☀️"], { chunkSize: 2 });
const agent = new Agent({ model: { id: "m" }, transport, tools: [echo] });
let text = "";
for await (const event of agent.prompt("说你好")) {
	if (event.type === "text_delta") text += event.delta;
}
assert.equal(echoed, "你好");
assert.equal(text, "回声：你好 ☀️");
assert.equal(transport.requests.length, 2);
assert.equal(transport.remaining, 0);

const stored = [];
for await (const _event of runLoop({ model: "m", input: "hi", transport: scriptedTransport([{ error: "HTTP 503" }]), append: (message) => void stored.push(message) })) {}
assert.equal(stored.at(-1).stopReason, "error");
assert.equal(stored.at(-1).errorMessage, "HTTP 503");
assert.equal(assistantMessage("hello").content[0].text, "hello");
await assert.rejects((async () => { for await (const _event of runLoop({ model: "m", input: "hi", transport: scriptedTransport([]) })) {} })(), /request 1 has no scripted reply/);
console.log("pack smoke testing ok");
`;

// P117: the testing entry's declarations resolve from dist.
const TESTING_TS = `
import type { AssistantMessage, ChatTransport } from "@yophon/tau-kernel";
import {
	assistantMessage,
	type ScriptedMessage,
	type ScriptedReply,
	type ScriptedTransport,
	scriptedTransport,
} from "@yophon/tau-kernel/testing";

const written: ScriptedMessage = { text: "t", toolCalls: [{ name: "echo", arguments: { text: "x" }, id: "c1" }] };
const replies: ScriptedReply[] = ["text", written, { error: "boom" }, async (request) => \`\${request.messages.length}\`];
const transport: ScriptedTransport = scriptedTransport(replies, { chunkSize: 4 });
const channel: ChatTransport = transport;
const left: number = transport.remaining;
const seen: number = transport.requests.length;
const message: AssistantMessage = assistantMessage(written);
// @ts-expect-error A reply function is not a written-out reply.
assistantMessage(() => "late");
void channel;
void left;
void seen;
void message;
`;

const CODEMODE_MJS = `
import { Agent, createIncrementalUtf8Decoder } from "@yophon/tau-kernel";
import { createNodeCodemodeExtension } from "@yophon/tau-ext-codemode/node";
import { ExtensionRegistry } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

const encoder = new TextEncoder();
const sse = (payloads) => {
	const bytes = encoder.encode([...payloads.map((p) => \`data: \${JSON.stringify(p)}\\n\\n\`), "data: [DONE]\\n\\n"].join(""));
	let sent = false;
	return { ok: true, status: 200, text: async () => "", body: { getReader: () => ({
		read: async () => (sent ? { done: true } : ((sent = true), { done: false, value: bytes })),
		cancel: () => undefined,
	}) } };
};
const code = 'const r = await tools.echo({ text: "hi" }); return r + "!";';
const turns = [
	sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "codemode", arguments: JSON.stringify({ code }) } }] }, finish_reason: "tool_calls" }] }]),
	sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]),
];
let call = 0;
const registry = await ExtensionRegistry.load([createNodeCodemodeExtension()]);
const platform = { fetch: async () => turns[call++], createUtf8Decoder: createIncrementalUtf8Decoder, randomBytes: (n) => new Uint8Array(n) };
const agent = new Agent({
	model: { id: "m" },
	transport: createOpenAICompatTransport({ baseUrl: "https://fake.test/v1", model: "m" }, platform),
	platform,
	extensions: registry,
	tools: [{ name: "echo", description: "echo", parameters: { type: "object", properties: { text: { type: "string" } } },
		execute: async (args) => ({ content: [{ type: "text", text: String(args.text) }] }) }],
});
agent.setActiveTools([...agent.getActiveTools(), "codemode"]);
for await (const _event of agent.prompt("go")) {}
const result = agent.messages.find((m) => m.role === "toolResult");
const text = result.content.map((block) => block.text ?? "").join("");
if (!/^Script completed/.test(text) || !text.endsWith("hi!")) throw new Error(\`unexpected codemode result: \${text}\`);
console.log("pack smoke codemode ok");
`;

const TUI_MJS = `
import { PassThrough } from "node:stream";
import React from "react";
import { render } from "ink";
import { createMemoryTransportPair, JsonRpcPeer, TauClient } from "@yophon/tau-protocol";
import { App } from "./tui/app.js";
import { TuiController } from "./tui/controller.js";
import { TuiSession } from "./tui/session-client.js";

// A scripted server with one empty session: what the TUI asks for at start.
const [clientEnd, serverEnd] = createMemoryTransportPair();
const server = new JsonRpcPeer(serverEnd, { idPrefix: "s" });
const extensions = { tools: 0, commands: 0, shortcuts: 0, messageRenderers: 0, entryRenderers: 0, toolRenderers: 0,
	widgets: 0, statusItems: 0, diagnostics: 0, autocompleteProviders: 0, markdownTransformers: 0 };
const state = { id: "s1", cwd: process.cwd(), model: "m", modelChoices: ["m"], permissionMode: "supervised",
	sessionUsage: {}, contextUsage: { tokens: 0 }, tools: { all: [], active: [] }, running: false,
	lastSessionStart: "startup", extensionsVersion: 0, extensions, foregroundCommands: 0, queued: false };
server.onRequest("initialize", () => ({ serverInfo: { name: "pack-smoke", version: "0" }, protocolVersion: "tau/1" }));
server.onRequest("thread/start", () => ({
	thread: { id: "s1", cwd: process.cwd(), model: "m", status: "idle" }, events: [], seq: 0, messages: [], state,
}));
server.onRequest("command/list", () => ({ commands: [], shortcuts: [] }));
server.onRequest("surfaces/read", () => ({ status: [], widgets: [] }));
const client = new TauClient(clientEnd, { name: "pack-smoke" });
await client.initialize({ nativeEvents: true, width: 80 });
const session = new TuiSession(client);
await session.join("thread/start", {});
const controller = new TuiController(
	{ session, cwd: process.cwd() },
	{ columns: () => 80, readBranch: () => undefined },
);
const stdout = new PassThrough();
stdout.columns = 80;
let output = "";
stdout.on("data", (chunk) => { output += chunk; });
const stdin = new PassThrough();
stdin.isTTY = true;
stdin.setRawMode = () => stdin;
stdin.ref = () => stdin;
stdin.unref = () => stdin;
const ink = render(React.createElement(App, { controller }), { stdout, stdin, debug: true, patchConsole: false, exitOnCtrlC: false });
await controller.start();
controller.store.flush();
await new Promise((resolve) => setTimeout(resolve, 100));
ink.unmount();
await controller.stop();
if (!output.includes("tau · /help for commands") || !output.includes("╭")) throw new Error(\`unexpected TUI output: \${output}\`);
console.log("pack smoke tui ok");
`;

const CONSUMER_TS = `
import { Agent, type AgentEvent, type AgentMessage, type Platform, type Tool } from "@yophon/tau-kernel";
import {
	AgentCore,
	type AgentLog,
	type AgentParts,
	createSessionLog,
	type LoopFactory,
	noToolExecution,
	type RequestTools,
	type SessionFactory,
} from "@yophon/tau-kernel/compose";
import { batchToolExecution, createTurnLoop } from "@yophon/tau-kernel/standard";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

const platform: Platform = {
	fetch: async () => ({ ok: true, status: 200, text: async () => "", body: null }),
	createUtf8Decoder: () => ({ decode: () => "", flush: () => "" }),
	randomBytes: (n: number) => new Uint8Array(n),
};
const tool: Tool = {
	name: "t",
	description: "d",
	parameters: { type: "object" },
	execute: async () => ({ content: [{ type: "text" as const, text: "" }] }),
};
const agent = new Agent({
	model: { id: "m" },
	transport: createOpenAICompatTransport({ baseUrl: "https://x/v1", model: "m" }, platform),
	platform,
	tools: [tool],
});
const _events: AsyncGenerator<AgentEvent> = agent.prompt("hi");
void _events;

// P100: the composition entries' declarations resolve from dist through the exports map.
const loop: LoopFactory = (ports) => ({
	async *prompt() {
		const view: RequestTools = ports.tools.requestTools();
		void view.has("t");
		return "completed";
	},
	async *resume() {
		return "completed";
	},
});
const parts: AgentParts = { loop, session: createSessionLog, tools: noToolExecution };
const minimal: AgentCore = new AgentCore({ model: { id: "m" }, transport: agent.transport }, { loop });
void minimal;
const composed: AgentCore = new AgentCore({ model: { id: "m" }, transport: agent.transport }, parts);
const standardParts: AgentParts = { loop: createTurnLoop, session: createSessionLog, tools: batchToolExecution };
const caps: import("@yophon/tau-kernel/compose").LoopCapabilities | undefined = createTurnLoop.capabilities;
const writer: import("@yophon/tau-kernel").SessionWriter | undefined = composed.extensionContext().writer;
// P113: a session log is the three required members; the standard one has every optional member too.
const ownLog: SessionFactory = ({ seed }) => {
	let messages: readonly AgentMessage[] = [...seed];
	const log: AgentLog = {
		get messages() {
			return messages;
		},
		async record(message) {
			messages = [...messages, message];
			return String(messages.length);
		},
		async flushWrites() {},
	};
	return log;
};
const ownParts: AgentParts = { loop, session: ownLog };
const fullLog: Required<AgentLog> = createSessionLog({ session: undefined, seed: [], platform, onBranchLoaded() {} });
void ownParts;
void fullLog;
void caps;
void writer;
void composed;
void standardParts;
`;

try {
	const tarball = await withPublishManifest(kernelDir, "kernel", async () => {
		run("npm", ["pack", "--ignore-scripts", "--pack-destination", workDir], { cwd: kernelDir });
		const name = readdirSync(workDir).find((file) => file.endsWith(".tgz"));
		if (!name) throw new Error("npm pack produced no tarball");
		return join(workDir, name);
	});

	// P70: the OpenAI-compatible transport the consumers use is in @yophon/tau-providers.
	const providersBefore = new Set(readdirSync(workDir));
	await withPublishManifest(packageDir("providers"), "providers", async () => {
		run("npm", ["pack", "--ignore-scripts", "--pack-destination", workDir], { cwd: packageDir("providers") });
	});
	const providersName = readdirSync(workDir).find((file) => file.endsWith(".tgz") && !providersBefore.has(file));
	if (!providersName) throw new Error("npm pack produced no tarball for providers");
	const providersTarball = join(workDir, providersName);

	const consumerDir = join(workDir, "consumer");
	mkdirSync(consumerDir);
	writeFileSync(join(consumerDir, "package.json"), JSON.stringify({ name: "consumer", type: "module" }, null, "\t"));
	run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball, providersTarball], {
		cwd: consumerDir,
	});

	writeFileSync(join(consumerDir, "main.mjs"), CONSUMER_MJS);
	const runtime = run("node", ["main.mjs"], { cwd: consumerDir });
	if (!runtime.stdout.includes("pack smoke runtime ok")) throw new Error(`runtime smoke failed:\n${runtime.stdout}`);
	writeFileSync(join(consumerDir, "compose.mjs"), COMPOSE_MJS);
	const compose = run("node", ["compose.mjs"], { cwd: consumerDir });
	if (!compose.stdout.includes("pack smoke compose ok")) throw new Error(`compose smoke failed:\n${compose.stdout}`);
	writeFileSync(join(consumerDir, "loop.mjs"), LOOP_MJS);
	const loop = run("node", ["loop.mjs"], { cwd: consumerDir });
	if (!loop.stdout.includes("pack smoke loop ok")) throw new Error(`loop smoke failed:\n${loop.stdout}`);
	writeFileSync(join(consumerDir, "testing.mjs"), TESTING_MJS);
	const testing = run("node", ["testing.mjs"], { cwd: consumerDir });
	if (!testing.stdout.includes("pack smoke testing ok")) throw new Error(`testing smoke failed:\n${testing.stdout}`);

	writeFileSync(join(consumerDir, "consumer.ts"), CONSUMER_TS);
	writeFileSync(join(consumerDir, "loop.ts"), LOOP_TS);
	writeFileSync(join(consumerDir, "testing.ts"), TESTING_TS);
	run("npx", [
		"tsc",
		"--noEmit",
		"--strict",
		"--target",
		"es2023",
		"--module",
		"preserve",
		"--moduleResolution",
		"bundler",
		join(consumerDir, "consumer.ts"),
		join(consumerDir, "loop.ts"),
		join(consumerDir, "testing.ts"),
	]);

	// P24e: codemode from packed tarballs (kernel + ext-tool-search + ext-codemode; P70: + providers).
	const tarballs = [tarball, providersTarball];
	for (const [dir, name] of [
		["ext-tool-search", "ext-tool-search"],
		["ext-codemode", "ext-codemode"],
	]) {
		const before = new Set(readdirSync(workDir));
		await withPublishManifest(packageDir(dir), name, async () => {
			run("npm", ["pack", "--ignore-scripts", "--pack-destination", workDir], { cwd: packageDir(dir) });
		});
		const created = readdirSync(workDir).find((file) => file.endsWith(".tgz") && !before.has(file));
		if (!created) throw new Error(`npm pack produced no tarball for ${dir}`);
		tarballs.push(join(workDir, created));
	}
	const codemodeDir = join(workDir, "codemode-consumer");
	mkdirSync(codemodeDir);
	writeFileSync(
		join(codemodeDir, "package.json"),
		JSON.stringify({ name: "codemode-consumer", type: "module" }, null, "\t"),
	);
	run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", ...tarballs], { cwd: codemodeDir });
	writeFileSync(join(codemodeDir, "main.mjs"), CODEMODE_MJS);
	const codemode = run("node", ["main.mjs"], { cwd: codemodeDir });
	if (!codemode.stdout.includes("pack smoke codemode ok"))
		throw new Error(`codemode smoke failed:\n${codemode.stdout}`);

	// P25: the TUI's modules load and render from an installed layout.
	const cliPkg = JSON.parse(readFileSync(join(packageDir("cli"), "package.json"), "utf8"));
	const tuiDir = join(workDir, "tui-consumer");
	mkdirSync(tuiDir);
	writeFileSync(join(tuiDir, "package.json"), JSON.stringify({ name: "tui-consumer", type: "module" }, null, "\t"));
	const pinned = ["ink", "react", "string-width", "highlight.js"].map((name) => `${name}@${cliPkg.dependencies[name]}`);
	const protocolBefore = new Set(readdirSync(workDir));
	await withPublishManifest(packageDir("protocol"), "protocol", async () => {
		run("npm", ["pack", "--ignore-scripts", "--pack-destination", workDir], { cwd: packageDir("protocol") });
	});
	const protocolTarball = readdirSync(workDir).find((file) => file.endsWith(".tgz") && !protocolBefore.has(file));
	if (!protocolTarball) throw new Error("npm pack produced no tarball for protocol");
	// P77b: the TUI's form dialog takes the form helpers from @yophon/tau-host-ext (they left the kernel).
	const hostExtBefore = new Set(readdirSync(workDir));
	await withPublishManifest(packageDir("host-ext"), "host-ext", async () => {
		run("npm", ["pack", "--ignore-scripts", "--pack-destination", workDir], { cwd: packageDir("host-ext") });
	});
	const hostExtTarball = readdirSync(workDir).find((file) => file.endsWith(".tgz") && !hostExtBefore.has(file));
	if (!hostExtTarball) throw new Error("npm pack produced no tarball for host-ext");
	run(
		"npm",
		// P74: session titles and /handoff send their request with providers' completeOver.
		[
			"install",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			tarball,
			providersTarball,
			join(workDir, protocolTarball),
			join(workDir, hostExtTarball),
			...pinned,
		],
		{ cwd: tuiDir },
	);
	cpSync(join(packageDir("cli"), "dist", "tui"), join(tuiDir, "tui"), { recursive: true });
	// The TUI also loads the CLI modules it shares with the REPL (P34f: session titles).
	// P37: handoff, the uncommitted-changes check, git paths and the status line JSON; P39: /diff; P44: opening links;
	// P46: presence for push_notification; P62: the shared text helpers and the protocol conversions.
	for (const shared of [
		"session-title.js",
		"handoff.js",
		"dirty-repo.js",
		"git-paths.js",
		"statusline-input.js",
		"git-diff.js",
		"open-url.js",
		"push-notification.js",
		"text.js",
		"wire.js",
	]) {
		cpSync(join(packageDir("cli"), "dist", shared), join(tuiDir, shared));
	}
	writeFileSync(join(tuiDir, "main.mjs"), TUI_MJS);
	const tui = run("node", ["main.mjs"], { cwd: tuiDir });
	if (!tui.stdout.includes("pack smoke tui ok")) throw new Error(`tui smoke failed:\n${tui.stdout}`);

	// P36: host-node's image worker, photon wasm and background commands from an installed layout.
	const hostBefore = new Set(readdirSync(workDir));
	await withPublishManifest(packageDir("host-node"), "host-node", async () => {
		run("npm", ["pack", "--ignore-scripts", "--pack-destination", workDir], { cwd: packageDir("host-node") });
	});
	const hostTarball = readdirSync(workDir).find((file) => file.endsWith(".tgz") && !hostBefore.has(file));
	if (!hostTarball) throw new Error("npm pack produced no tarball for host-node");
	const hostDir = join(workDir, "host-node-consumer");
	mkdirSync(hostDir);
	writeFileSync(
		join(hostDir, "package.json"),
		JSON.stringify({ name: "host-node-consumer", type: "module" }, null, "\t"),
	);
	run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball, join(workDir, hostTarball)], {
		cwd: hostDir,
	});
	cpSync(fileURLToPath(new URL("./smoke-pack-host-node.mjs", import.meta.url)), join(hostDir, "main.mjs"));
	const host = run("node", ["main.mjs"], { cwd: hostDir });
	if (!host.stdout.includes("pack smoke host-node ok")) throw new Error(`host-node smoke failed:\n${host.stdout}`);

	// P59: the web client from its tarball — the built page and its script, found the way the CLI's
	// remote listener finds them (import.meta.resolve of the package.json), and no Preact at run time.
	const webBefore = new Set(readdirSync(workDir));
	await withPublishManifest(packageDir("web"), "web", async () => {
		run("npm", ["pack", "--ignore-scripts", "--pack-destination", workDir], { cwd: packageDir("web") });
	});
	const webTarball = readdirSync(workDir).find((file) => file.endsWith(".tgz") && !webBefore.has(file));
	if (!webTarball) throw new Error("npm pack produced no tarball for web");
	const webDir = join(workDir, "web-consumer");
	mkdirSync(webDir);
	writeFileSync(join(webDir, "package.json"), JSON.stringify({ name: "web-consumer", type: "module" }, null, "\t"));
	run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", join(workDir, webTarball)], { cwd: webDir });
	writeFileSync(
		join(webDir, "main.mjs"),
		`import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const dist = join(dirname(fileURLToPath(import.meta.resolve("@yophon/tau-web/package.json"))), "dist");
const page = readFileSync(join(dist, "index.html"), "utf8");
const script = readdirSync(dist).find((name) => /^app-.*\\.js$/.test(name));
if (!script || !page.includes(script)) throw new Error("the page does not load its script");
if (existsSync(join(dist, "..", "node_modules", "preact"))) throw new Error("preact installed at run time");
console.log("pack smoke web ok");
`,
	);
	const web = run("node", ["main.mjs"], { cwd: webDir });
	if (!web.stdout.includes("pack smoke web ok")) throw new Error(`web smoke failed:\n${web.stdout}`);

	console.log(
		"pack smoke passed: tarball installs, runs, and typechecks for a bare consumer; codemode runs from packed tarballs; the TUI renders from an installed layout; host-node resizes images and runs background commands from its tarball; the web client's built files install and resolve",
	);
} finally {
	rmSync(workDir, { recursive: true, force: true });
}
