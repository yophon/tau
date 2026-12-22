// P104 reviewer A (baseline ffa8562): composition freedom through the public entries only.
// Run: node --test scripts/review/compose.test.mjs. Not in `npm test`; complements p100-kernel-surface:
// no-tool turn, persisted multi-turn, two-pass driver + third-party plugin, the hook port at runtime.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	defaultPlatform,
	ExtensionRegistry,
	emptyUsage,
	InMemorySessionStore,
	SessionRecorder,
	textResult,
} from "@yophon/tau-kernel";
import { AgentCore, createSessionLog, noToolExecution, pullResponse } from "@yophon/tau-kernel/compose";
import { createTurnLoop } from "@yophon/tau-kernel/standard";

function scripted(...replies) {
	const transport = async function* (request) {
		transport.requests.push(request);
		const text = replies.shift() ?? "done";
		yield { type: "text_delta", delta: text };
		const message = { role: "assistant", content: [{ type: "text", text }], api: "s", provider: "s" };
		yield {
			type: "response_end",
			message: { ...message, model: request.model, usage: emptyUsage(), stopReason: "stop", timestamp: Date.now() },
		};
	};
	return Object.assign(transport, { provider: "s", api: "s", requests: [] });
}
const drain = async (run) => {
	const types = [];
	for await (const event of run) types.push(event.type);
	return types;
};
const turns = (request) => request.messages.filter((m) => m.role !== "system").length;
const echo = { name: "echo", description: "echo", parameters: { type: "object", properties: {} } };
const plugin = (log) => (api) => {
	api.registerTool({ ...echo, name: "plug", execute: async () => textResult("side") });
	for (const name of ["input", "turn_start", "tool_call", "agent_settled"]) api.on(name, () => void log.push(name));
};

test("single turn without tools: conflicting options are refused", async () => {
	const transport = scripted("hello");
	const tools = [{ ...echo, execute: async () => textResult("ran") }];
	const parts = { loop: createTurnLoop, session: createSessionLog, tools: noToolExecution };
	assert.throws(() => new AgentCore({ model: { id: "m" }, transport, tools }, parts), { code: "unsupported" });
	const agent = new AgentCore(
		{ model: { id: "m" }, transport },
		{ loop: createTurnLoop, session: createSessionLog, tools: noToolExecution },
	);
	assert.equal((await drain(agent.prompt("hi"))).at(-1), "agent_settled");
	assert.equal(transport.requests.length, 1);
	assert.deepEqual(agent.getAllTools(), []);
	assert.deepEqual(agent.getDeclaredTools(), []);
	assert.equal(agent.messages.length, 2);
});

test("multi-turn: one agent keeps the log across prompts, a new agent on the same store continues it", async () => {
	const meta = { id: "s1", cwd: "", timestamp: new Date().toISOString() };
	const store = new InMemorySessionStore(meta, defaultPlatform().randomBytes);
	const first = scripted("a1", "a2");
	const a = new Agent({ model: { id: "m" }, transport: first, session: await SessionRecorder.open(store) });
	await drain(a.prompt("q1"));
	await drain(a.prompt("q2"));
	assert.deepEqual(first.requests.map(turns), [1, 3]);
	const second = scripted("a3");
	const b = new Agent({ model: { id: "m" }, transport: second, session: await SessionRecorder.open(store) });
	await drain(b.prompt("q3"));
	assert.equal(turns(second.requests[0]), 5);
});

/** Two model passes per prompt (draft, refine), written against the compose ports only. */
const twoPass = (ports) => {
	const reply = async function* (signal) {
		const ctx = ports.hooks.context();
		ports.run.enterLoop();
		try {
			for (let pass = 0; pass < 2; pass++) {
				await ports.session.flushWrites();
				const { api, provider } = ports.model.labels();
				const partial = { role: "assistant", content: [], api, provider, model: ports.model.model };
				Object.assign(partial, { usage: emptyUsage(), stopReason: "pending", timestamp: Date.now() });
				const stream = ports.model.transport({ messages: [...ports.session.messages], signal, model: "m" });
				const streamed = yield* pullResponse(ports.hooks, stream, partial, ctx, partial.timestamp, signal);
				const { message } = await ports.commit.commitReply(streamed.message ?? partial, ctx);
				yield { type: "assistant_message", message };
			}
			return "completed";
		} finally {
			ports.run.exitLoop();
		}
	};
	return {
		async *prompt(input, signal) {
			await ports.commit.commitMessage({ role: "user", content: input, timestamp: Date.now() }, ports.hooks.context());
			return yield* reply(signal);
		},
		resume: (signal) => reply(signal),
	};
};

test("custom loop + third-party plugin: plugin hooks fire only where the driver calls them", async () => {
	const standardLog = [];
	const std = await ExtensionRegistry.load([plugin(standardLog)]);
	await drain(new Agent({ model: { id: "m" }, transport: scripted("x"), extensions: std }).prompt("hi"));
	assert.deepEqual(standardLog, ["input", "turn_start", "agent_settled"]);

	const log = [];
	const extensions = await ExtensionRegistry.load([plugin(log)]);
	const transport = scripted("draft", "refined");
	const agent = new AgentCore(
		{ model: { id: "m" }, transport, extensions },
		{ loop: twoPass, session: createSessionLog, tools: noToolExecution },
	);
	assert.equal((await drain(agent.prompt("hi"))).at(-1), "agent_settled");
	assert.deepEqual(transport.requests.map(turns), [1, 2]);
	assert.deepEqual(log, ["agent_settled"]); // no input, no turn_start: the kernel does not enforce them

	const lazy = () => ({ prompt: async function* () {}, resume: async function* () {} });
	const quiet = [];
	const reg = await ExtensionRegistry.load([plugin(quiet)]);
	const idle = new AgentCore(
		{ model: { id: "m" }, transport, extensions: reg },
		{ loop: lazy, session: createSessionLog, tools: noToolExecution },
	);
	// Never entered the loop: settled all the same (P122).
	assert.deepEqual(await drain(idle.prompt("hi")), ["agent_settled"]);
	assert.deepEqual(quiet, ["agent_settled"]);
});

test("hook port identity and a host adapter exposing only the loop methods", async () => {
	const log = [];
	const extensions = await ExtensionRegistry.load([plugin(log)]);
	const narrow = (ports, ...options) => {
		const source = ports.hooks.extensions;
		assert.notEqual(source, extensions);
		assert.ok(Object.isFrozen(source));
		assert.equal("tools" in source, false);
		const methods = [
			"runInput",
			"runBeforeAgentStart",
			"notifyAgentStart",
			"notifyTurnStart",
			"runContext",
			"runPrepareRequest",
			"notifyMessageStart",
			"notifyMessageUpdate",
			"runTurnEnd",
			"runBeforeSettle",
			"notifyAgentEnd",
			"reportError",
		];
		const view = Object.freeze(Object.fromEntries(methods.map((name) => [name, source[name].bind(source)])));
		assert.equal("tools" in view, false);
		return createTurnLoop({ ...ports, hooks: { ...ports.hooks, extensions: view } }, ...options);
	};
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted("ok"), extensions },
		{ loop: narrow, session: createSessionLog, tools: noToolExecution },
	);
	assert.equal((await drain(agent.prompt("hi"))).at(-1), "agent_settled");
	assert.deepEqual(log, ["input", "turn_start", "agent_settled"]);
	await extensions.dispose();
});

test("nextRequest: nested values are immutable or isolated", async () => {
	for (const extensions of [undefined, new ExtensionRegistry()]) {
		const agent = new Agent({ model: { id: "m" }, transport: scripted(), extensions });
		await agent.appendMessage({ role: "user", content: [{ type: "text", text: "original" }], timestamp: 1 });
		const { request } = await agent.nextRequest();
		assert.notEqual(request.messages, agent.messages);
		const part = request.messages[0].content[0];
		if (!Object.isFrozen(part)) part.text = "copy";
		assert.equal(agent.messages[0].content[0].text, "original");
		await extensions?.dispose();
	}
});

test("driver exception after enterLoop without exitLoop still releases the agent", async () => {
	const loop = (ports) => {
		async function* fail() {
			ports.run.enterLoop();
			yield { type: "text_delta", delta: "x" };
			throw new Error("driver failed");
		}
		return { prompt: fail, resume: fail };
	};
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted() },
		{ loop, session: createSessionLog, tools: noToolExecution },
	);
	await assert.rejects(drain(agent.prompt("hi")), /driver failed/);
	await agent.appendMessage({ role: "user", content: "again", timestamp: 1 });
});
