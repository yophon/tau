import assert from "node:assert/strict";
import { test } from "node:test";
import type { UiCapability } from "@yophon/tau-host-ext/ui";
import { Agent, type AgentEvent, ExtensionRegistry, type Tool, toolResultText } from "@yophon/tau-kernel";
import { createCodingTools } from "@yophon/tau-tools";
import { childAgents, runSubagent } from "../../ext-subagents/src/index.ts";
import { withCompat } from "../../kernel/test/compat.ts";
import {
	fakePlatform,
	makeSseResponse,
	TestAbortController,
	textTurn,
	toolCallTurn,
} from "../../kernel/test/helpers.ts";
import { createPermissionVoter, votePermission } from "../src/extension.ts";
import type { ApprovalRequest, RiskLevel } from "../src/index.ts";
import { createDefaultPolicy, createToolPermissions } from "../src/index.ts";
import { effectsOf } from "./builtin.ts";
import { withPermissions } from "./with-permissions.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake" };

/** fakePlatform over SSE-encoded turns. */
function scripted(...turns: unknown[][]): ReturnType<typeof fakePlatform> {
	return fakePlatform(turns.map((turn) => makeSseResponse(turn)));
}

function probeTool(name: string, risk?: RiskLevel): { tool: Tool; executions: Record<string, unknown>[] } {
	const executions: Record<string, unknown>[] = [];
	const tool: Tool = {
		name,
		description: "probe tool",
		parameters: {
			type: "object",
			properties: { command: { type: "string" }, path: { type: "string" }, content: { type: "string" } },
			required: name === "bash" ? ["command"] : [],
		},
		effects: risk ? { risk } : effectsOf(name).effects,
		execute: async (args) => {
			executions.push(args);
			return { content: [{ type: "text", text: "executed" }] };
		},
	};
	return { tool, executions };
}

async function drain(agent: Agent, input: string, signal?: TestAbortController["signal"]): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt(input, signal)) events.push(event);
	return events;
}

function toolResultOutputs(events: AgentEvent[]): string[] {
	return events.filter((event) => event.type === "tool_result").map((event) => toolResultText(event.result));
}

function fakeUi(confirmResult: boolean, log: { title: string; message?: string }[] = []): UiCapability {
	return {
		confirm: async (title, message) => {
			log.push({ title, message });
			return confirmResult;
		},
		input: async () => undefined,
		select: async () => undefined,
		notify: () => undefined,
	};
}

test("supervised: approved medium tool executes; the request reaches onApproval", async () => {
	const { tool, executions } = probeTool("bash");
	const requests: ApprovalRequest[] = [];
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform: scripted(toolCallTurn("bash", { command: "npm test" }), textTurn("done")),
				tools: [tool],
				policy: createDefaultPolicy({ mode: "supervised" }),
				onApproval: async (request) => {
					requests.push(request);
					return true;
				},
			}),
		),
	);
	const events = await drain(agent, "run tests");
	assert.equal(executions.length, 1);
	assert.deepEqual(toolResultOutputs(events), ["executed"]);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].toolName, "bash");
	assert.equal(requests[0].risk, "medium");
});

test("supervised: declined approval denies without executing; the loop continues", async () => {
	const { tool, executions } = probeTool("bash");
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform: scripted(toolCallTurn("bash", { command: "npm test" }), textTurn("understood")),
				tools: [tool],
				policy: createDefaultPolicy({ mode: "supervised" }),
				onApproval: async () => false,
			}),
		),
	);
	const events = await drain(agent, "run tests");
	assert.equal(executions.length, 0);
	const outputs = toolResultOutputs(events);
	assert.equal(outputs.length, 1);
	assert.match(outputs[0], /^Denied by policy: approval declined/);
	// The model saw the denial and answered afterwards.
	assert.ok(events.some((event) => event.type === "assistant_message" && events.indexOf(event) > 0));
	const toolResultMessage = agent.messages.find((m) => m.role === "toolResult");
	assert.ok(toolResultMessage && toolResultMessage.role === "toolResult" && toolResultMessage.isError);
});

test("supervised headless: no UI and no onApproval degrades ask to deny (D10)", async () => {
	const { tool, executions } = probeTool("bash");
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform: scripted(toolCallTurn("bash", { command: "npm test" }), textTurn("ok")),
				tools: [tool],
				policy: createDefaultPolicy({ mode: "supervised" }),
			}),
		),
	);
	const events = await drain(agent, "run tests");
	assert.equal(executions.length, 0);
	assert.match(toolResultOutputs(events)[0], /^Denied by policy: approval required .*no approval handler/);
});

test("autonomous: medium runs without approval, high still asks", async () => {
	const { tool, executions } = probeTool("bash");
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform: scripted(
					toolCallTurn("bash", { command: "npm test" }),
					toolCallTurn("bash", { command: "rm -rf /tmp/x" }),
					textTurn("done"),
				),
				tools: [tool],
				// P66: the kernel's default allows everything; this was its old default stance.
				policy: createDefaultPolicy({ mode: "autonomous" }),
			}),
		),
	);
	const events = await drain(agent, "go");
	assert.equal(executions.length, 1); // only the medium command ran
	const outputs = toolResultOutputs(events);
	assert.equal(outputs[0], "executed");
	assert.match(outputs[1], /^Denied by policy: approval required/);
	assert.match(outputs[1], /rm with recursive\/force flags/);
});

test("read-only: mutating tools are denied by the matrix even when registered", async () => {
	const { tool, executions } = probeTool("write");
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform: scripted(toolCallTurn("write", { path: "x.ts", content: "hi" }), textTurn("ok")),
				tools: [tool],
				policy: createDefaultPolicy({ mode: "read-only" }),
			}),
		),
	);
	const events = await drain(agent, "write it");
	assert.equal(executions.length, 0);
	assert.match(toolResultOutputs(events)[0], /^Denied by policy: /);
});

test("createCodingTools read-only mode registers only the reading tools", () => {
	const fs = {
		cwd: "/",
		readTextFile: async () => "",
		writeTextFile: async () => undefined,
		appendFile: async () => undefined,
		listDir: async () => [],
		stat: async () => undefined,
		remove: async () => undefined,
	};
	const shell = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
	// biome-ignore lint/suspicious/noExplicitAny: structural stand-ins for the capability interfaces
	const caps = { fs: fs as any, shell: shell as any };
	assert.deepEqual(
		createCodingTools(caps, { readOnly: true }).map((tool) => tool.name),
		["read", "grep", "find", "ls"],
	);
	assert.deepEqual(
		createCodingTools(caps).map((tool) => tool.name),
		["read", "grep", "find", "ls", "write", "edit", "apply_patch", "bash"],
	);
});

test("invalid arguments fail before the policy and the tool", async () => {
	const { tool, executions } = probeTool("bash");
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform: scripted(toolCallTurn("bash", { timeoutSeconds: "soon" }), textTurn("ok")),
				tools: [tool],
				policy: createDefaultPolicy({ mode: "bypass" }),
			}),
		),
	);
	const events = await drain(agent, "go");
	assert.equal(executions.length, 0);
	const output = toolResultOutputs(events)[0];
	assert.match(output, /^Invalid arguments for bash: /);
	assert.match(output, /missing required property "command"/);
});

test("registerTool risk declaration: low skips supervised approval, high forces autonomous approval", async () => {
	const low = probeTool("mcp_search");
	const high = probeTool("deploy");
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.registerTool({ ...low.tool, effects: { changes: "nothing" } });
			api.registerTool({ ...high.tool, effects: { risk: "high" } });
		},
	]);
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform: scripted(toolCallTurn("mcp_search", {}), toolCallTurn("deploy", {}), textTurn("done")),
				extensions: registry,
				policy: createDefaultPolicy({ mode: "supervised" }),
				// No approval handler: low must still run, high must be denied.
			}),
		),
	);
	const events = await drain(agent, "go");
	assert.equal(low.executions.length, 1);
	assert.equal(high.executions.length, 0);
	const outputs = toolResultOutputs(events);
	assert.equal(outputs[0], "executed");
	assert.match(outputs[1], /^Denied by policy: approval required/);
});

test("default approval handler is ui.confirm; title carries the tool and risk", async () => {
	const { tool, executions } = probeTool("bash");
	const confirms: { title: string; message?: string }[] = [];
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform: scripted(toolCallTurn("bash", { command: "npm test" }), textTurn("done")),
				tools: [tool],
				policy: createDefaultPolicy({ mode: "supervised" }),
				ui: fakeUi(true, confirms),
			}),
		),
	);
	await drain(agent, "go");
	assert.equal(executions.length, 1);
	assert.equal(confirms.length, 1);
	assert.match(confirms[0].title, /Allow bash\?.*medium/);
});

test("abort while waiting for approval cancels the call (not the user's refusal) and ends the run", async () => {
	const { tool, executions } = probeTool("bash");
	const controller = new TestAbortController();
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform: scripted(toolCallTurn("bash", { command: "npm test" })),
				tools: [tool],
				policy: createDefaultPolicy({ mode: "supervised" }),
				onApproval: () =>
					new Promise<boolean>(() => {
						controller.abort(); // never resolves; abort fires instead
					}),
			}),
		),
	);
	const events = await drain(agent, "go", controller.signal);
	assert.equal(executions.length, 0);
	assert.match(toolResultOutputs(events)[0], /^Denied by policy: approval cancelled/);
	assert.equal(events.at(-2)?.type, "agent_end");
});

test("subagents run the policy's mode and approval the host gives them (P75: childExtensions)", async () => {
	const { tool, executions } = probeTool("bash");
	const policy = createDefaultPolicy({ mode: "supervised" });
	const ask = async () => false;
	const options = withCompat(
		await withPermissions({
			config,
			platform: scripted(toolCallTurn("bash", { command: "npm test" }), textTurn("child done")),
			tools: [tool],
			policy,
			onApproval: ask,
		}),
	);
	const agent = new Agent(options);
	// P73: the host builds the child (the kernel no longer spawns); ext-subagents' childAgents derives it.
	const children = childAgents();
	children.attach(agent, options, {
		childExtensions: () => [createToolPermissions({ policy: policy.forChild(), ask })],
	});
	const ctx = agent.extensionContext();
	const result = await runSubagent(ctx, "delegate", { createAgent: children.createAgent });
	assert.equal(executions.length, 0); // denied inside the child too
	assert.equal(result.text, "child done");
	const childToolResult = result.messages.find((m) => m.role === "toolResult");
	assert.ok(childToolResult && childToolResult.role === "toolResult");
	assert.match(childToolResult.content[0].type === "text" ? childToolResult.content[0].text : "", /^Denied by policy/);
});

test("setMode applies to the next tool call (P25; P66: on the policy)", async () => {
	const { tool, executions } = probeTool("bash");
	const requests: ApprovalRequest[] = [];
	const policy = createDefaultPolicy({ mode: "supervised" });
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform: scripted(
					toolCallTurn("bash", { command: "npm test" }),
					textTurn("first"),
					toolCallTurn("bash", { command: "npm test" }),
					textTurn("second"),
				),
				tools: [tool],
				policy,
				onApproval: async (request) => {
					requests.push(request);
					return true;
				},
			}),
		),
	);
	await drain(agent, "run tests");
	assert.equal(requests.length, 1);
	policy.setMode("autonomous");
	assert.equal(policy.mode(), "autonomous");
	await drain(agent, "again");
	// Autonomous runs the medium-risk call without asking.
	assert.equal(requests.length, 1);
	assert.equal(executions.length, 2);
});

test("accept-edits: an edit inside the working directory runs without approval; bash still asks (P26d)", async () => {
	const write = probeTool("write");
	const bash = probeTool("bash");
	const requests: ApprovalRequest[] = [];
	const platform = scripted(
		toolCallTurn("write", { path: "src/a.ts", content: "x" }),
		toolCallTurn("bash", { command: "npm test" }),
		textTurn("done"),
	);
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform,
				tools: [write.tool, bash.tool],
				policy: createDefaultPolicy({ mode: "accept-edits" }),
				capabilities: { platform, fs: { cwd: "/work/proj" } as never },
				onApproval: async (request) => {
					requests.push(request);
					return true;
				},
			}),
		),
	);
	await drain(agent, "edit then test");
	assert.equal(write.executions.length, 1);
	assert.equal(bash.executions.length, 1);
	assert.deepEqual(
		requests.map((request) => request.toolName),
		["bash"],
	);
});

test("tool_call permission (P35): allow skips the approval, ask forces it, read-only still denies", async () => {
	const voter = createPermissionVoter();
	const run = async (mode: "supervised" | "bypass" | "read-only", permission: "allow" | "ask") => {
		const { tool, executions } = probeTool("bash");
		const requests: ApprovalRequest[] = [];
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.on("tool_call", (event) => voter.vote(event, permission));
			},
		]);
		const agent = new Agent(
			withCompat(
				await withPermissions({
					allowVotesFrom: voter,
					config,
					platform: scripted(toolCallTurn("bash", { command: "npm test" }), textTurn("done")),
					tools: [tool],
					extensions: registry,
					policy: createDefaultPolicy({ mode: mode }),
					onApproval: async (request) => {
						requests.push(request);
						return false;
					},
				}),
			),
		);
		const events = await drain(agent, "go");
		return { executions: executions.length, asked: requests.length, output: toolResultOutputs(events)[0] };
	};
	assert.deepEqual(await run("supervised", "allow"), { executions: 1, asked: 0, output: "executed" });
	const forced = await run("bypass", "ask");
	assert.equal(forced.asked, 1);
	assert.equal(forced.executions, 0);
	const readOnly = await run("read-only", "allow");
	assert.equal(readOnly.executions, 0);
	assert.match(readOnly.output, /^Denied by policy/);
});

test("tool_call permission (P35): ask from one handler beats allow from another", async () => {
	const { tool, executions } = probeTool("bash");
	let asked = 0;
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("tool_call", (event) => votePermission(event, "allow"));
			api.on("tool_call", (event) => votePermission(event, "ask"));
		},
	]);
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform: scripted(toolCallTurn("bash", { command: "ls" }), textTurn("done")),
				tools: [tool],
				extensions: registry,
				policy: createDefaultPolicy({ mode: "supervised" }),
				onApproval: async () => {
					asked++;
					return true;
				},
			}),
		),
	);
	await drain(agent, "go");
	assert.equal(asked, 1);
	assert.equal(executions.length, 1);
});

test("P125: an abort reaches ctx.ui.confirm, so the host can close the question", async () => {
	const { tool } = probeTool("bash");
	const controller = new TestAbortController();
	let closed = false;
	const agent = new Agent(
		withCompat(
			await withPermissions({
				config,
				platform: scripted(toolCallTurn("bash", { command: "npm test" })),
				tools: [tool],
				policy: createDefaultPolicy({ mode: "supervised" }),
				ui: {
					...fakeUi(true),
					confirm: (_title, _message, dialog) =>
						new Promise((resolve) => {
							dialog?.signal?.addEventListener("abort", () => {
								closed = true;
								resolve(false);
							});
							controller.abort();
						}),
				},
			}),
		),
	);
	await drain(agent, "go", controller.signal);
	assert.equal(closed, true);
});
