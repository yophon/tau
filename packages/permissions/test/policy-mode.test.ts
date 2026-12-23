// P66 (D66): the mode lives on the permission policy; children get snapshots; foreign
// parent policies keep their say under an agent definition's mode.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, type Tool, toolResultText } from "@yophon/tau-kernel";
import { childAgents, runSubagent } from "../../ext-subagents/src/index.ts";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import type { PermissionRule, PolicyDecision, ToolPolicy, ToolPolicyCall } from "../src/index.ts";
import {
	childPolicy,
	createDefaultPolicy,
	createToolPermissions,
	isPermissionPolicy,
	parsePermissionRule,
} from "../src/index.ts";
import { effectsOf } from "./builtin.ts";
import { withPermissions } from "./with-permissions.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake" };
const write: ToolPolicyCall = {
	toolName: "write",
	...effectsOf("write"),
	args: { path: "src/a.ts", content: "x" },
	cwd: "/work",
};
const bash: ToolPolicyCall = { toolName: "bash", ...effectsOf("bash"), args: { command: "npm test" } };

describe("P66 the permission policy holds its mode", () => {
	it("starts in supervised, setMode applies to the next assess, a one-off mode does not stick", () => {
		const policy = createDefaultPolicy();
		assert.equal(policy.mode(), "supervised");
		assert.equal(policy.assess(bash).action, "ask");
		assert.equal(policy.assess(bash, "autonomous").action, "allow");
		assert.equal(policy.mode(), "supervised");
		policy.setMode("autonomous");
		assert.equal(policy.assess(bash).action, "allow");
		assert.ok(isPermissionPolicy(policy));
		assert.ok(!isPermissionPolicy({ assess: () => ({ risk: "low", action: "allow" }) }));
	});

	it("names the mode in riskText and refuses asks only in ci", () => {
		const policy = createDefaultPolicy({ mode: "ci" });
		assert.equal(policy.assess(bash).riskText, "medium-risk tool call in ci mode");
		assert.equal(policy.deniesAsks(), "ci mode never asks");
		policy.setMode("supervised");
		assert.equal(policy.deniesAsks(), undefined);
	});

	it("forChild: the stricter mode, fixed at that moment; same rules and onDecision", () => {
		const decided: string[] = [];
		const parent = createDefaultPolicy({
			mode: "supervised",
			onDecision: (call, decision) => decided.push(`${call.toolName}:${decision.action}`),
		});
		const same = parent.forChild();
		const readOnly = parent.forChild("read-only");
		const looser = parent.forChild("bypass");
		assert.equal(same.mode(), "supervised");
		assert.equal(readOnly.mode(), "read-only");
		assert.equal(looser.mode(), "supervised", "a child is never more permissive");
		parent.setMode("bypass");
		assert.equal(same.mode(), "supervised", "a later switch does not reach a running child");
		same.assess(write);
		assert.deepEqual(decided, ["write:ask"]);
	});

	it("childPolicy over a foreign parent takes the stricter of the two decisions", () => {
		const verdicts: PolicyDecision[] = [];
		const foreign: ToolPolicy = {
			assess: (call) => {
				const decision: PolicyDecision = { risk: "low", action: call.toolName === "bash" ? "deny" : "allow" };
				verdicts.push(decision);
				return decision;
			},
		};
		const child = childPolicy(foreign, "read-only");
		assert.equal(child.assess(write).action, "deny", "read-only denies the write the parent allows");
		assert.equal(child.assess(bash).action, "deny", "the parent's own deny stands");
		assert.equal(child.assess({ toolName: "read", ...effectsOf("read"), args: { path: "a" } }).action, "allow");
		assert.equal(verdicts.length, 3, "the parent decided every call");
		assert.ok(isPermissionPolicy(childPolicy(createDefaultPolicy(), "ci")));
	});

	it("childPolicy: a foreign parent's child in ci never asks", () => {
		const child = childPolicy({ assess: () => ({ risk: "low", action: "allow" }) }, "ci");
		assert.equal(child.assess(bash).action, "ask");
		assert.equal(child.deniesAsks?.(), "ci mode never asks");
	});

	it("childPolicy without a mode is the parent's own child policy, or the parent", () => {
		const snapshot: ToolPolicy = { assess: () => ({ risk: "low", action: "deny" }) };
		const plain: ToolPolicy = { assess: () => ({ risk: "low", action: "allow" }) };
		assert.equal(childPolicy(plain), plain);
		assert.equal(childPolicy({ ...plain, forChild: () => snapshot }), snapshot);
	});

	it("a permission policy wrapped by the host keeps its rules in a child", () => {
		const parsed = parsePermissionRule("Bash(npm test)", "allow") as { rule: PermissionRule };
		const base = createDefaultPolicy({ rules: () => ({ allow: [parsed.rule], ask: [], deny: [] }) });
		const child = childPolicy({ ...base }, "supervised");
		assert.equal(child.assess(bash).action, "allow", "the allow rule still decides");
		assert.equal(childPolicy({ ...base }, "read-only").assess(write).action, "deny");
	});
});

describe("P66 a subagent's mode through AgentSpawnOptions.policy", () => {
	function writeProbe(): { tool: Tool; runs: number[] } {
		const runs: number[] = [];
		return {
			runs,
			tool: {
				name: "write",
				description: "write",
				parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
				execute: async () => {
					runs.push(1);
					return { content: [{ type: "text", text: "written" }] };
				},
			},
		};
	}

	async function child(parentMode: "supervised" | "read-only", definition: "read-only" | "autonomous") {
		const { tool, runs } = writeProbe();
		let asked = 0;
		const parentPolicy = createDefaultPolicy({ mode: parentMode });
		const ask = async () => {
			asked++;
			return true;
		};
		const options = withCompat(
			await withPermissions({
				config,
				platform: fakePlatform([
					makeSseResponse(toolCallTurn("write", { path: "a.ts", content: "x" })),
					makeSseResponse(textTurn("child done")),
				]),
				tools: [tool],
				policy: parentPolicy,
				onApproval: ask,
			}),
		);
		const agent = new Agent(options);
		// P73: the host builds the child (the kernel no longer spawns); ext-subagents' childAgents derives it.
		const children = childAgents();
		// P75: the host gives each child its permissions, narrowed to the definition's mode (as the CLI does).
		children.attach(agent, options, {
			childExtensions: (request) => [
				createToolPermissions({
					policy: request.mode !== undefined ? childPolicy(parentPolicy, request.mode) : parentPolicy,
					ask,
				}),
			],
		});
		const ctx = agent.extensionContext();
		const result = await runSubagent(ctx, "delegate", {
			createAgent: children.createAgent,
			mode: definition,
		});
		const toolResult = result.messages.find((message) => message.role === "toolResult");
		const text = toolResult && toolResult.role === "toolResult" ? toolResultText(toolResult) : "";
		return { runs: runs.length, asked, text };
	}

	it("a read-only definition under a supervised parent denies the write without asking", async () => {
		const outcome = await child("supervised", "read-only");
		assert.equal(outcome.runs, 0);
		assert.equal(outcome.asked, 0);
		assert.match(outcome.text, /^Denied by policy: medium-risk tool call in read-only mode/);
	});

	it("an autonomous definition under a read-only parent stays read-only", async () => {
		const outcome = await child("read-only", "autonomous");
		assert.equal(outcome.runs, 0);
		assert.match(outcome.text, /in read-only mode/);
	});
});
