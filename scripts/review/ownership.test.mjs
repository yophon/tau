// P102–P105 review experiment C (state ownership, multi-agent). Real public kernel API at ffa8562;
// no production entry imports this. Run: node --test scripts/review/ownership.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, ExtensionRegistry, emptyUsage, TauError, textResult } from "@yophon/tau-kernel";

// Scripted transport; `gate` (optional) holds each reply so two runs can interleave.
function scripted(replies, gate) {
	const transport = async function* (request) {
		if (gate) await gate();
		if (request.signal?.aborted) throw new TauError("aborted", "aborted");
		const reply = replies.shift() ?? { text: "done" };
		yield { type: "text_delta", delta: reply.text };
		for (const call of reply.toolCalls ?? []) yield { type: "tool_call", toolCall: call };
		const message = {
			role: "assistant",
			content: [{ type: "text", text: reply.text }, ...(reply.toolCalls ?? [])],
			api: "s",
			provider: "s",
			model: request.model ?? "m",
			usage: emptyUsage(),
			stopReason: reply.toolCalls?.length ? "toolUse" : "stop",
			timestamp: Date.now(),
		};
		yield { type: "response_end", message };
	};
	transport.provider = "s";
	transport.api = "s";
	return transport;
}
const drain = async (run) => {
	const out = [];
	try {
		for await (const e of run) out.push(e);
	} catch (error) {
		out.push({ type: "thrown", error });
	}
	return out;
};
const notes = (agent) => agent.messages.filter((m) => m.role === "custom").map((m) => m.content);
const call = (id) => ({ type: "toolCall", id, name: "tick", arguments: {} });

// One shared definition. `perInstance` lives in the factory (owned by a registry); `moduleWide` is
// definition-level state, which no registry boundary can isolate.
let moduleWide = 0;
const definition = (label) => ({
	name: "owner-probe",
	factory(pi) {
		let perInstance = 0;
		pi.registerTool({
			name: "tick",
			description: "count",
			parameters: { type: "object", properties: {} },
			execute: async () => textResult(`per=${++perInstance} module=${++moduleWide}`),
		});
		// pi style: a handler answers through the api it captured at setup, not through ctx.
		pi.on("turn_end", (_event, ctx) => {
			pi.sendMessage(
				{ customType: "probe", content: `${label}:${ctx.sessionManager.getSessionId?.() ?? "?"}` },
				{ triggerTurn: false },
			);
		});
	},
});

test("C1 shared registry: A's turn_end answers through the api and lands in B's log, silently", async () => {
	const registry = await ExtensionRegistry.load([definition("shared")]);
	const errors = [];
	registry.setErrorSink(({ event, error }) => errors.push(`${event}:${error.message}`));
	const a = new Agent({ model: { id: "m" }, transport: scripted([{ text: "a" }]), extensions: registry });
	const b = new Agent({ model: { id: "m" }, transport: scripted([]), extensions: registry });
	await drain(a.prompt("hi from A"));
	await a.flush();
	await b.flush();
	assert.equal(notes(a).length, 0, "A's own handler output never reaches A");
	assert.equal(notes(b).length, 1, "it lands in B, which never ran");
	assert.deepEqual(errors, [], "no stale_extension error, no report: the misdelivery is silent");
	// Contrast: the same old agent's ctx refuses the host action (P97 binding), the api does not.
	assert.throws(
		() => a.extensionContext().shutdown?.(),
		(e) => e.code === "stale_extension",
	);
});

test("C2 shared registry: one tool closure counts both agents' calls", async () => {
	moduleWide = 0;
	const registry = await ExtensionRegistry.load([definition("shared")]);
	const a = new Agent({
		model: { id: "m" },
		transport: scripted([{ text: "", toolCalls: [call("a1")] }, { text: "a" }]),
		extensions: registry,
	});
	const b = new Agent({
		model: { id: "m" },
		transport: scripted([{ text: "", toolCalls: [call("b1")] }, { text: "b" }]),
		extensions: registry,
	});
	await drain(a.prompt("A"));
	await drain(b.prompt("B"));
	const results = (agent) => agent.messages.filter((m) => m.role === "toolResult").map((m) => m.content[0].text);
	assert.deepEqual(results(a), ["per=1 module=1"]);
	assert.deepEqual(results(b), ["per=2 module=2"], "B sees A's count: state owned by the registry, not the agent");
});

test("C3 shared definition, independent registries: interleaved tenants keep their own state and logs", async () => {
	moduleWide = 0;
	const [ra, rb] = await Promise.all([
		ExtensionRegistry.load([definition("A")]),
		ExtensionRegistry.load([definition("B")]),
	]);
	const order = [];
	const turnOf = (tag) => async () => {
		order.push(tag);
		await new Promise((r) => setTimeout(r, 1));
	};
	const a = new Agent({
		model: { id: "m" },
		transport: scripted([{ text: "", toolCalls: [call("a1")] }, { text: "a" }], turnOf("A")),
		extensions: ra,
	});
	const b = new Agent({
		model: { id: "m" },
		transport: scripted([{ text: "", toolCalls: [call("b1")] }, { text: "b" }], turnOf("B")),
		extensions: rb,
	});
	await Promise.all([drain(a.prompt("A")), drain(b.prompt("B"))]);
	await Promise.all([a.flush(), b.flush()]);
	assert.deepEqual(order, ["A", "B", "A", "B"], "the runs really interleave");
	assert.ok(notes(a).every((n) => n.startsWith("A:")) && notes(a).length === 2);
	assert.ok(notes(b).every((n) => n.startsWith("B:")) && notes(b).length === 2);
	const results = (agent) => agent.messages.filter((m) => m.role === "toolResult").map((m) => m.content[0].text);
	assert.equal(results(a)[0].split(" ")[0], "per=1");
	assert.equal(results(b)[0].split(" ")[0], "per=1", "per-instance state is isolated");
	assert.deepEqual(
		[results(a)[0], results(b)[0]].map((t) => t.split(" ")[1]).sort(),
		["module=1", "module=2"],
		"module-level state still leaks",
	);
});

test("C4 late callbacks: a timer fired after rebinding writes into the new agent; after dispose it throws", async () => {
	let late;
	const registry = await ExtensionRegistry.load([
		{
			name: "late",
			factory: (pi) => (late = (text) => pi.sendMessage({ customType: "late", content: text }, { triggerTurn: false })),
		},
	]);
	const a = new Agent({ model: { id: "m" }, transport: scripted([]), extensions: registry });
	late("for A");
	await a.flush();
	assert.deepEqual(notes(a), ["for A"]);
	const b = new Agent({ model: { id: "m" }, transport: scripted([]), extensions: registry }); // resume/fork/new session
	late("A's timer, fired late");
	await b.flush();
	assert.deepEqual(notes(b), ["A's timer, fired late"], "the stale callback is re-targeted, not refused");
	await registry.dispose();
	assert.throws(
		() => late("after dispose"),
		(e) => e instanceof TauError,
	);
});

test("C5 cancellation: aborting tenant A leaves tenant B's run and state untouched", async () => {
	moduleWide = 0;
	const [ra, rb] = await Promise.all([
		ExtensionRegistry.load([definition("A")]),
		ExtensionRegistry.load([definition("B")]),
	]);
	let release;
	const held = new Promise((r) => (release = r));
	const a = new Agent({ model: { id: "m" }, transport: scripted([{ text: "a" }], () => held), extensions: ra });
	const b = new Agent({
		model: { id: "m" },
		transport: scripted([{ text: "", toolCalls: [call("b1")] }, { text: "b" }]),
		extensions: rb,
	});
	const runA = drain(a.prompt("A"));
	const runB = drain(b.prompt("B"));
	a.abort("tenant A cancelled");
	release();
	const [eventsA, eventsB] = await Promise.all([runA, runB]);
	await Promise.all([a.flush(), b.flush()]);
	assert.ok(!eventsB.some((e) => e.type === "thrown"));
	// turn_end notes with triggerTurn:false land after the turn, so B's log ends with B's own note.
	assert.ok(b.messages.some((m) => m.role === "assistant" && m.content[0]?.text === "b"));
	assert.ok(!a.messages.some((m) => m.role === "assistant" && m.content[0]?.text === "a"), "A never got its reply");
	assert.ok(notes(b).every((n) => n.startsWith("B:")));
	assert.ok(
		notes(a).every((n) => n.startsWith("A:")),
		"nothing of B reaches A",
	);
	assert.ok(eventsA.length > 0);
});
