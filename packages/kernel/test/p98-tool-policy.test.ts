// P98: tool preflight failures and fixed arguments. A tool_call rewrite or a before_tool_execution
// guard that throws, rejects or returns something invalid fails only its own call — never runs it,
// never fails the batch or the run — sequential, parallel and nested alike, with or without an error
// sink. Arguments are fixed after validation: guards, events and the tool all read the same value.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentEvent,
	type Extension,
	type ExtensionContext,
	ExtensionRegistry,
	type Tool,
	type ToolCallOutcome,
	type ToolResultMessage,
	textResult,
} from "../src/index.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, multiToolCallTurn, textTurn, toolCallTurn } from "./helpers.ts";

function tool(name: string, execute: Tool["execute"], properties: Record<string, unknown> = {}): Tool {
	return { name, description: name, parameters: { type: "object", properties }, execute };
}

async function setup(options: {
	tools: Tool[];
	turns: unknown[][];
	hooks: Extension;
	mode?: "parallel" | "sequential";
	sink?: boolean;
}) {
	const registry = await ExtensionRegistry.load([
		(api) => {
			for (const t of options.tools) api.registerTool(t);
		},
		options.hooks,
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
		}),
	);
	const results = () => agent.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
	const text = (m: ToolResultMessage | undefined) => m?.content.map((c) => (c.type === "text" ? c.text : "")).join("");
	const reported = () => (options.sink ? sunk : registry.unhandledErrors).map((f) => f.event);
	return { agent, registry, requests, results, text, reported };
}

async function drain(events: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
	const all: AgentEvent[] = [];
	for await (const event of events) all.push(event);
	return all;
}

/** Each way a preflight hook can fail on the call to `first`. */
const FAILURES: { name: string; event: string; result: RegExp; hooks: Extension }[] = [
	{
		name: "tool_call throws",
		event: "tool_call",
		result: /^Tool call blocked: a tool_call handler failed \(rewrite broke\)$/,
		hooks: (api) =>
			void api.on("tool_call", (event) => {
				if (event.toolName === "first") throw new Error("rewrite broke");
				return undefined;
			}),
	},
	{
		name: "tool_call rejects",
		event: "tool_call",
		result: /^Tool call blocked: a tool_call handler failed \(rewrite rejected\)$/,
		hooks: (api) =>
			void api.on("tool_call", async (event) => {
				if (event.toolName === "first") throw new Error("rewrite rejected");
				return undefined;
			}),
	},
	{
		name: "tool_call returns an invalid verdict",
		event: "tool_call",
		result: /a tool_call handler failed \(A tool_call handler returned an invalid result\)/,
		hooks: (api) =>
			void api.on("tool_call", ((event: { toolName: string }) =>
				event.toolName === "first" ? { block: "no" } : undefined) as never),
	},
	{
		name: "tool_call replaces the arguments with null",
		event: "tool_call",
		result: /^Tool call blocked: a tool_call handler replaced the arguments with null$/,
		hooks: (api) =>
			void api.on("tool_call", (event) => {
				if (event.toolName === "first") (event as { input: unknown }).input = null;
				return undefined;
			}),
	},
	{
		name: "before_tool_execution throws",
		event: "before_tool_execution",
		result: /^Tool call blocked: a before_tool_execution handler failed \(guard broke\)$/,
		hooks: (api) =>
			void api.on("before_tool_execution", (event) => {
				if (event.toolName === "first") throw new Error("guard broke");
				return undefined;
			}),
	},
	{
		name: "before_tool_execution rejects",
		event: "before_tool_execution",
		result: /a before_tool_execution handler failed \(guard rejected\)/,
		hooks: (api) =>
			void api.on("before_tool_execution", async (event) => {
				if (event.toolName === "first") throw new Error("guard rejected");
				return undefined;
			}),
	},
	{
		name: "before_tool_execution returns an invalid verdict",
		event: "before_tool_execution",
		result: /A before_tool_execution handler returned an invalid result/,
		hooks: (api) =>
			void api.on("before_tool_execution", ((event: { toolName: string }) =>
				event.toolName === "first" ? "allow" : undefined) as never),
	},
];

for (const mode of ["sequential", "parallel"] as const) {
	for (const sink of [false, true]) {
		for (const failure of FAILURES) {
			test(`P98: ${mode}, ${sink ? "sink" : "no sink"}: ${failure.name} fails only that call`, async () => {
				const ran: string[] = [];
				const tools = ["first", "second"].map((name) =>
					tool(name, async () => {
						ran.push(name);
						return textResult(`${name} ok`);
					}),
				);
				const f = await setup({
					tools,
					mode,
					sink,
					hooks: failure.hooks,
					turns: [multiToolCallTurn([{ name: "first" }, { name: "second" }]), textTurn("done")],
				});
				const events = await drain(f.agent.prompt("go"));
				assert.ok(events.some((e) => e.type === "agent_end"));
				assert.deepEqual(ran, ["second"], "the failed call never runs");
				const [first, second] = f.results();
				assert.equal(first.isError, true);
				assert.match(f.text(first) ?? "", failure.result);
				assert.equal(f.text(second), "second ok");
				assert.equal(f.requests.length, 2, "the run goes on");
				assert.deepEqual(f.reported(), [failure.event]);
			});
		}
	}
}

test("P98: a block without a reason still blocks", async () => {
	let ran = false;
	const f = await setup({
		tools: [
			tool("first", async () => {
				ran = true;
				return textResult("ok");
			}),
		],
		hooks: (api) => void api.on("before_tool_execution", (() => ({ block: true })) as never),
		turns: [toolCallTurn("first", {}), textTurn("done")],
	});
	await drain(f.agent.prompt("go"));
	assert.equal(ran, false);
	assert.equal(f.text(f.results()[0]), "Tool call blocked by extension");
});

test("P98: arguments are fixed after validation — guards, events and the tool read one value", async () => {
	let executed: Record<string, unknown> | undefined;
	let held: { path: { file: string } } | undefined;
	const seen: string[] = [];
	const f = await setup({
		tools: [
			tool(
				"write",
				async (args) => {
					executed = structuredClone(args);
					// The tool's own copy: editing it changes nothing the hooks saw.
					(args.path as { file: string }).file = "tool-edit";
					return textResult("ok");
				},
				{ path: { type: "object" } },
			),
		],
		hooks: (api) => {
			api.on("tool_call", (event) => {
				event.input.path = { file: "rewritten" };
				held = event.input as typeof held;
				return undefined;
			});
			api.on("before_tool_execution", (event) => {
				assert.ok(Object.isFrozen(event.input));
				assert.ok(Object.isFrozen(event.input.path));
				// A tool_call handler that kept a reference cannot change what runs.
				if (held) held.path.file = "late-edit";
				seen.push(`guard:${(event.input.path as { file: string }).file}`);
				return undefined;
			});
			api.on("tool_execution_start", (event) => {
				seen.push(`start:${(event.args.path as { file: string }).file}`);
			});
			api.on("tool_result", (event) => {
				seen.push(`result:${(event.input.path as { file: string }).file}`);
				return undefined;
			});
		},
		turns: [toolCallTurn("write", { path: { file: "original" } }), textTurn("done")],
	});
	await drain(f.agent.prompt("go"));
	assert.deepEqual(executed, { path: { file: "rewritten" } });
	assert.deepEqual(seen, ["guard:rewritten", "start:rewritten", "result:rewritten"]);
	// The logged assistant message keeps what the model sent.
	assert.match(JSON.stringify(f.agent.messages), /original/);
});

test("P98: a guard that edits the fixed arguments fails its call", async () => {
	let ran = false;
	const f = await setup({
		tools: [
			tool(
				"write",
				async () => {
					ran = true;
					return textResult("ok");
				},
				{ file: { type: "string" } },
			),
		],
		hooks: (api) =>
			void api.on("before_tool_execution", (event) => {
				(event.input as Record<string, unknown>).file = "elsewhere";
				return undefined;
			}),
		turns: [toolCallTurn("write", { file: "a" }), textTurn("done")],
	});
	await drain(f.agent.prompt("go"));
	assert.equal(ran, false);
	assert.match(f.text(f.results()[0]) ?? "", /^Tool call blocked: a before_tool_execution handler failed/);
});

test("P98: an abort while a guard waited is re-checked before the call starts", async () => {
	let ran = false;
	const f = await setup({
		tools: [
			tool("first", async () => {
				ran = true;
				return textResult("ok");
			}),
		],
		hooks: (api) =>
			void api.on("before_tool_execution", (_event, ctx: ExtensionContext) => {
				ctx.abort?.();
				return undefined;
			}),
		turns: [toolCallTurn("first", {}), textTurn("done")],
	});
	await drain(f.agent.prompt("go"));
	assert.equal(ran, false);
	assert.equal(f.text(f.results()[0]), "Operation aborted");
});

for (const sink of [false, true]) {
	test(`P98: nested calls, ${sink ? "sink" : "no sink"}: a failing guard fails the nested call only`, async () => {
		let innerRuns = 0;
		let outcome: ToolCallOutcome | undefined;
		const inner: Tool = {
			...tool("inner", async () => {
				innerRuns++;
				return textResult("inner ok");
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
			hooks: (api) =>
				void api.on("before_tool_execution", (event) => {
					if (event.parentToolCallId !== undefined) throw new Error("nested guard broke");
					return undefined;
				}),
			turns: [toolCallTurn("script", {}), textTurn("done")],
		});
		await drain(f.agent.prompt("go"));
		assert.equal(innerRuns, 0);
		assert.equal(outcome?.isError, true);
		assert.equal(f.text(f.results()[0]), "nested isError=true");
		assert.deepEqual(f.reported(), ["before_tool_execution"]);
	});
}

for (const sink of [false, true]) {
	test(`P98: ${sink ? "sink" : "no sink"}: failing execution notifications leave the result as is`, async () => {
		const f = await setup({
			tools: [tool("first", async () => textResult("first ok"))],
			sink,
			hooks: (api) => {
				api.on("tool_execution_start", () => {
					throw new Error("start observer broke");
				});
				api.on("tool_execution_end", async () => {
					throw new Error("end observer broke");
				});
			},
			turns: [toolCallTurn("first", {}), textTurn("done")],
		});
		await drain(f.agent.prompt("go"));
		assert.equal(f.text(f.results()[0]), "first ok");
		assert.deepEqual(f.reported(), ["tool_execution_start", "tool_execution_end"]);
	});
}
