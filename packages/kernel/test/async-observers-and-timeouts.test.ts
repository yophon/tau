// P85a：可靠性审计。异步订阅者拒绝被隔离、done 等它们落定；设了 maxPendingUpdates 时进度钩子
// 串行且有上界（显式合并），钩子失败不成为未处理的拒绝；无视取消信号的超时工具保留名额与资源键
// 直到退出，之后计时器与上游监听全部释放。
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Extension, type ExtensionContext, ExtensionRegistry } from "../src/extensions.ts";
import { Agent, type AgentEvent, type TauAbortSignal, TauError, type Tool } from "../src/index.ts";
import type { ToolCall } from "../src/messages.ts";
import { startRun } from "../src/run-lifecycle.ts";
import { PreflightLock, ToolBatchRunner, type ToolScheduling } from "../src/tool-batch.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, multiToolCallTurn, textTurn } from "./helpers.ts";

function deferred(): { promise: Promise<void>; resolve(): void } {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Collect unhandled rejections while `body` runs, plus one macrotask after it. */
async function unhandledDuring(body: () => Promise<void>): Promise<unknown[]> {
	const seen: unknown[] = [];
	const record = (reason: unknown): void => {
		seen.push(reason);
	};
	process.on("unhandledRejection", record);
	try {
		await body();
		await tick();
		await tick();
	} finally {
		process.off("unhandledRejection", record);
	}
	return seen;
}

/** A signal whose attached listeners are observable. */
function countingSignal() {
	const listeners = new Set<() => void>();
	let aborted = false;
	const signal: TauAbortSignal = {
		get aborted() {
			return aborted;
		},
		reason: undefined,
		addEventListener: (_type, listener) => {
			listeners.add(listener);
		},
		removeEventListener: (_type, listener) => {
			listeners.delete(listener);
		},
	};
	return {
		signal,
		listeners,
		abort() {
			aborted = true;
			for (const listener of [...listeners]) listener();
		},
	};
}

function tool(name: string, execute: Tool["execute"]): Tool {
	return {
		name,
		description: name,
		parameters: { type: "object", properties: {}, additionalProperties: true },
		execute,
	};
}

function call(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
	return { type: "toolCall", id, name, arguments: args as ToolCall["arguments"] };
}

function runner(tools: Tool[], scheduling?: ToolScheduling, extensions?: ExtensionRegistry, sleep?: Clock["sleep"]) {
	const map = new Map(tools.map((t) => [t.name, t]));
	const base = fakePlatform([]);
	const instance = new ToolBatchRunner({
		extensions,
		preflightLock: new PreflightLock(),
		platform: sleep ? { ...base, sleep } : base,
		...(scheduling ? { scheduling } : {}),
		toolContext: (ctx) => ctx as never,
		commit: async (toolCall, outcome) => ({
			type: "tool_result",
			toolCall,
			result: { ...outcome, isError: outcome.isError === true },
		}),
	});
	const batch = () => ({ messages: [], entryIds: [], terminate: [] });
	return {
		parallel: (calls: ToolCall[], signal?: TauAbortSignal) =>
			collect(instance.runParallel(calls, map, {} as ExtensionContext, signal, batch())),
		sequential: (calls: ToolCall[]) =>
			collect(instance.runSequential(calls, map, {} as ExtensionContext, undefined, batch())),
	};
}

async function collect(stream: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

function resultTexts(events: AgentEvent[]): string[] {
	return events.flatMap((e) =>
		e.type === "tool_result" ? [e.result.content.map((c) => (c.type === "text" ? c.text : "")).join("")] : [],
	);
}

// ---------- async AgentRun subscribers ----------

test("P85a: an async subscriber that rejects is isolated; done awaits it and rejects; nothing is unhandled", async () => {
	const tools = ["a", "b"].map((name) =>
		tool(name, async () => ({ content: [{ type: "text" as const, text: name }] })),
	);
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake" },
			platform: fakePlatform([
				makeSseResponse(multiToolCallTurn(tools.map(({ name }) => ({ name })))),
				makeSseResponse(textTurn("done")),
			]),
			tools,
		}),
	);
	const upstream = countingSignal();
	const slow = deferred();
	let slowSettled = false;
	let rejected = 0;
	let last: string | undefined;
	const unhandled = await unhandledDuring(async () => {
		const run = agent.startPrompt("go", upstream.signal);
		assert.equal(upstream.listeners.size, 1);
		run.subscribe(async () => {
			rejected++;
			await tick();
			throw new Error("async observer failed");
		});
		let first = true;
		run.subscribe(() => {
			if (!first) return undefined;
			first = false;
			// An async listener that is still busy when the run ends.
			return slow.promise.then(() => {
				slowSettled = true;
			});
		});
		run.subscribe((event) => {
			last = event.type;
		});
		let doneSettled = false;
		const outcome = run.done.then(
			() => "resolved",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		void outcome.then(() => {
			doneSettled = true;
		});
		while (last !== "agent_settled") await tick();
		await tick();
		assert.equal(doneSettled, false, "done waits for listener promises still pending");
		assert.equal(upstream.listeners.size, 0, "the run's signal listener is released at run end");
		slow.resolve();
		assert.equal(await outcome, "async observer failed");
		assert.equal(slowSettled, true);
	});
	assert.deepEqual(unhandled, []);
	assert.ok(rejected >= 1);
	assert.equal(last, "agent_settled", "other subscribers still see the whole run");
	assert.ok(agent.isIdle);
	assert.equal(agent.messages.filter((m) => m.role === "toolResult").length, 2);
});

test("P85a: when the run throws, done still awaits pending observers and rejects with the run's error", async () => {
	const upstream = countingSignal();
	const slow = deferred();
	const failLate = deferred();
	let slowSettled = false;
	let rejectedSettled = false;
	const runError = new Error("stream broke");
	const unhandled = await unhandledDuring(async () => {
		const run = startRun(async function* () {
			const first: AgentEvent = { type: "text_delta", delta: "partial" };
			yield first;
			await tick();
			throw runError;
		}, upstream.signal);
		run.subscribe(() =>
			slow.promise.then(() => {
				slowSettled = true;
			}),
		);
		run.subscribe(() =>
			failLate.promise.then(() => {
				rejectedSettled = true;
				throw new Error("observer failed");
			}),
		);
		let doneSettled = false;
		const outcome = run.done.then(
			() => "resolved",
			(error: unknown) => error,
		);
		void outcome.then(() => {
			doneSettled = true;
		});
		for (let i = 0; i < 5; i++) await tick();
		assert.equal(upstream.listeners.size, 0, "the run released its signal listener when it threw");
		assert.equal(doneSettled, false, "done waits for the observers still pending after the run threw");
		failLate.resolve();
		for (let i = 0; i < 3; i++) await tick();
		assert.equal(rejectedSettled, true);
		assert.equal(doneSettled, false, "still waiting for the slow observer");
		slow.resolve();
		assert.equal(await outcome, runError, "the run's own error wins over the observer's");
		assert.equal(slowSettled, true);
	});
	assert.deepEqual(unhandled, []);
});

// ---------- bounded progress hooks ----------

test("P85a: with maxPendingUpdates slow update hooks run one at a time, coalesce to the newest, and precede the end", async () => {
	const gate = deferred();
	const log: string[] = [];
	let inFlight = 0;
	let peak = 0;
	const observe: Extension = (api) => {
		api.on("tool_execution_update", async (event) => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			log.push(`hook:${event.partialOutput}`);
			await gate.promise;
			inFlight--;
		});
		api.on("tool_execution_end", () => {
			log.push("end");
		});
	};
	const extensions = await ExtensionRegistry.load([observe]);
	const burst = tool("burst", async (_args, _signal, onUpdate) => {
		for (let i = 1; i <= 10; i++) onUpdate?.(`u${i}`);
		await tick();
		gate.resolve();
		return { content: [{ type: "text", text: "final" }] };
	});
	const { sequential } = runner([burst], { maxPendingUpdates: 2 }, extensions);
	const events = await sequential([call("c", "burst")]);
	assert.deepEqual(log, ["hook:u1", "hook:u9", "hook:u10", "end"]);
	assert.equal(peak, 1);
	assert.deepEqual(
		events.flatMap((e) => (e.type === "tool_update" ? [e.partialOutput] : [])),
		["u1", "u9", "u10"],
		"events follow their hooks, in order",
	);
	assert.deepEqual(resultTexts(events), ["final"]);
});

test("P85a: without maxPendingUpdates every update still reaches the hooks (unchanged)", async () => {
	const seen: string[] = [];
	const extensions = await ExtensionRegistry.load([
		(api) => {
			api.on("tool_execution_update", async (event) => {
				await tick();
				seen.push(event.partialOutput);
			});
		},
	]);
	const burst = tool("burst", async (_args, _signal, onUpdate) => {
		for (let i = 1; i <= 5; i++) onUpdate?.(`u${i}`);
		return { content: [{ type: "text", text: "final" }] };
	});
	const events = await runner([burst], undefined, extensions).sequential([call("c", "burst")]);
	assert.deepEqual(seen, ["u1", "u2", "u3", "u4", "u5"]);
	assert.deepEqual(resultTexts(events), ["final"]);
});

for (const scheduling of [undefined, { maxPendingUpdates: 1 }] as const) {
	test(`P85a: a failing update hook is no unhandled rejection (${scheduling ? "bounded" : "unbounded"})`, async () => {
		const extensions = await ExtensionRegistry.load([
			(api) => {
				api.on("tool_execution_update", () => {
					throw new Error("update hook failed");
				});
			},
		]);
		const slow = tool("slow", async (_args, _signal, onUpdate) => {
			onUpdate?.("one");
			onUpdate?.("two");
			// Keep running well past the hook's failure.
			await tick();
			await tick();
			return { content: [{ type: "text", text: "late" }] };
		});
		const quick = tool("quick", async () => ({ content: [{ type: "text", text: "ok" }] }));
		let events: AgentEvent[] = [];
		const unhandled = await unhandledDuring(async () => {
			events = await runner([slow, quick], scheduling, extensions).parallel([call("1", "slow"), call("2", "quick")]);
		});
		assert.deepEqual(unhandled, []);
		// P92: a notification failure is reported and leaves the call's result alone.
		assert.deepEqual(resultTexts(events), ["late", "ok"]);
		assert.ok(extensions.unhandledErrors.length > 0);
		for (const failure of extensions.unhandledErrors) {
			assert.deepEqual([failure.event, failure.error.message], ["tool_execution_update", "update hook failed"]);
		}
	});
}

// ---------- noncooperative timed-out tools ----------

interface Clock {
	sleep(ms: number, signal?: TauAbortSignal): Promise<void>;
	fire(): void;
	readonly pending: number;
}

function fakeClock(): Clock {
	const timers = new Set<() => void>();
	return {
		sleep: (_ms, signal) =>
			new Promise<void>((resolve, reject) => {
				const fire = (): void => {
					timers.delete(fire);
					signal?.removeEventListener("abort", cancel);
					resolve();
				};
				const cancel = (): void => {
					timers.delete(fire);
					reject(new TauError("aborted", "Sleep aborted"));
				};
				timers.add(fire);
				signal?.addEventListener("abort", cancel, { once: true });
			}),
		fire: () => {
			for (const fire of [...timers]) fire();
		},
		get pending() {
			return timers.size;
		},
	};
}

test("P85a: a timed-out tool that ignores its signal keeps its slot and key until it exits, then all is released", async () => {
	const clock = fakeClock();
	const upstream = countingSignal();
	const exit = deferred();
	let stubbornSignal: TauAbortSignal | undefined;
	const started: string[] = [];
	const stubborn = tool("stubborn", async (_args, signal) => {
		started.push("stubborn");
		stubbornSignal = signal;
		await exit.promise; // never looks at the signal
		return { content: [{ type: "text", text: "finished anyway" }] };
	});
	const next = tool("next", async () => {
		started.push("next");
		return { content: [{ type: "text", text: "next ok" }] };
	});
	const { parallel } = runner(
		[stubborn, next],
		{ timeoutMs: 100, maxConcurrency: 1, resourceKey: () => "disk" },
		undefined,
		clock.sleep,
	);
	const done = parallel([call("s", "stubborn"), call("n", "next")], upstream.signal);
	await tick();
	assert.deepEqual(started, ["stubborn"]);
	clock.fire();
	await tick();
	assert.equal(stubbornSignal?.aborted, true);
	assert.ok(stubbornSignal?.reason instanceof TauError && stubbornSignal.reason.code === "timeout");
	assert.equal(upstream.signal.aborted, false, "a timeout never aborts the run");
	await tick();
	assert.deepEqual(started, ["stubborn"], "slot and key stay held while the tool runs on");
	assert.ok(upstream.listeners.size > 0);

	exit.resolve();
	const events = await done;
	assert.deepEqual(started, ["stubborn", "next"]);
	assert.deepEqual(resultTexts(events), ["Tool stubborn timed out after 100 ms", "next ok"]);
	assert.equal(clock.pending, 0, "every timer was released");
	assert.equal(upstream.listeners.size, 0, "every upstream listener was removed");
});
