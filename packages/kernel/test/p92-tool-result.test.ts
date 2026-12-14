// P92: a throwing tool_result transformer after the tool ran. Sequential, parallel and nested
// calls agree, with or without an error sink: the failure is reported, the tool never runs again,
// and the model sees neither the unprocessed output nor the thrown text.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentEvent,
	ExtensionRegistry,
	errorResult,
	type Tool,
	type ToolCallOutcome,
	type ToolResultMessage,
	type ToolScheduling,
	textResult,
} from "../src/index.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, multiToolCallTurn, textTurn, toolCallTurn } from "./helpers.ts";

const USAGE = {
	input: 3,
	output: 2,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 5,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const ALREADY_RAN = /^Tool \w+ already ran and completed, but processing its output failed/;

function tool(name: string, execute: Tool["execute"]): Tool {
	return { name, description: name, parameters: { type: "object", properties: {} }, execute };
}

async function setup(options: {
	tools: Tool[];
	turns: unknown[][];
	mode?: "parallel" | "sequential";
	sink?: boolean;
	failOn?: (toolName: string) => boolean;
	toolScheduling?: ToolScheduling;
}) {
	const failOn = options.failOn ?? ((name: string) => name === "first");
	const registry = await ExtensionRegistry.load([
		(api) => {
			for (const t of options.tools) api.registerTool(t);
			api.on("tool_result", (event) => {
				if (failOn(event.toolName)) throw new Error("SECRET-THROWN");
				return undefined;
			});
		},
	]);
	const sunk: { event: string; error: Error }[] = [];
	if (options.sink) registry.setErrorSink((failure) => sunk.push(failure));
	const requests: unknown[] = [];
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake" },
			platform: fakePlatform(
				options.turns.map((turn) => makeSseResponse(turn)),
				requests,
			),
			extensions: registry,
			toolExecution: options.mode ?? "parallel",
			toolScheduling: options.toolScheduling,
		}),
	);
	const results = () => agent.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
	const text = (m: ToolResultMessage | undefined) => m?.content.map((c) => (c.type === "text" ? c.text : "")).join("");
	const reported = () => (options.sink ? sunk : registry.unhandledErrors).filter((f) => f.event === "tool_result");
	return { agent, registry, requests, results, text, reported };
}

async function drain(events: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
	const all: AgentEvent[] = [];
	for await (const event of events) all.push(event);
	return all;
}

for (const mode of ["sequential", "parallel"] as const) {
	for (const sink of [false, true]) {
		test(`P92: ${mode}, ${sink ? "sink" : "no sink"}: a throwing tool_result hides the output, runs once`, async () => {
			const ran: string[] = [];
			const tools = ["first", "second"].map((name) =>
				tool(name, async () => {
					ran.push(name);
					return { ...textResult(`SECRET-OUT ${name}`, { secret: name }), usage: USAGE, terminate: false };
				}),
			);
			const f = await setup({
				tools,
				mode,
				sink,
				turns: [multiToolCallTurn([{ name: "first" }, { name: "second" }]), textTurn("done")],
			});
			const events = await drain(f.agent.prompt("go"));
			assert.ok(events.some((e) => e.type === "agent_end"));
			assert.deepEqual(ran, ["first", "second"], "no tool runs again");
			const [first, second] = f.results();
			assert.match(f.text(first) ?? "", ALREADY_RAN);
			assert.equal(first.isError, true);
			assert.equal(first.details, undefined);
			assert.deepEqual(first.usage, USAGE);
			assert.equal(typeof first.durationMs, "number");
			assert.equal(f.text(second), "SECRET-OUT second", "a sibling's result is untouched");
			const shown = events.find((e) => e.type === "tool_result" && e.toolCall.name === "first");
			assert.ok(shown?.type === "tool_result");
			assert.doesNotMatch(JSON.stringify(shown.result), /SECRET/);
			// The follow-up request carries only the explanation for the failed call.
			const request = JSON.stringify(f.requests[1]);
			assert.doesNotMatch(request, /SECRET-OUT first|SECRET-THROWN/);
			assert.match(request, /SECRET-OUT second/);
			assert.deepEqual(
				f.reported().map((r) => r.error.message),
				["SECRET-THROWN"],
			);
		});
	}
}

test("P92: a tool that failed is told apart from one that completed; terminate survives", async () => {
	const f = await setup({
		tools: [
			tool("first", async () => ({ ...errorResult("SECRET-OUT failure"), terminate: true })),
			tool("second", async () => ({ ...textResult("SECRET-OUT"), terminate: true })),
		],
		failOn: () => true,
		turns: [multiToolCallTurn([{ name: "first" }, { name: "second" }])],
	});
	const events = await drain(f.agent.prompt("go"));
	const [first, second] = f.results();
	assert.match(f.text(first) ?? "", /^Tool first already ran and reported an error, but processing its output failed/);
	assert.match(f.text(second) ?? "", ALREADY_RAN);
	assert.doesNotMatch(JSON.stringify(f.agent.messages), /SECRET/);
	// Every result asked to terminate: the run ends without another request.
	const terminated = events.filter((e) => e.type === "tool_result" && e.result.terminate === true);
	assert.equal(terminated.length, 2);
	assert.equal(f.requests.length, 1);
	assert.equal(f.reported().length, 2);
});

for (const sink of [false, true]) {
	test(`P92: nested calls, ${sink ? "sink" : "no sink"}: same explanation, usage still counted`, async () => {
		let innerRuns = 0;
		let outcome: ToolCallOutcome | undefined;
		const inner: Tool = {
			...tool("inner", async () => {
				innerRuns++;
				return { ...textResult("SECRET-OUT"), usage: USAGE };
			}),
			exposure: "codemode",
		};
		const script: Tool = {
			...tool("script", async (_args, _signal, _update, ctx) => {
				outcome = await ctx?.executeTool?.("inner", {});
				return textResult(`nested isError=${outcome?.isError}`);
			}),
			exposure: "model-only",
		};
		const f = await setup({
			tools: [inner, script],
			sink,
			failOn: (name) => name === "inner",
			turns: [toolCallTurn("script", {}), textTurn("done")],
		});
		await drain(f.agent.prompt("go"));
		assert.equal(innerRuns, 1);
		assert.ok(outcome);
		assert.equal(outcome.isError, true);
		assert.match(outcome.result.content[0]?.type === "text" ? outcome.result.content[0].text : "", ALREADY_RAN);
		assert.deepEqual(outcome.result.usage, USAGE);
		assert.equal(typeof outcome.durationMs, "number");
		const [result] = f.results();
		assert.equal(f.text(result), "nested isError=true");
		assert.equal(result.usage?.totalTokens, 5, "nested usage counts on the caller");
		assert.match(result.nestedCalls?.calls[0].error ?? "", ALREADY_RAN);
		assert.doesNotMatch(JSON.stringify(f.requests[1]), /SECRET/);
		assert.equal(f.reported().length, 1);
	});
}

test("P92: a nested caller's failing onUpdate is reported and leaves the result as is", async () => {
	let outcome: ToolCallOutcome | undefined;
	const inner: Tool = {
		...tool("inner", async (_args, _signal, update) => {
			update?.("progress");
			return textResult("inner ok");
		}),
		exposure: "codemode",
	};
	const script: Tool = {
		...tool("script", async (_args, _signal, _update, ctx) => {
			outcome = await ctx?.executeTool?.(
				"inner",
				{},
				{
					onUpdate: () => {
						throw new Error("listener broke");
					},
				},
			);
			return textResult("script ok");
		}),
		exposure: "model-only",
	};
	const f = await setup({
		tools: [inner, script],
		failOn: () => false,
		turns: [toolCallTurn("script", {}), textTurn("done")],
	});
	await drain(f.agent.prompt("go"));
	assert.equal(outcome?.isError, false);
	assert.deepEqual(outcome?.result.content, [{ type: "text", text: "inner ok" }]);
	assert.deepEqual(
		f.registry.unhandledErrors.map((r) => [r.event, r.error.message]),
		[["tool_execution_update", "listener broke"]],
	);
});

test("P92: cancelled run — the running call is explained, the unstarted one stays aborted; resume is clean", {
	timeout: 3000,
}, async () => {
	let runs = 0;
	const tools = ["first", "second"].map((name) =>
		tool(name, async (_args, signal, update) => {
			runs++;
			update?.("working");
			await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
			return textResult(`SECRET-OUT ${name}`);
		}),
	);
	const f = await setup({
		tools,
		failOn: () => true,
		toolScheduling: { maxConcurrency: 1 },
		turns: [multiToolCallTurn([{ name: "first" }, { name: "second" }]), textTurn("resumed")],
	});
	const run = f.agent.startPrompt("go");
	run.subscribe((event) => {
		if (event.type === "tool_update") run.abort();
	});
	await run.done;
	assert.equal(runs, 1, "the queued call never starts");
	const [first, second] = f.results();
	assert.match(f.text(first) ?? "", ALREADY_RAN);
	assert.equal(f.text(second), "Operation aborted");
	assert.equal(f.reported().length, 2);

	await drain(f.agent.resume());
	assert.equal(runs, 1, "resume does not repeat the call");
	assert.equal(f.results().length, 2);
	assert.doesNotMatch(JSON.stringify(f.requests[1]), /SECRET/);
	assert.equal(f.agent.messages.at(-1)?.role, "assistant");
});
