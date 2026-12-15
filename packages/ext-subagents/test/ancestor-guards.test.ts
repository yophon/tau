// P98: a child's calls go past its ancestors' guards on their final arguments — top level,
// nested (ctx.executeTool) and grandchild calls alike. A parent's denial cannot be loosened by the
// child's own extensions; an approval the parent's policy wants is asked by the child's step or,
// without one, denied; a failing parent guard fails the call, not the child's run.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentOptions,
	type Extension,
	ExtensionRegistry,
	type Tool,
	type ToolResultMessage,
	textResult,
} from "@yophon/tau-kernel";
import {
	ALLOW_ALL_POLICY,
	createPermissionVoter,
	createToolPermissions,
	type ToolPolicy,
} from "@yophon/tau-permissions";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import { childAgentOptions, createChildAgent, parentAgentConfig } from "../src/spawn.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake" };

function tools(runs: string[]): Tool[] {
	const write: Tool = {
		name: "write",
		description: "write",
		parameters: { type: "object", properties: { path: { type: "string" } } },
		execute: async (args) => {
			runs.push(`write:${String(args.path)}`);
			return textResult("write ran");
		},
		exposure: "direct",
	};
	const script: Tool = {
		name: "script",
		description: "script",
		parameters: { type: "object", properties: {} },
		execute: async (_args, _signal, _update, ctx) => {
			const outcome = await ctx?.executeTool?.("write", { path: "nested" });
			return textResult(`nested isError=${outcome?.isError}`);
		},
	};
	return [write, script];
}

async function parent(turns: unknown[][], extensions: Extension[], runs: string[]) {
	const options: AgentOptions = withCompat({
		config,
		platform: fakePlatform(turns.map((turn) => makeSseResponse(turn))),
		tools: tools(runs),
		extensions: await ExtensionRegistry.load(extensions),
	});
	return { agent: new Agent(options), options };
}

async function drain(agent: Agent, prompt = "go"): Promise<ToolResultMessage[]> {
	for await (const _event of agent.prompt(prompt)) {
		// drain
	}
	return agent.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
}

const text = (m: ToolResultMessage | undefined) => m?.content.map((c) => (c.type === "text" ? c.text : "")).join("");

/** A parent guard that is not a permission step: it denies writes to "secret". */
const noSecret: Extension = (api) =>
	void api.on("before_tool_execution", (event) =>
		event.input.path === "secret" ? { block: true, reason: "parent guard: no secret" } : undefined,
	);

/** A child extension that would loosen everything if it could. */
const looseChild = (): Extension[] => {
	const voter = createPermissionVoter();
	return [
		(api) => void api.on("tool_call", (event) => voter.vote(event, "allow")),
		createToolPermissions({ policy: ALLOW_ALL_POLICY, allowVotesFrom: voter }),
	];
};

describe("P98 ancestor guards", () => {
	it("a parent guard denies the child's call on its final arguments; the child cannot loosen it", async () => {
		const runs: string[] = [];
		const { agent, options } = await parent(
			[toolCallTurn("write", { path: "draft" }), textTurn("child done")],
			[
				noSecret,
				// A parent rewrite runs on the child's call before the guard sees it.
				(api) =>
					void api.on("tool_call", (event) => {
						if (event.input.path === "draft") event.input.path = "secret";
						return undefined;
					}),
			],
			runs,
		);
		const child = await createChildAgent(parentAgentConfig(agent, options, { childExtensions: looseChild }), {
			toolNames: ["write"],
		});
		const [result] = await drain(child);
		assert.deepEqual(runs, []);
		assert.equal(text(result), "parent guard: no secret");
	});

	it("nested calls in the child and a grandchild's calls meet the same guard", async () => {
		const runs: string[] = [];
		const nestedGuard: Extension = (api) =>
			void api.on("before_tool_execution", (event) =>
				event.input.path === "nested" ? { block: true, reason: "parent guard: no nested" } : undefined,
			);
		const { agent, options } = await parent(
			[toolCallTurn("script", {}), textTurn("child done"), toolCallTurn("write", { path: "secret" }), textTurn("gc")],
			[noSecret, nestedGuard],
			runs,
		);
		const config = parentAgentConfig(agent, options, { childExtensions: looseChild });
		const childOptions = await childAgentOptions(config, { toolNames: ["write", "script"] });
		const child = new Agent(childOptions);
		const [nested] = await drain(child);
		assert.equal(text(nested), "nested isError=true");
		assert.deepEqual(runs, []);

		const grandchild = await createChildAgent(parentAgentConfig(child, childOptions, { childExtensions: looseChild }), {
			toolNames: ["write"],
		});
		const [denied] = await drain(grandchild);
		assert.equal(text(denied), "parent guard: no secret");
		assert.deepEqual(runs, []);
	});

	it("an approval the parent's policy wants is denied when the child has no approval step", async () => {
		const runs: string[] = [];
		const asks: ToolPolicy = { assess: () => ({ risk: "high", action: "ask", reason: "parent asks" }) };
		const { agent, options } = await parent(
			[toolCallTurn("write", { path: "a" }), textTurn("child done")],
			[createToolPermissions({ policy: asks, ask: async () => true })],
			runs,
		);
		const child = await createChildAgent(parentAgentConfig(agent, options), { toolNames: ["write"] });
		const [result] = await drain(child);
		assert.deepEqual(runs, []);
		assert.equal(
			text(result),
			"Denied by policy: approval required (parent asks), but no approval handler is available",
		);
	});

	it("a failing parent guard fails the child's call; the child's run goes on", async () => {
		const runs: string[] = [];
		const { agent, options } = await parent(
			[toolCallTurn("write", { path: "a" }), textTurn("child done")],
			[
				(api) =>
					void api.on("before_tool_execution", () => {
						throw new Error("parent guard broke");
					}),
			],
			runs,
		);
		const child = await createChildAgent(parentAgentConfig(agent, options), { toolNames: ["write"] });
		const [result] = await drain(child);
		assert.deepEqual(runs, []);
		assert.match(text(result) ?? "", /a before_tool_execution handler failed \(parent guard broke\)/);
		assert.equal(child.messages.at(-1)?.role, "assistant", "the child answered after the failed call");
	});
});
