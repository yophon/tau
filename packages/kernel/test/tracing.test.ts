// P86: opt-in in-process tracing, driven through a real Agent with a fake transport.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createTracer,
	ExtensionRegistry,
	type InlineExtension,
	type TraceSink,
	type TraceSpan,
} from "../src/extensions.ts";
import {
	Agent,
	type AgentEvent,
	type AssistantMessage,
	createTracer as barrelCreateTracer,
	type ChatStreamEvent,
	type ChatTransport,
	emptyUsage,
	TauError,
	type ToolCall,
	type Tracer,
} from "../src/index.ts";
import { fakePlatform } from "./helpers.ts";

const SECRETS = ["SECRET_PROMPT", "SECRET_ARG", "SECRET_RESULT", "SECRET_ERROR", "SECRET_REASON", "SECRET_KEY"];

function reply(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	const usage = emptyUsage();
	return { role: "assistant", content, api: "x", provider: "x", model: "m", usage, stopReason, timestamp: 1 };
}
const text = (value: string) => reply([{ type: "text", text: value }], "stop");
const call = (id: string, name: string, args: ToolCall["arguments"]) =>
	reply([{ type: "toolCall", id, name, arguments: args }], "toolUse");

type Step = AssistantMessage | ((signal: unknown) => AsyncGenerator<ChatStreamEvent>);

/** Answers requests in order; the key lives in the closure, as with a real transport. */
function scripted(steps: Step[], log: string[] = []): ChatTransport {
	const apiKey = "SECRET_KEY";
	return async function* (request) {
		assert.ok(apiKey);
		const step = steps.shift();
		if (!step) throw new Error("no scripted reply");
		if (typeof step === "function") {
			yield* step(request.signal);
			return;
		}
		try {
			yield { type: "text_delta", delta: "…" };
			yield { type: "response_end", message: step };
		} finally {
			log.push("stream-finished");
		}
	};
}

const params = { type: "object", properties: { q: { type: "string" } } };

/** Tools `outer` (runs `inner` through ctx.executeTool) and `inner`, plus handlers on many events. */
const watcher: InlineExtension = {
	name: "watcher",
	factory: (api) => {
		api.registerTool({
			name: "inner",
			description: "inner",
			parameters: params,
			execute: async () => ({ content: [{ type: "text", text: "SECRET_RESULT" }] }),
		});
		api.registerTool({
			name: "outer",
			description: "outer",
			parameters: params,
			execute: async (_args, _signal, _update, ctx) => {
				const nested = await ctx?.executeTool?.("inner", { q: "SECRET_ARG" });
				return { content: [{ type: "text", text: `outer ${nested?.isError}` }] };
			},
		});
		api.on("tool_call", () => undefined);
		api.on("tool_result", async () => undefined);
		api.on("message_update", () => undefined);
		api.on("turn_end", async () => undefined);
		api.on("agent_start", () => undefined);
	},
};

async function fixture(steps: Step[], options: { extensions?: InlineExtension[]; sink?: TraceSink } = {}) {
	const spans: TraceSpan[] = [];
	const log: string[] = [];
	const registry = await ExtensionRegistry.load([watcher, ...(options.extensions ?? [])]);
	assert.deepEqual(registry.loadErrors, []);
	const tracer = createTracer({
		sink: (span) => {
			spans.push(span);
			log.push(`span:${span.kind}`);
			return options.sink?.(span);
		},
	});
	registry.setTracer(tracer);
	const agent = new Agent({
		model: { id: "m" },
		platform: fakePlatform([]),
		transport: scripted(steps, log),
		extensions: registry,
	});
	return { agent, registry, tracer, spans, log };
}

async function drain(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
	const seen: AgentEvent[] = [];
	for await (const event of events) seen.push(event);
	return seen;
}

const ofKind = (spans: TraceSpan[], kind: TraceSpan["kind"]) => spans.filter((span) => span.kind === kind);
const byId = (spans: TraceSpan[], id: string | undefined) => spans.find((span) => span.spanId === id);

/** Every span once, every parent emitted, one trace per prompt, nothing left open for close(), no raw content. */
function assertWellFormed(spans: TraceSpan[], close: () => void, prompts = 1): void {
	const count = spans.length;
	close();
	assert.equal(spans.length, count, "close() found spans still open");
	assert.equal(new Set(spans.map((span) => span.spanId)).size, spans.length);
	for (const span of spans) {
		if (span.parentSpanId !== undefined) assert.ok(byId(spans, span.parentSpanId), `orphan ${span.kind}`);
		assert.ok(span.durationMs >= 0 && span.endTime >= span.startTime);
	}
	const traces = new Set(spans.filter((span) => span.kind !== "extension").map((span) => span.traceId));
	assert.equal(traces.size, prompts);
	const json = JSON.stringify(spans);
	for (const secret of SECRETS) assert.ok(!json.includes(secret), `${secret} leaked into spans`);
}

test("P86: nothing is traced unless a tracer is attached", async () => {
	const spans: TraceSpan[] = [];
	createTracer({ sink: (span) => void spans.push(span) });
	const registry = await ExtensionRegistry.load([watcher]);
	const agent = new Agent({
		model: { id: "m" },
		platform: fakePlatform([]),
		transport: scripted([call("c1", "outer", {}), text("done")]),
		extensions: registry,
	});
	await drain(agent.prompt("SECRET_PROMPT"));
	assert.equal(spans.length, 0);
	assert.equal(agent.messages.at(-1)?.role, "assistant");
});

test("P86: a prompt with nested tool calls yields one causal tree", async () => {
	const f = await fixture([call("c1", "outer", { q: "SECRET_ARG" }), text("done")]);
	await drain(f.agent.prompt("SECRET_PROMPT"));
	const { spans } = f;
	assertWellFormed(spans, () => f.tracer.close());

	const [prompt] = ofKind(spans, "prompt");
	const [run] = ofKind(spans, "run");
	const turns = ofKind(spans, "turn");
	const requests = ofKind(spans, "model_request");
	assert.equal(prompt.parentSpanId, undefined);
	assert.equal(run.parentSpanId, prompt.spanId);
	assert.deepEqual(
		turns.map((turn) => [turn.parentSpanId, turn.attributes.turnIndex]),
		[
			[run.spanId, 0],
			[run.spanId, 1],
		],
	);
	assert.deepEqual(
		requests.map((request) => request.parentSpanId),
		turns.map((turn) => turn.spanId),
	);
	assert.equal(requests[0].attributes.model, "m");
	assert.equal(requests[0].attributes.events, 2);
	assert.equal(requests[0].attributes.stopReason, "toolUse");

	const outer = ofKind(spans, "tool").find((span) => span.attributes.toolName === "outer");
	const inner = ofKind(spans, "tool").find((span) => span.attributes.toolName === "inner");
	assert.ok(outer && inner);
	assert.equal(outer.parentSpanId, turns[0].spanId);
	assert.equal(inner.parentSpanId, outer.spanId);
	assert.equal(inner.attributes.nested, true);
	assert.equal(inner.attributes.parentToolCallId, "c1");
	assert.equal(typeof outer.attributes.executeMs, "number");

	// Each handler invocation is its own span, under what it observed.
	const handlers = ofKind(spans, "extension");
	const toolCalls = handlers.filter((span) => span.attributes.event === "tool_call");
	assert.deepEqual(toolCalls.map((span) => span.parentSpanId).sort(), [outer.spanId, inner.spanId].sort());
	assert.ok(handlers.every((span) => span.attributes.extension === "watcher"));
	const update = handlers.find((span) => span.attributes.event === "message_update");
	assert.ok(requests.some((request) => request.spanId === update?.parentSpanId));
	assert.equal(handlers.find((span) => span.attributes.event === "agent_start")?.parentSpanId, run.spanId);

	assert.ok(spans.every((span) => span.outcome === "ok"));
	assert.equal(spans.at(-1)?.kind, "prompt");
});

test("P86: a model request span ends when its stream was consumed", async () => {
	const f = await fixture([text("done")]);
	await drain(f.agent.prompt("hi"));
	assert.ok(f.log.indexOf("stream-finished") < f.log.indexOf("span:model_request"));
	assertWellFormed(f.spans, () => f.tracer.close());
});

test("P86: continuation runs share the prompt span", async () => {
	let asked = false;
	const settle: InlineExtension = {
		name: "settle",
		factory: (api) => {
			api.on("agent_before_settle", () => {
				if (asked) return undefined;
				asked = true;
				return { entries: [{ type: "custom_message", customType: "nudge", content: "go on" }], continue: true };
			});
		},
	};
	const f = await fixture([text("one"), text("two")], { extensions: [settle] });
	await drain(f.agent.prompt("hi"));
	assertWellFormed(f.spans, () => f.tracer.close());
	const [prompt] = ofKind(f.spans, "prompt");
	const runs = ofKind(f.spans, "run");
	assert.deepEqual(
		runs.map((run) => [run.parentSpanId, run.attributes.index, run.attributes.continuation]),
		[
			[prompt.spanId, 0, false],
			[prompt.spanId, 1, true],
		],
	);
	const settleSpan = ofKind(f.spans, "extension").find((span) => span.attributes.event === "agent_before_settle");
	assert.equal(settleSpan?.parentSpanId, prompt.spanId);
});

test("P86: the kernel barrel re-exports the tracing API", () => {
	const tracer: Tracer = barrelCreateTracer({ sink: () => {} });
	assert.equal(barrelCreateTracer, createTracer);
	assert.equal(typeof tracer.close, "function");
});

test("P86: transport failures and failing handlers keep codes, never messages", async () => {
	const failing: InlineExtension = {
		name: "failing",
		factory: (api) => {
			api.on("turn_start", async () => {
				throw new TypeError("SECRET_ERROR");
			});
		},
	};
	const broken = async function* (): AsyncGenerator<ChatStreamEvent> {
		yield { type: "text_delta", delta: "partial" };
		throw new TauError("network_error", "SECRET_ERROR at SECRET_KEY");
	};
	const f = await fixture([broken], { extensions: [failing] });
	f.registry.setErrorSink(() => {});
	await drain(f.agent.prompt("hi"));
	assertWellFormed(f.spans, () => f.tracer.close());

	const [request] = ofKind(f.spans, "model_request");
	assert.deepEqual([request.outcome, request.errorCode, request.attributes.events], ["error", "network_error", 1]);
	const [turn] = ofKind(f.spans, "turn");
	assert.deepEqual([turn.outcome, turn.errorCode], ["error", "network_error"]);
	assert.equal(ofKind(f.spans, "prompt")[0].outcome, "error");
	const hook = ofKind(f.spans, "extension").find((span) => span.attributes.extension === "failing");
	assert.deepEqual([hook?.outcome, hook?.errorCode, hook?.parentSpanId], ["error", "TypeError", turn.spanId]);
});

test("P86: unrecognized error codes and names are reported as unknown", async () => {
	class HookFailure extends Error {
		override name = "SECRET_NAME /home/user/.ssh/id_rsa";
	}
	const failing: InlineExtension = {
		name: "failing",
		factory: (api) => {
			api.on("turn_start", async () => {
				throw new HookFailure("SECRET_ERROR");
			});
		},
	};
	const broken = async function* (): AsyncGenerator<ChatStreamEvent> {
		yield { type: "text_delta", delta: "partial" };
		throw Object.assign(new Error("SECRET_ERROR"), { code: "SECRET_CODE sk-SECRET_KEY" });
	};
	const forged = async function* (): AsyncGenerator<ChatStreamEvent> {
		// A TauError whose code was forged past the types still yields nothing raw.
		yield { type: "text_delta", delta: "partial" };
		throw new TauError("SECRET_CODE" as string as "network_error", "SECRET_ERROR");
	};
	const f = await fixture([broken, forged], { extensions: [failing] });
	f.registry.setErrorSink(() => {});
	await drain(f.agent.prompt("hi"));
	await drain(f.agent.prompt("again"));
	assertWellFormed(f.spans, () => f.tracer.close(), 2);
	const json = JSON.stringify(f.spans);
	for (const raw of ["SECRET_NAME", "id_rsa", "SECRET_CODE", "sk-"]) assert.ok(!json.includes(raw), `${raw} leaked`);

	const requests = ofKind(f.spans, "model_request");
	// The name is Error (recognized) though the code is not; the forged TauError keeps its class name.
	assert.deepEqual(
		requests.map((span) => [span.outcome, span.errorCode, span.attributes.events]),
		[
			["error", "Error", 1],
			["error", "TauError", 1],
		],
	);
	const hooks = ofKind(f.spans, "extension").filter((span) => span.attributes.extension === "failing");
	assert.equal(hooks.length, 2);
	assert.ok(hooks.every((span) => span.outcome === "error" && span.errorCode === "unknown"));
});

test("P86: a run aborted before its first turn is cancelled, not the previous outcome", async () => {
	let abortOnStart = false;
	const stopper: InlineExtension = {
		name: "stopper",
		factory: (api) => {
			api.on("agent_start", (_event, ctx) => {
				if (abortOnStart) ctx.abort?.();
			});
		},
	};
	const f = await fixture([text("first")], { extensions: [stopper] });
	await drain(f.agent.prompt("one"));
	assert.deepEqual(
		ofKind(f.spans, "run").map((span) => span.outcome),
		["ok"],
	);
	const before = f.spans.length;

	abortOnStart = true;
	const events = await drain(f.agent.prompt("two"));
	assert.equal(events.filter((event) => event.type === "agent_end").length, 1);
	assert.equal(f.agent.isIdle, true);
	assertWellFormed(f.spans, () => f.tracer.close(), 2);

	const second = f.spans.slice(before);
	assert.deepEqual(
		second.filter((span) => span.kind !== "extension").map((span) => [span.kind, span.outcome]),
		[
			["run", "cancelled"],
			["prompt", "cancelled"],
		],
	);
	// Ended exactly once: the second prompt has one run and one prompt span, and no turn ever started.
	assert.equal(ofKind(f.spans, "run").length, 2);
	assert.equal(ofKind(f.spans, "prompt").length, 2);
	assert.equal(ofKind(f.spans, "turn").length, 1);
	const [, run] = ofKind(f.spans, "run");
	const [, prompt] = ofKind(f.spans, "prompt");
	assert.equal(run.parentSpanId, prompt.spanId);
	assert.notEqual(run.traceId, ofKind(f.spans, "run")[0].traceId);
});

test("P86: a blocked tool call ends its span as a blocked error", async () => {
	const guard: InlineExtension = {
		name: "guard",
		factory: (api) => {
			api.on("tool_call", () => ({ block: true, reason: "SECRET_REASON" }));
		},
	};
	const f = await fixture([call("c1", "outer", { q: "SECRET_ARG" }), call("c2", "missing", {}), text("done")], {
		extensions: [guard],
	});
	await drain(f.agent.prompt("hi"));
	assertWellFormed(f.spans, () => f.tracer.close());
	const tools = ofKind(f.spans, "tool");
	const blocked = tools.find((span) => span.attributes.toolCallId === "c1");
	assert.deepEqual([blocked?.outcome, blocked?.attributes.blocked], ["error", true]);
	// An unknown tool never reaches an extension point; turn_end still accounts for it.
	const unknown = tools.find((span) => span.attributes.toolCallId === "c2");
	assert.equal(unknown?.outcome, "error");
	// It starts and ends in one step, so 0 — or 1 when the millisecond clock ticks in between (seen under a loaded full run).
	const duration = unknown?.durationMs;
	assert.ok(duration === 0 || duration === 1, `durationMs ${duration}`);
	assert.equal(ofKind(f.spans, "prompt")[0].outcome, "ok");
});

test("P86: an abort mid-stream ends the request and the prompt as cancelled", async () => {
	let agent: Agent | undefined;
	const aborting = async function* (): AsyncGenerator<ChatStreamEvent> {
		yield { type: "text_delta", delta: "partial" };
		agent?.abort();
		throw new TauError("aborted", "Aborted");
	};
	const f = await fixture([aborting]);
	agent = f.agent;
	await drain(f.agent.prompt("hi"));
	assertWellFormed(f.spans, () => f.tracer.close());
	assert.equal(ofKind(f.spans, "model_request")[0].outcome, "cancelled");
	assert.equal(ofKind(f.spans, "turn")[0].outcome, "cancelled");
	assert.equal(ofKind(f.spans, "prompt")[0].outcome, "cancelled");
});

test("P86: a consumer that stops early leaves no span open", async () => {
	const f = await fixture([call("c1", "outer", { q: "x" }), text("unused")]);
	for await (const event of f.agent.prompt("hi")) {
		if (event.type === "assistant_message") break;
	}
	assert.equal(f.agent.isIdle, true);
	assertWellFormed(f.spans, () => f.tracer.close());
	for (const kind of ["prompt", "run", "turn", "model_request"] as const) {
		assert.equal(ofKind(f.spans, kind).length, 1, kind);
	}
	assert.notEqual(ofKind(f.spans, "prompt")[0].outcome, "ok");
});

test("P86: a throwing or rejecting sink does not change the run", async () => {
	const steps = () => [call("c1", "outer", { q: "x" }), text("done")];
	const plain = await fixture(steps());
	plain.registry.setTracer(undefined);
	await drain(plain.agent.prompt("hi"));
	const roles = plain.agent.messages.map((message) => message.role);

	const throwing = await fixture(steps(), {
		sink: () => {
			throw new Error("sink broke");
		},
	});
	await drain(throwing.agent.prompt("hi"));
	assert.deepEqual(
		throwing.agent.messages.map((message) => message.role),
		roles,
	);

	const rejecting = await fixture(steps(), { sink: () => Promise.reject(new Error("sink broke")) });
	await drain(rejecting.agent.prompt("hi"));
	assert.deepEqual(
		rejecting.agent.messages.map((message) => message.role),
		roles,
	);
	assert.ok(rejecting.spans.length > 0);
});
