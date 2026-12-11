// P75 (D75): the kernel has no permission or approval concept. The tool preflight keeps the
// generic hooks: tool_call (block, rewrite) and before_tool_execution — after the rewrites, the
// abort check and validation, before tool_execution_start, inside the preflight lock; a block's
// reason is the call's error result as it is. Without handlers every call runs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, type AgentEvent } from "../src/agent.ts";
import { type BeforeToolExecutionEvent, type Extension, ExtensionRegistry } from "../src/extensions.ts";
import { type Tool, toolResultText } from "../src/tools.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "./helpers.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake" };

function probe(name: string, runs: string[], options: Partial<Tool> = {}): Tool {
	return {
		name,
		description: name,
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		execute: async (args) => {
			runs.push(`${name}:${JSON.stringify(args)}`);
			return { content: [{ type: "text", text: `${name} ran` }] };
		},
		...options,
	};
}

async function agentWith(extensions: Extension[], turns: unknown[][], tools: Tool[] = []): Promise<Agent> {
	return new Agent(
		withCompat({
			config,
			platform: fakePlatform(turns.map((turn) => makeSseResponse(turn))),
			tools,
			...(extensions.length > 0 ? { extensions: await ExtensionRegistry.load(extensions) } : {}),
		}),
	);
}

async function drain(agent: Agent): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt("go")) events.push(event);
	return events;
}

const results = (events: AgentEvent[]) =>
	events.flatMap((event) => (event.type === "tool_result" ? [toolResultText(event.result)] : []));

describe("P75 before_tool_execution", () => {
	it("without handlers every call runs (no policy, no approval in the kernel)", async () => {
		const runs: string[] = [];
		const agent = await agentWith([], [toolCallTurn("bash", { path: "/" }), textTurn("done")], [probe("bash", runs)]);
		await drain(agent);
		assert.deepEqual(runs, ['bash:{"path":"/"}']);
	});

	it("fires after tool_call rewrites and validation, before tool_execution_start, with the final input", async () => {
		const runs: string[] = [];
		const order: string[] = [];
		let seen: BeforeToolExecutionEvent | undefined;
		let callEvent: unknown;
		const agent = await agentWith(
			[
				(api) => {
					api.on("tool_call", (event) => {
						order.push("tool_call");
						callEvent = event;
						event.input.path = "rewritten";
						return undefined;
					});
					api.on("before_tool_execution", (event) => {
						order.push("before_tool_execution");
						seen = event;
						return undefined;
					});
					api.on("tool_execution_start", () => {
						order.push("tool_execution_start");
					});
				},
			],
			[toolCallTurn("write", { path: "original" }), textTurn("done")],
			[probe("write", runs)],
		);
		await drain(agent);
		assert.deepEqual(order, ["tool_call", "before_tool_execution", "tool_execution_start"]);
		assert.deepEqual(seen?.input, { path: "rewritten" });
		assert.equal(seen?.call, callEvent, "the tool_call event its handlers saw, the same object");
		assert.equal(seen?.tool.name, "write");
		assert.equal(seen?.toolCallId, "call_1");
		assert.equal(seen?.parentToolCallId, undefined);
		assert.deepEqual(runs, ['write:{"path":"rewritten"}']);
	});

	it("never sees invalid arguments or tool_call blocks", async () => {
		let fired = 0;
		const agent = await agentWith(
			[
				(api) => {
					api.on("tool_call", (event) => (event.toolName === "blocked" ? { block: true, reason: "no" } : undefined));
					api.on("before_tool_execution", () => {
						fired++;
						return undefined;
					});
				},
			],
			[toolCallTurn("invalid", {}), toolCallTurn("blocked", { path: "x" }), textTurn("done")],
			[probe("invalid", []), probe("blocked", [])],
		);
		const texts = results(await drain(agent));
		assert.equal(fired, 0);
		assert.match(texts[0] ?? "", /path/);
		assert.equal(texts[1], "Tool call blocked: no");
	});

	it("a block's reason is the error result as it is: no execution events, no terminate", async () => {
		const runs: string[] = [];
		const events: string[] = [];
		const agent = await agentWith(
			[
				(api) => {
					api.on("before_tool_execution", () => ({ block: true, reason: "Denied by someone: because" }));
					api.on("tool_execution_start", () => {
						events.push("start");
					});
					api.on("tool_execution_end", () => {
						events.push("end");
					});
				},
			],
			[toolCallTurn("write", { path: "a" }), textTurn("after")],
			[probe("write", runs)],
		);
		const all = await drain(agent);
		assert.deepEqual(results(all), ["Denied by someone: because"]);
		assert.deepEqual(runs, []);
		assert.deepEqual(events, []);
		const last = agent.messages.at(-1);
		assert.equal(last?.role, "assistant", "the run went on to the next request");
	});

	it("the first block wins, later handlers do not run", async () => {
		const calls: string[] = [];
		const agent = await agentWith(
			[
				(api) => {
					api.on("before_tool_execution", () => {
						calls.push("first");
						return { block: true, reason: "first" };
					});
				},
				(api) => {
					api.on("before_tool_execution", () => {
						calls.push("second");
						return { block: true, reason: "second" };
					});
				},
			],
			[toolCallTurn("write", { path: "a" }), textTurn("after")],
			[probe("write", [])],
		);
		assert.deepEqual(results(await drain(agent)), ["first"]);
		assert.deepEqual(calls, ["first"]);
	});

	it("nested calls carry parentToolCallId; their handlers run one at a time (preflight lock)", async () => {
		const parents: (string | undefined)[] = [];
		let open = 0;
		let maxOpen = 0;
		const agent = await agentWith(
			[
				(api) => {
					api.registerTool(probe("inner", [], { exposure: "codemode" }));
					api.registerTool({
						name: "script",
						description: "runs inner three times at once",
						parameters: { type: "object", properties: {} },
						execute: async (_args, _signal, _onUpdate, ctx) => {
							const outcomes = await Promise.all(
								[1, 2, 3].map((n) => ctx?.executeTool?.("inner", { path: String(n) })),
							);
							return { content: [{ type: "text", text: outcomes.map((o) => o?.isError).join(",") }] };
						},
					});
					api.on("before_tool_execution", async (event) => {
						parents.push(event.parentToolCallId);
						open++;
						maxOpen = Math.max(maxOpen, open);
						await new Promise((resolve) => setTimeout(resolve, 5));
						open--;
						return undefined;
					});
				},
			],
			[toolCallTurn("script", {}), textTurn("done")],
		);
		const texts = results(await drain(agent));
		assert.deepEqual(parents, [undefined, "call_1", "call_1", "call_1"]);
		assert.equal(maxOpen, 1);
		assert.equal(texts[0], "false,false,false");
	});
});
