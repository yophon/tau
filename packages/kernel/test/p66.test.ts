// P66 (D66): the kernel keeps the policy seam and the approval channel; modes live in
// @yophon/tau-permissions. Without a policy every call runs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, type AgentEvent } from "../src/agent.ts";
import type { ToolPolicy } from "../src/policy.ts";
import { type Tool, toolResultText } from "../src/tools.ts";
import { runSubagent } from "./child.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "./helpers.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake" };

function probe(name: string, risk?: Tool["risk"]): { tool: Tool; runs: number[] } {
	const runs: number[] = [];
	return {
		runs,
		tool: {
			name,
			description: name,
			parameters: { type: "object", properties: {} },
			...(risk ? { risk } : {}),
			execute: async () => {
				runs.push(1);
				return { content: [{ type: "text", text: "ran" }] };
			},
		},
	};
}

function scripted(...turns: unknown[][]) {
	return fakePlatform(turns.map((turn) => makeSseResponse(turn)));
}

async function drain(agent: Agent, input: string): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt(input)) events.push(event);
	return events;
}

const results = (events: AgentEvent[]) =>
	events.flatMap((event) => (event.type === "tool_result" ? [toolResultText(event.result)] : []));

describe("P66 the policy seam", () => {
	it("without a policy every call runs, high risk included, and nothing asks", async () => {
		const { tool, runs } = probe("bash", "high");
		let asked = 0;
		const agent = new Agent(
			withCompat({
				config,
				platform: scripted(toolCallTurn("bash", { command: "rm -rf /" }), textTurn("done")),
				tools: [tool],
				onApproval: async () => {
					asked++;
					return false;
				},
			}),
		);
		await drain(agent, "go");
		assert.equal(runs.length, 1);
		assert.equal(asked, 0);
	});

	it("denial texts use the decision's riskText, else the risk alone", async () => {
		const run = async (policy: ToolPolicy) => {
			const agent = new Agent(
				withCompat({
					config,
					platform: scripted(toolCallTurn("t", {}), textTurn("done")),
					tools: [probe("t").tool],
					policy,
				}),
			);
			return results(await drain(agent, "go"))[0];
		};
		assert.equal(
			await run({ assess: () => ({ risk: "medium", action: "deny" }) }),
			"Denied by policy: medium-risk tool call",
		);
		assert.equal(
			await run({
				assess: () => ({ risk: "high", action: "deny", riskText: "high-risk tool call in somewhere mode" }),
			}),
			"Denied by policy: high-risk tool call in somewhere mode",
		);
	});

	it("deniesAsks turns every ask into a denial without asking; allows still run", async () => {
		const ask = probe("ask");
		const ok = probe("ok");
		let asked = 0;
		const agent = new Agent(
			withCompat({
				config,
				platform: scripted(toolCallTurn("ask", {}), toolCallTurn("ok", {}), textTurn("done")),
				tools: [ask.tool, ok.tool],
				policy: {
					assess: (call) => ({ risk: "medium", action: call.toolName === "ask" ? "ask" : "allow" }),
					deniesAsks: () => "nobody may be asked",
				},
				onApproval: async () => {
					asked++;
					return true;
				},
			}),
		);
		const texts = results(await drain(agent, "go"));
		assert.equal(asked, 0);
		assert.equal(ask.runs.length, 0);
		assert.equal(ok.runs.length, 1);
		assert.equal(texts[0], "Denied by policy: approval required (medium-risk tool call), and nobody may be asked");
	});

	it("a child runs under forChild() of the parent's policy, or under AgentSpawnOptions.policy", async () => {
		const seen: string[] = [];
		const named = (name: string, children: { forChild?: () => ToolPolicy } = {}): ToolPolicy => ({
			assess: () => {
				seen.push(name);
				return { risk: "low", action: "allow" };
			},
			...children,
		});
		const spawnWith = async (policy: ToolPolicy, narrow?: (parent: ToolPolicy) => ToolPolicy) => {
			seen.length = 0;
			const agent = new Agent(
				withCompat({
					config,
					platform: scripted(toolCallTurn("t", {}), textTurn("child done")),
					tools: [probe("t").tool],
					policy,
				}),
			);
			const ctx = agent.extensionContext();
			assert.ok(ctx.spawnAgent);
			await runSubagent(ctx, "delegate", narrow ? { policy: narrow } : undefined);
			return [...seen];
		};
		assert.deepEqual(await spawnWith(named("parent")), ["parent"], "no forChild: the child shares the parent's");
		assert.deepEqual(await spawnWith(named("parent", { forChild: () => named("snapshot") })), ["snapshot"]);
		let parentSeen: ToolPolicy | undefined;
		const parent = named("parent", { forChild: () => named("snapshot") });
		const narrowed = await spawnWith(parent, (given) => {
			parentSeen = given;
			return named("narrowed");
		});
		assert.deepEqual(narrowed, ["narrowed"]);
		assert.equal(parentSeen, parent, "the spawn's policy function gets the parent's policy");
	});
});
