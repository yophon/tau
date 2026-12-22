// P84：工具调度。宿主可限制单批顶层工具并发（maxConcurrency）、按资源键互斥（resourceKey，
// 拿预检后的参数）、设协作超时（timeoutMs，经 Platform.sleep 与每个调用自己的取消信号），
// 并限制积压的进度通知（maxPendingUpdates，丢最旧的，最终结果无损）。
// 直接驱动 ToolBatchRunner；Agent 侧的接线（AgentOptions.toolScheduling）不在这里测。
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentEvent } from "../src/agent.ts";
import { TauError } from "../src/errors.ts";
import {
	type Extension,
	type ExtensionContext,
	ExtensionRegistry,
	type ExtensionToolContext,
} from "../src/extensions.ts";
import type { ToolCall } from "../src/messages.ts";
import type { Platform, TauAbortSignal } from "../src/platform.ts";
import { PreflightLock, type ToolBatch, ToolBatchRunner, type ToolScheduling } from "../src/tool-batch.ts";
import type { Tool, ToolResult } from "../src/tools.ts";
import { fakePlatform } from "./helpers.ts";

// ---------- test doubles ----------

interface Deferred<T = void> {
	promise: Promise<T>;
	resolve(value: T): void;
}

function deferred<T = void>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/** Let pending promise chains run (microtask hops only; serial preflights take many). */
async function settle(rounds = 200): Promise<void> {
	for (let i = 0; i < rounds; i++) await Promise.resolve();
}

/** Abort controller whose listener count is observable, to prove listeners are released. */
class CountingAbortController {
	readonly listeners = new Set<() => void>();
	private aborted = false;
	private reason: unknown;
	readonly signal: TauAbortSignal;

	constructor() {
		const self = this;
		this.signal = {
			get aborted() {
				return self.aborted;
			},
			get reason() {
				return self.reason;
			},
			addEventListener: (_type, listener) => {
				if (self.aborted) listener();
				else self.listeners.add(listener);
			},
			removeEventListener: (_type, listener) => {
				self.listeners.delete(listener);
			},
		};
	}

	abort(reason: unknown = new Error("aborted")): void {
		if (this.aborted) return;
		this.aborted = true;
		this.reason = reason;
		for (const listener of [...this.listeners]) listener();
		this.listeners.clear();
	}
}

/** Manually driven Platform.sleep: timers fire only when the test says so. */
class FakeClock {
	readonly timers = new Set<{ ms: number; fire(): void }>();
	readonly started: number[] = [];

	readonly sleep = (ms: number, signal?: TauAbortSignal): Promise<void> =>
		new Promise<void>((resolve, reject) => {
			this.started.push(ms);
			const timer = {
				ms,
				fire: () => {
					this.timers.delete(timer);
					signal?.removeEventListener("abort", onAbort);
					resolve();
				},
			};
			const onAbort = (): void => {
				this.timers.delete(timer);
				reject(new TauError("aborted", "Sleep aborted"));
			};
			if (signal?.aborted) {
				reject(new TauError("aborted", "Sleep aborted"));
				return;
			}
			this.timers.add(timer);
			signal?.addEventListener("abort", onAbort, { once: true });
		});

	fireAll(): void {
		for (const timer of [...this.timers]) timer.fire();
	}

	get pending(): number {
		return this.timers.size;
	}
}

function platformWith(clock?: FakeClock): Platform {
	const base = fakePlatform([]);
	return clock ? { ...base, sleep: clock.sleep } : base;
}

const ctx = {} as ExtensionContext;

function call(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
	return { type: "toolCall", id, name, arguments: args as ToolCall["arguments"] };
}

function textOf(result: ToolResult): string {
	return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function tool(name: string, execute: Tool["execute"], extra: Partial<Tool> = {}): Tool {
	return {
		name,
		description: name,
		parameters: { type: "object", properties: {}, additionalProperties: true },
		execute,
		...extra,
	};
}

function toolMap(...tools: Tool[]): Map<string, Tool> {
	return new Map(tools.map((t) => [t.name, t]));
}

interface Harness {
	runner: ToolBatchRunner;
	tools: Map<string, Tool>;
}

function harness(
	tools: Tool[],
	options: {
		scheduling?: ToolScheduling;
		platform?: Platform;
		extensions?: ExtensionRegistry;
	} = {},
): Harness {
	const map = toolMap(...tools);
	const holder: { runner?: ToolBatchRunner } = {};
	const runner = new ToolBatchRunner({
		extensions: options.extensions,
		preflightLock: new PreflightLock(),
		platform: options.platform ?? platformWith(),
		...(options.scheduling !== undefined ? { scheduling: options.scheduling } : {}),
		toolContext: (toolCtx, toolCallId, signal) => {
			let nextId = 1;
			return {
				...toolCtx,
				signal,
				executeTool: async (name: string, args: Record<string, unknown>) => {
					const result = await (holder.runner as ToolBatchRunner).runNested(
						call(`${toolCallId}/${nextId++}`, name, args),
						map,
						toolCtx,
						toolCallId,
						signal,
						undefined,
					);
					return { result, isError: result.isError === true };
				},
			} as unknown as ExtensionToolContext;
		},
		commit: async (toolCall, outcome, _ctx, batch) => {
			batch.terminate.push(outcome.terminate === true);
			return { type: "tool_result", toolCall, result: { ...outcome, isError: outcome.isError === true } };
		},
	});
	holder.runner = runner;
	return { runner, tools: map };
}

function newBatch(): ToolBatch {
	return { messages: [], entryIds: [], terminate: [] };
}

async function collect(stream: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

function results(events: AgentEvent[]): { id: string; text: string; isError: boolean }[] {
	return events
		.filter((event): event is Extract<AgentEvent, { type: "tool_result" }> => event.type === "tool_result")
		.map((event) => ({ id: event.toolCall.id, text: textOf(event.result), isError: event.result.isError === true }));
}

function updates(events: AgentEvent[]): string[] {
	return events
		.filter((event): event is Extract<AgentEvent, { type: "tool_update" }> => event.type === "tool_update")
		.map((event) => `${event.toolCall.id}:${event.partialOutput}`);
}

/** A tool whose calls block until the test releases them by id; tracks concurrency. */
function gatedTool(name = "gate") {
	const gates = new Map<string, Deferred>();
	const running = new Set<string>();
	const started: string[] = [];
	let peak = 0;
	const gate = (id: string): Deferred => {
		let entry = gates.get(id);
		if (!entry) {
			entry = deferred();
			gates.set(id, entry);
		}
		return entry;
	};
	const instance = tool(name, async (args) => {
		const id = String(args.id);
		started.push(id);
		running.add(id);
		peak = Math.max(peak, running.size);
		await gate(id).promise;
		running.delete(id);
		return { content: [{ type: "text", text: `done ${id}` }] };
	});
	return {
		tool: instance,
		started,
		running,
		release: (id: string) => gate(id).resolve(),
		get peak() {
			return peak;
		},
	};
}

// ---------- validation ----------

test("P84: the runner rejects malformed scheduling options with invalid_options", () => {
	const clock = new FakeClock();
	const bad: unknown[] = [
		{ maxConcurrency: 0 },
		{ maxConcurrency: -1 },
		{ maxConcurrency: 1.5 },
		{ maxConcurrency: Number.NaN },
		{ maxConcurrency: "2" },
		{ resourceKey: "path" },
		{ timeoutMs: 0 },
		{ timeoutMs: -5 },
		{ timeoutMs: Number.POSITIVE_INFINITY },
		{ timeoutMs: Number.NaN },
		{ maxPendingUpdates: 0 },
		{ maxPendingUpdates: 2.5 },
		{ maxPendingUpdates: -1 },
		null,
		"fast",
	];
	for (const scheduling of bad) {
		assert.throws(
			() => harness([], { scheduling: scheduling as ToolScheduling, platform: platformWith(clock) }),
			(error: unknown) => error instanceof TauError && error.code === "invalid_options",
			`expected ${JSON.stringify(scheduling)} to be rejected`,
		);
	}
});

test("P84: timeoutMs needs Platform.sleep", () => {
	assert.throws(
		() => harness([], { scheduling: { timeoutMs: 100 }, platform: platformWith() }),
		(error: unknown) => error instanceof TauError && error.code === "invalid_options" && /sleep/.test(error.message),
	);
});

test("P84: valid and absent scheduling options are accepted", () => {
	const clock = new FakeClock();
	harness([]);
	harness([], { scheduling: {} });
	harness([], {
		scheduling: { maxConcurrency: 1, resourceKey: () => undefined, timeoutMs: 1, maxPendingUpdates: 1 },
		platform: platformWith(clock),
	});
	harness([], { scheduling: { maxConcurrency: 64, maxPendingUpdates: 1000 } });
});

// ---------- concurrency ----------

test("P84: maxConcurrency caps a parallel batch and results still commit in source order", async () => {
	const gate = gatedTool();
	const { runner, tools } = harness([gate.tool], { scheduling: { maxConcurrency: 2 } });
	const calls = ["a", "b", "c", "d", "e"].map((id) => call(id, "gate", { id }));
	const done = collect(runner.runParallel(calls, tools, ctx, undefined, newBatch()));

	await settle();
	assert.deepEqual(gate.started, ["a", "b"], "only two calls start");
	// Finish out of order: b first frees a slot for c (the earliest waiter).
	gate.release("b");
	await settle();
	assert.deepEqual(gate.started, ["a", "b", "c"]);
	gate.release("c");
	await settle();
	assert.deepEqual(gate.started, ["a", "b", "c", "d"]);
	gate.release("a");
	await settle();
	assert.deepEqual(gate.started, ["a", "b", "c", "d", "e"]);
	gate.release("e");
	gate.release("d");

	const events = await done;
	assert.equal(gate.peak, 2);
	assert.deepEqual(
		results(events).map((r) => r.id),
		["a", "b", "c", "d", "e"],
		"results commit in assistant source order",
	);
	assert.ok(results(events).every((r) => !r.isError));
});

test("P84: without scheduling every parallel call starts at once (unchanged behavior)", async () => {
	const gate = gatedTool();
	const { runner, tools } = harness([gate.tool]);
	const calls = ["a", "b", "c"].map((id) => call(id, "gate", { id }));
	const done = collect(runner.runParallel(calls, tools, ctx, undefined, newBatch()));
	await settle();
	assert.deepEqual(gate.started, ["a", "b", "c"]);
	for (const id of ["c", "b", "a"]) gate.release(id);
	assert.deepEqual(
		results(await done).map((r) => r.id),
		["a", "b", "c"],
	);
});

// ---------- resource keys ----------

test("P84: calls sharing a resource key run one at a time, different keys run in parallel", async () => {
	const gate = gatedTool();
	const seenKeys: string[] = [];
	const { runner, tools } = harness([gate.tool], {
		scheduling: {
			resourceKey: (name, args) => {
				seenKeys.push(`${name}:${String(args.path)}`);
				return typeof args.path === "string" ? `file:${args.path}` : undefined;
			},
		},
	});
	const calls = [
		call("a", "gate", { id: "a", path: "x" }),
		call("b", "gate", { id: "b", path: "x" }),
		call("c", "gate", { id: "c", path: "y" }),
		call("d", "gate", { id: "d" }),
		call("e", "gate", { id: "e", path: "x" }),
	];
	const done = collect(runner.runParallel(calls, tools, ctx, undefined, newBatch()));
	await settle();
	assert.deepEqual(gate.started, ["a", "c", "d"], "b and e wait on key x; c (key y) and d (no key) run");
	assert.deepEqual(seenKeys, ["gate:x", "gate:x", "gate:y", "gate:undefined", "gate:x"]);

	gate.release("a");
	await settle();
	assert.deepEqual(gate.started, ["a", "c", "d", "b"], "b, the earliest waiter on x, goes next");
	gate.release("b");
	await settle();
	assert.deepEqual(gate.started, ["a", "c", "d", "b", "e"]);
	for (const id of ["c", "d", "e"]) gate.release(id);

	assert.deepEqual(
		results(await done).map((r) => r.id),
		["a", "b", "c", "d", "e"],
	);
});

test("P84: a resource key does not let later calls overtake under maxConcurrency, but other keys fill free slots", async () => {
	const gate = gatedTool();
	const { runner, tools } = harness([gate.tool], {
		scheduling: { maxConcurrency: 2, resourceKey: (_name, args) => String(args.path) },
	});
	const calls = [
		call("a", "gate", { id: "a", path: "x" }),
		call("b", "gate", { id: "b", path: "x" }),
		call("c", "gate", { id: "c", path: "y" }),
		call("d", "gate", { id: "d", path: "z" }),
	];
	const done = collect(runner.runParallel(calls, tools, ctx, undefined, newBatch()));
	await settle();
	assert.deepEqual(gate.started, ["a", "c"], "b is blocked on x, so c takes the second slot");
	gate.release("c");
	await settle();
	assert.deepEqual(gate.started, ["a", "c", "d"], "b still blocked on x; d takes the slot");
	gate.release("a");
	await settle();
	assert.deepEqual(gate.started, ["a", "c", "d", "b"]);
	gate.release("b");
	gate.release("d");
	assert.deepEqual(
		results(await done).map((r) => r.id),
		["a", "b", "c", "d"],
	);
	assert.equal(gate.peak, 2);
});

test("P84: resourceKey sees the arguments after tool_call hooks rewrote them", async () => {
	const gate = gatedTool();
	const rewrite: Extension = (api) => {
		api.on("tool_call", (event) => {
			if (event.input.path === "alias") event.input.path = "x";
			return undefined;
		});
	};
	const extensions = await ExtensionRegistry.load([rewrite]);
	const { runner, tools } = harness([gate.tool], {
		extensions,
		scheduling: { resourceKey: (_name, args) => String(args.path) },
	});
	const calls = [call("a", "gate", { id: "a", path: "x" }), call("b", "gate", { id: "b", path: "alias" })];
	const done = collect(runner.runParallel(calls, tools, ctx, undefined, newBatch()));
	await settle();
	assert.deepEqual(gate.started, ["a"], "the rewritten path collides with a's key");
	gate.release("a");
	await settle();
	assert.deepEqual(gate.started, ["a", "b"]);
	gate.release("b");
	await done;
});

test("P84: a throwing or malformed resourceKey fails that call before tool_execution_start", async () => {
	const executed: string[] = [];
	const starts: string[] = [];
	const ends: string[] = [];
	const observe: Extension = (api) => {
		api.on("tool_execution_start", (event) => {
			starts.push(event.toolCallId);
		});
		api.on("tool_execution_end", (event) => {
			ends.push(event.toolCallId);
		});
	};
	const extensions = await ExtensionRegistry.load([observe]);
	const echo = tool("echo", async (args) => {
		executed.push(String(args.id));
		return { content: [{ type: "text", text: `ok ${String(args.id)}` }] };
	});
	const { runner, tools } = harness([echo], {
		extensions,
		scheduling: {
			resourceKey: (_name, args) => {
				if (args.id === "boom") throw new Error("key exploded");
				if (args.id === "num") return 42 as unknown as string;
				if (args.id === "nil") return null as unknown as undefined;
				return undefined;
			},
		},
	});
	const calls = [
		call("1", "echo", { id: "ok" }),
		call("2", "echo", { id: "boom" }),
		call("3", "echo", { id: "num" }),
		call("4", "echo", { id: "nil" }),
	];
	const events = await collect(runner.runParallel(calls, tools, ctx, undefined, newBatch()));
	const out = results(events);
	assert.deepEqual(executed, ["ok", "nil"]);
	assert.deepEqual(starts, ["1", "4"]);
	assert.deepEqual(ends, ["1", "4"]);
	assert.equal(out[1].isError, true);
	assert.match(out[1].text, /key exploded/);
	assert.equal(out[2].isError, true);
	assert.match(out[2].text, /resourceKey/);
	assert.equal(out[3].isError, false, "null means no key");
});

// ---------- hook order ----------

test("P84: under scheduling the serial preflight still runs for every call before any executes", async () => {
	const log: string[] = [];
	const observe: Extension = (api) => {
		api.on("tool_call", (event) => {
			log.push(`call:${event.toolCallId}`);
			return undefined;
		});
		api.on("before_tool_execution", (event) => {
			log.push(`before:${event.toolCallId}`);
			return undefined;
		});
		api.on("tool_execution_start", (event) => {
			log.push(`start:${event.toolCallId}`);
		});
		api.on("tool_execution_end", (event) => {
			log.push(`end:${event.toolCallId}`);
		});
		api.on("tool_result", (event) => {
			log.push(`result:${event.toolCallId}`);
			return undefined;
		});
	};
	const extensions = await ExtensionRegistry.load([observe]);
	const echo = tool("echo", async (args) => {
		log.push(`exec:${String(args.id)}`);
		return { content: [{ type: "text", text: "ok" }] };
	});
	const { runner, tools } = harness([echo], {
		extensions,
		scheduling: { maxConcurrency: 1, resourceKey: () => "same" },
	});
	await collect(
		runner.runParallel(
			[call("a", "echo", { id: "a" }), call("b", "echo", { id: "b" })],
			tools,
			ctx,
			undefined,
			newBatch(),
		),
	);
	assert.deepEqual(log, [
		"call:a",
		"before:a",
		"start:a",
		"call:b",
		"before:b",
		"start:b",
		"exec:a",
		"end:a",
		"result:a",
		"exec:b",
		"end:b",
		"result:b",
	]);
});

// ---------- cancellation ----------

test("P84: aborting cancels queued calls without running them and releases the upstream listener", async () => {
	const gate = gatedTool();
	const controller = new CountingAbortController();
	const { runner, tools } = harness([gate.tool], { scheduling: { maxConcurrency: 1 } });
	const calls = ["a", "b", "c"].map((id) => call(id, "gate", { id }));
	const done = collect(runner.runParallel(calls, tools, ctx, controller.signal, newBatch()));
	await settle();
	assert.deepEqual(gate.started, ["a"]);

	controller.abort();
	await settle();
	assert.deepEqual(gate.started, ["a"], "queued calls never start after abort");
	// `a` ignores the signal: the batch waits for it to exit on its own.
	let finished = false;
	void done.then(() => {
		finished = true;
	});
	await settle();
	assert.equal(finished, false, "the batch waits for the call that already started");
	gate.release("a");
	const out = results(await done);
	assert.deepEqual(
		out.map((r) => [r.id, r.text, r.isError]),
		[
			["a", "done a", false],
			["b", "Operation aborted", true],
			["c", "Operation aborted", true],
		],
	);
	assert.equal(controller.listeners.size, 0, "no listener stays on the upstream signal");
});

test("P84: calls queued behind a resource key are cancelled by abort too", async () => {
	const gate = gatedTool();
	const controller = new CountingAbortController();
	const { runner, tools } = harness([gate.tool], { scheduling: { resourceKey: () => "only" } });
	const calls = ["a", "b"].map((id) => call(id, "gate", { id }));
	const done = collect(runner.runParallel(calls, tools, ctx, controller.signal, newBatch()));
	await settle();
	controller.abort();
	gate.release("a");
	const out = results(await done);
	assert.deepEqual(gate.started, ["a"]);
	assert.deepEqual(
		out.map((r) => r.text),
		["done a", "Operation aborted"],
	);
	assert.equal(controller.listeners.size, 0);
});

// ---------- nested calls ----------

test("P84: nested calls do not wait for the batch slot their parent holds", async () => {
	const inner = tool("inner", async (args) => ({ content: [{ type: "text", text: `inner ${String(args.n)}` }] }));
	const outer = tool("outer", async (_args, _signal, _onUpdate, toolCtx) => {
		const run = (
			toolCtx as unknown as {
				executeTool(name: string, args: Record<string, unknown>): Promise<{ result: ToolResult }>;
			}
		).executeTool;
		const [one, two] = await Promise.all([run("inner", { n: 1 }), run("inner", { n: 2 })]);
		return { content: [{ type: "text", text: `${textOf(one.result)}+${textOf(two.result)}` }] };
	});
	const { runner, tools } = harness([inner, outer], {
		scheduling: { maxConcurrency: 1, resourceKey: () => "shared" },
	});
	const events = await collect(
		runner.runParallel([call("p1", "outer"), call("p2", "outer")], tools, ctx, undefined, newBatch()),
	);
	assert.deepEqual(
		results(events).map((r) => r.text),
		["inner 1+inner 2", "inner 1+inner 2"],
	);
});

// ---------- timeouts ----------

test("P84: a timed-out call gets its own abort signal and the batch waits for it to exit", async () => {
	const clock = new FakeClock();
	const exit = deferred();
	const seen: { aborted: boolean; reason: unknown }[] = [];
	const slow = tool("slow", async (_args, signal) => {
		await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
		seen.push({ aborted: signal?.aborted === true, reason: signal?.reason });
		await exit.promise; // cleanup after the abort, before exiting
		return { content: [{ type: "text", text: "late success" }] };
	});
	const gate = gatedTool();
	const upstream = new CountingAbortController();
	const { runner, tools } = harness([slow, gate.tool], {
		platform: platformWith(clock),
		scheduling: { timeoutMs: 1000, resourceKey: () => "res" },
	});
	const done = collect(
		runner.runParallel([call("s", "slow"), call("g", "gate", { id: "g" })], tools, ctx, upstream.signal, newBatch()),
	);
	await settle();
	assert.deepEqual(clock.started, [1000]);
	assert.equal(clock.pending, 1);
	clock.fireAll();
	await settle();
	assert.equal(seen.length, 1);
	assert.equal(seen[0].aborted, true);
	assert.ok(seen[0].reason instanceof TauError && seen[0].reason.code === "timeout");
	assert.equal(upstream.signal.aborted, false, "a timeout never aborts the run");
	assert.deepEqual(gate.started, [], "the resource stays held until the timed-out tool exits");

	exit.resolve();
	await settle();
	assert.deepEqual(gate.started, ["g"]);
	gate.release("g");
	const out = results(await done);
	assert.equal(out[0].isError, true);
	assert.match(out[0].text, /timed out after 1000 ms/);
	assert.deepEqual(out[1], { id: "g", text: "done g", isError: false });
	assert.equal(clock.pending, 0, "every timer was released");
	assert.equal(upstream.listeners.size, 0, "every upstream listener was removed");
});

test("P84: a call that finishes in time clears its timer and keeps its result", async () => {
	const clock = new FakeClock();
	const upstream = new CountingAbortController();
	const quick = tool("quick", async () => ({ content: [{ type: "text", text: "fast" }] }));
	const { runner, tools } = harness([quick], {
		platform: platformWith(clock),
		scheduling: { timeoutMs: 50, maxConcurrency: 1, resourceKey: () => "k" },
	});
	const parallel = results(
		await collect(
			runner.runParallel([call("1", "quick"), call("2", "quick")], tools, ctx, upstream.signal, newBatch()),
		),
	);
	const sequential = results(
		await collect(runner.runSequential([call("3", "quick")], tools, ctx, upstream.signal, newBatch())),
	);
	assert.deepEqual(
		[...parallel, ...sequential].map((r) => [r.text, r.isError]),
		[
			["fast", false],
			["fast", false],
			["fast", false],
		],
	);
	assert.deepEqual(clock.started, [50, 50, 50]);
	assert.equal(clock.pending, 0);
	assert.equal(upstream.listeners.size, 0);
});

test("P84: timeouts apply to sequential batches, and a run abort still reaches the tool through its own signal", async () => {
	const clock = new FakeClock();
	const upstream = new CountingAbortController();
	const waitForAbort = tool("wait", async (_args, signal) => {
		await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
		return {
			content: [{ type: "text", text: `stopped: ${String((signal?.reason as Error | undefined)?.message)}` }],
			isError: true,
		};
	});
	const { runner, tools } = harness([waitForAbort], { platform: platformWith(clock), scheduling: { timeoutMs: 10 } });

	// Timeout in a sequential batch.
	const first = runner.runSequential([call("t", "wait")], tools, ctx, upstream.signal, newBatch());
	const firstDone = collect(first);
	await settle();
	clock.fireAll();
	const timedOut = results(await firstDone);
	assert.match(timedOut[0].text, /timed out after 10 ms/);

	// Run abort before the timer fires: the tool's result stands, not a timeout.
	const secondDone = collect(runner.runSequential([call("u", "wait")], tools, ctx, upstream.signal, newBatch()));
	await settle();
	upstream.abort(new Error("user stop"));
	const aborted = results(await secondDone);
	assert.equal(aborted[0].text, "stopped: user stop");
	assert.equal(clock.pending, 0);
	assert.equal(upstream.listeners.size, 0);
});

// ---------- progress backlog ----------

function burstTool(count: number, hold?: Promise<void>): Tool {
	return tool("burst", async (args, _signal, onUpdate) => {
		for (let i = 1; i <= count; i++) onUpdate?.(`${String(args.id)}${i}`);
		await hold;
		return { content: [{ type: "text", text: `final ${String(args.id)}` }] };
	});
}

test("P84: maxPendingUpdates keeps only the newest unread updates in a sequential batch", async () => {
	const { runner, tools } = harness([burstTool(5)], { scheduling: { maxPendingUpdates: 2 } });
	const events = await collect(
		runner.runSequential([call("a", "burst", { id: "a" })], tools, ctx, undefined, newBatch()),
	);
	assert.deepEqual(updates(events), ["a:a4", "a:a5"]);
	assert.deepEqual(results(events), [{ id: "a", text: "final a", isError: false }]);
});

test("P84: maxPendingUpdates bounds the parallel backlog across calls and never drops results", async () => {
	const hold = deferred();
	const { runner, tools } = harness([burstTool(3, hold.promise)], { scheduling: { maxPendingUpdates: 2 } });
	const stream = runner.runParallel(
		[call("a", "burst", { id: "a" }), call("b", "burst", { id: "b" })],
		tools,
		ctx,
		undefined,
		newBatch(),
	);
	const events: AgentEvent[] = [];
	// Pull the two tool_start events, then let execution produce a backlog unread.
	events.push((await stream.next()).value as AgentEvent);
	events.push((await stream.next()).value as AgentEvent);
	const rest = (async () => {
		for await (const event of stream) events.push(event);
	})();
	await settle();
	hold.resolve();
	await rest;
	assert.deepEqual(updates(events), ["b:b2", "b:b3"]);
	assert.deepEqual(
		results(events).map((r) => r.text),
		["final a", "final b"],
	);
});

test("P84: updates read as they arrive are not dropped by maxPendingUpdates", async () => {
	const steps = [deferred(), deferred(), deferred()];
	const stepper = tool("step", async (_args, _signal, onUpdate) => {
		for (let i = 0; i < steps.length; i++) {
			onUpdate?.(`u${i}`);
			await steps[i].promise;
		}
		return { content: [{ type: "text", text: "end" }] };
	});
	const { runner, tools } = harness([stepper], { scheduling: { maxPendingUpdates: 1 } });
	const stream = runner.runSequential([call("s", "step")], tools, ctx, undefined, newBatch());
	const seen: string[] = [];
	for await (const event of stream) {
		if (event.type === "tool_update") {
			seen.push(event.partialOutput);
			steps[seen.length - 1].resolve();
		}
	}
	assert.deepEqual(seen, ["u0", "u1", "u2"]);
});
