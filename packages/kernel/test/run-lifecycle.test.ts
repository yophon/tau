import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, type AgentEvent, type Tool, type ToolScheduling } from "../src/index.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, multiToolCallTurn, textTurn } from "./helpers.ts";

function fixture(mode: "parallel" | "sequential", special?: Tool["execute"], toolScheduling?: ToolScheduling) {
	const ran: string[] = [];
	const tools: Tool[] = ["first", "second"].map((name) => ({
		name,
		description: name,
		parameters: { type: "object", properties: {} },
		async execute(...args) {
			ran.push(name);
			if (name === "first" && special) return special(...args);
			return { content: [{ type: "text", text: name }] };
		},
	}));
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake" },
			platform: fakePlatform([
				makeSseResponse(multiToolCallTurn(tools.map(({ name }) => ({ name })))),
				makeSseResponse(textTurn("done")),
			]),
			tools,
			toolExecution: mode,
			toolScheduling,
		}),
	);
	const results = () => agent.messages.flatMap((m) => (m.role === "toolResult" ? [[m.toolName, m.isError]] : []));
	return { agent, ran, results };
}

for (const mode of ["parallel", "sequential"] as const) {
	test(`P83: close after the first result in ${mode}`, async () => {
		const { agent, ran, results } = fixture(mode);
		for await (const e of agent.prompt("go")) if (e.type === "tool_result") break;
		assert.deepEqual(ran, mode === "parallel" ? ["first", "second"] : ["first"]);
		assert.deepEqual(results(), [
			["first", false],
			["second", mode === "sequential"],
		]);
		assert.ok(agent.isIdle);
	});
	test(`P83: close mid-update waits for ${mode} execution to stop`, { timeout: 3000 }, async () => {
		let ended = false;
		const { agent, results } = fixture(mode, async (_args, signal, update) => {
			update?.("running");
			await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
			assert.equal(agent.isIdle, false);
			ended = true;
			return { isError: true, content: [] };
		});
		for await (const e of agent.prompt("go")) if (e.type === "tool_update") break;
		assert.ok(ended);
		assert.equal(results().length, 2);
		assert.ok(agent.isIdle);
	});
}
for (const at of ["assistant_message", "tool_start"] as const) {
	test(`P83: exit at ${at} never starts a tool`, async () => {
		const { agent, ran, results } = fixture("parallel");
		for await (const e of agent.prompt("go")) if (e.type === at) break;
		assert.deepEqual(ran, []);
		assert.deepEqual(results(), [
			["first", true],
			["second", true],
		]);
	});
}
test("P83: unsubscribe keeps the run alive and a stale cancel cannot reach the next run", async () => {
	const { agent, results } = fixture("parallel");
	const run = agent.startPrompt("go");
	const seen: string[] = [];
	const stop = run.subscribe((e) => {
		seen.push(e.type);
		stop();
	});
	const all: AgentEvent[] = [];
	run.subscribe((e) => {
		all.push(e);
	});
	await run.done;
	assert.equal(seen.length, 1);
	assert.equal(all.at(-1)?.type, "agent_settled");
	assert.deepEqual(results(), [
		["first", false],
		["second", false],
	]);
	const next = agent.prompt("more");
	const first = next.next();
	run.abort();
	assert.equal(agent.signal?.aborted, false);
	await first;
	await next.return(undefined);
});
test("P83: a failing subscriber is removed, settlement and signal cleanup still run", async () => {
	const { agent, results } = fixture("parallel");
	const attached = new Set<() => void>();
	const run = agent.startPrompt("go", {
		aborted: false,
		addEventListener: (_, listener) => {
			attached.add(listener);
		},
		removeEventListener: (_, listener) => {
			attached.delete(listener);
		},
	});
	assert.equal(attached.size, 1);
	let calls = 0;
	run.subscribe(() => {
		calls++;
		throw new Error("observer failed");
	});
	let last: string | undefined;
	run.subscribe((event) => {
		last = event.type;
	});
	await assert.rejects(run.done, /observer failed/);
	assert.equal(last, "agent_settled");
	assert.equal(calls, 1);
	assert.equal(attached.size, 0);
	assert.equal(results().length, 2);
});

test("P83/P84: closing the live iterator stops the next queued tool from starting", { timeout: 3000 }, async () => {
	const { agent, ran, results } = fixture(
		"parallel",
		async (_args, signal, update) => {
			update?.("running");
			await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
			return { isError: true, content: [] };
		},
		{ maxConcurrency: 1 },
	);
	for await (const event of agent.prompt("go")) if (event.type === "tool_update") break;
	assert.deepEqual(ran, ["first"]);
	assert.deepEqual(results(), [
		["first", true],
		["second", true],
	]);
});

test("P83: handle aborts only its own run, a busy handle rejects", async () => {
	const { agent, ran } = fixture("parallel");
	const run = agent.startPrompt("go");
	const busy = agent.startResume();
	await assert.rejects(busy.done, /holds the agent/);
	run.subscribe((event) => {
		if (event.type === "tool_start") run.abort();
	});
	await run.done;
	assert.deepEqual(ran, []);
	assert.ok(agent.isIdle);
});
