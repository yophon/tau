// P75 (D75): the approval step left the kernel. createToolPermissions decides on
// before_tool_execution as the kernel did — the same order, the same denial texts — and takes
// whole-tool-denied tools off each request's declarations. Moved here from the kernel's tests
// (P66 seam, abort preflight, P53c ci) with their assertions; new: ctx.ui fallback, marks, the
// declaration filter, a policy read on every call.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { UiCapability } from "@yophon/tau-host-ext/ui";
import {
	Agent,
	type AgentEvent,
	type Extension,
	ExtensionRegistry,
	type Tool,
	toolResultText,
} from "@yophon/tau-kernel";
import { createChildAgent, parentAgentConfig } from "../../ext-subagents/src/spawn.ts";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, multiToolCallTurn, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import {
	type ApprovalRequest,
	createDefaultPolicy,
	createPermissionVoter,
	createToolPermissions,
	resolvePolicyAction,
	stricterMode,
	type ToolPermissionsOptions,
	type ToolPolicy,
	votePermission,
} from "../src/index.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake" };

function probe(name: string, runs: string[], options: Partial<Tool> = {}): Tool {
	return {
		name,
		description: name,
		parameters: { type: "object", properties: {} },
		execute: async () => {
			runs.push(name);
			return { content: [{ type: "text", text: `${name} ran` }] };
		},
		...options,
	};
}

async function agentWith(
	permissions: ToolPermissionsOptions | undefined,
	turns: unknown[][],
	tools: Tool[],
	extra: { ui?: UiCapability; extensions?: Extension[]; requests?: unknown[] } = {},
): Promise<Agent> {
	const extensions = [...(extra.extensions ?? []), ...(permissions ? [createToolPermissions(permissions)] : [])];
	return new Agent(
		withCompat({
			config,
			platform: fakePlatform(
				turns.map((turn) => makeSseResponse(turn)),
				extra.requests,
			),
			tools,
			// P77b: ctx.ui is a host member (AgentOptions.hostContext).
			...(extra.ui ? { hostContext: () => ({ ui: extra.ui }) } : {}),
			...(extensions.length > 0 ? { extensions: await ExtensionRegistry.load(extensions) } : {}),
		}),
	);
}

async function drain(agent: Agent, signal?: AbortSignal): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt("go", signal)) events.push(event);
	return events;
}

const results = (events: AgentEvent[]) =>
	events.flatMap((event) => (event.type === "tool_result" ? [toolResultText(event.result)] : []));

const ui = (confirm: UiCapability["confirm"]): UiCapability => ({
	confirm,
	input: async () => undefined,
	select: async () => undefined,
	notify: () => undefined,
});

describe("P75 createToolPermissions", () => {
	it("without it every call runs, high risk included, and nothing asks", async () => {
		const runs: string[] = [];
		let asked = 0;
		const agent = await agentWith(undefined, [toolCallTurn("bash", {}), textTurn("done")], [probe("bash", runs)], {
			ui: ui(async () => {
				asked++;
				return false;
			}),
		});
		await drain(agent);
		assert.deepEqual(runs, ["bash"]);
		assert.equal(asked, 0);
	});

	it("denial texts use the decision's riskText, else the risk alone", async () => {
		const run = async (policy: ToolPolicy) =>
			results(await drain(await agentWith({ policy }, [toolCallTurn("t", {}), textTurn("done")], [probe("t", [])])))[0];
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
		const runs: string[] = [];
		let asked = 0;
		const agent = await agentWith(
			{
				policy: {
					assess: (call) => ({ risk: "medium", action: call.toolName === "ask" ? "ask" : "allow" }),
					deniesAsks: () => "nobody may be asked",
				},
				ask: async () => {
					asked++;
					return true;
				},
			},
			[toolCallTurn("ask", {}), toolCallTurn("ok", {}), textTurn("done")],
			[probe("ask", runs), probe("ok", runs)],
		);
		const texts = results(await drain(agent));
		assert.equal(asked, 0);
		assert.deepEqual(runs, ["ok"]);
		assert.equal(texts[0], "Denied by policy: approval required (medium-risk tool call), and nobody may be asked");
	});

	it("ci (P53c) allows what accept-edits allows and denies what would ask, without asking", async () => {
		assert.equal(resolvePolicyAction("ci", "low"), "allow");
		assert.equal(resolvePolicyAction("ci", "medium"), "ask");
		assert.equal(stricterMode("accept-edits", "ci"), "ci");
		assert.equal(stricterMode("ci", "supervised"), "supervised");
		const runs: string[] = [];
		let asked = 0;
		const agent = await agentWith(
			{
				policy: createDefaultPolicy({ mode: "ci" }),
				ask: async () => {
					asked++;
					return true;
				},
			},
			[multiToolCallTurn([{ name: "deploy" }, { name: "look", id: "call_2" }]), textTurn("done")],
			[probe("deploy", runs, { risk: "medium" }), probe("look", runs, { risk: "low" })],
		);
		const texts = results(await drain(agent));
		assert.equal(asked, 0, "ci never asks");
		assert.match(texts[0] ?? "", /Denied by policy: approval required .*ci mode never asks/);
		assert.equal(texts[1], "look ran");
	});

	it("without ask it confirms through ctx.ui (decorated, the kernel's old wording); with neither it denies", async () => {
		const titles: string[] = [];
		const asking: ToolPolicy = { assess: () => ({ risk: "high", action: "ask", reason: "because" }) };
		const confirmed = await agentWith(
			{ policy: asking },
			[toolCallTurn("t", { a: 1 }), textTurn("done")],
			[probe("t", [])],
			{
				ui: ui(async (title, message) => {
					titles.push(`${title} | ${message}`);
					return false;
				}),
			},
		);
		assert.deepEqual(results(await drain(confirmed)), ["Denied by policy: approval declined (because)"]);
		assert.deepEqual(titles, ['Allow t? (high risk) | because\n{"a":1}']);

		const headless = await agentWith({ policy: asking }, [toolCallTurn("t", {}), textTurn("done")], [probe("t", [])]);
		assert.deepEqual(results(await drain(headless)), [
			"Denied by policy: approval required (because), but no approval handler is available",
		]);
	});

	it("an ask that throws denies with the error", async () => {
		const agent = await agentWith(
			{
				policy: { assess: () => ({ risk: "high", action: "ask" }) },
				ask: async () => {
					throw new Error("prompt closed");
				},
			},
			[toolCallTurn("t", {}), textTurn("done")],
			[probe("t", [])],
		);
		assert.deepEqual(results(await drain(agent)), ["Denied by policy: approval failed (prompt closed)"]);
	});

	it("votes: allow skips risk asks but not an ask rule; ask forces one (P35, P37a)", async () => {
		const run = async (policy: ToolPolicy, vote: "allow" | "ask") => {
			const voter = createPermissionVoter();
			const requests: ApprovalRequest[] = [];
			const runs: string[] = [];
			const agent = await agentWith(
				{
					allowVotesFrom: voter,
					policy,
					ask: async (request) => {
						requests.push(request);
						return true;
					},
				},
				[toolCallTurn("t", {}), textTurn("done")],
				[probe("t", runs)],
				{
					extensions: [
						(api) => {
							api.on("tool_call", (event) => voter.vote(event, vote));
						},
					],
				},
			);
			await drain(agent);
			return { asked: requests.length, ran: runs.length };
		};
		const asksByRisk: ToolPolicy = { assess: () => ({ risk: "high", action: "ask" }) };
		const askRule: ToolPolicy = {
			assess: () => ({ risk: "high", action: "ask", rule: { kind: "ask", text: "Bash" } }),
		};
		const allows: ToolPolicy = { assess: () => ({ risk: "low", action: "allow" }) };
		assert.deepEqual(await run(asksByRisk, "allow"), { asked: 0, ran: 1 });
		assert.deepEqual(await run(askRule, "allow"), { asked: 1, ran: 1 });
		assert.deepEqual(await run(allows, "ask"), { asked: 1, ran: 1 });
	});

	it("an abort while waiting for approval stops the prepared calls; an aborted run never asks", async () => {
		const runs: string[] = [];
		const controller = new AbortController();
		const agent = await agentWith(
			{
				policy: createDefaultPolicy({ mode: "autonomous" }),
				ask: async () => {
					controller.abort();
					return true;
				},
			},
			[
				multiToolCallTurn([{ name: "w1" }, { name: "w2", id: "call_2" }, { name: "h3", id: "call_3" }]),
				textTurn("done"),
			],
			[probe("w1", runs, { risk: "low" }), probe("w2", runs, { risk: "low" }), probe("h3", runs, { risk: "high" })],
		);
		const texts = results(await drain(agent, controller.signal));
		assert.deepEqual(runs, []);
		assert.equal(texts.length, 3, "every tool call still gets a result");
		for (const text of texts) assert.match(text, /abort|declined/i);

		let asked = 0;
		const later = new AbortController();
		const sequential = await agentWith(
			{
				policy: createDefaultPolicy({ mode: "autonomous" }),
				ask: async () => {
					asked++;
					return true;
				},
			},
			[multiToolCallTurn([{ name: "a1" }, { name: "h2", id: "call_2" }]), textTurn("done")],
			[
				probe("a1", [], {
					executionMode: "sequential",
					execute: async () => {
						later.abort();
						return { content: [{ type: "text", text: "a1 ran" }] };
					},
				}),
				probe("h2", [], { risk: "high" }),
			],
		);
		await drain(sequential, later.signal);
		assert.equal(asked, 0);
	});

	it("a whole-tool deny takes the tool off the request's declarations; a call anyway is denied", async () => {
		const requests: unknown[] = [];
		const runs: string[] = [];
		const agent = await agentWith(
			{
				policy: {
					assess: () => ({ risk: "high", action: "deny", reason: "Bash" }),
					deniesTool: (name) => name === "bash",
				},
			},
			[toolCallTurn("bash", {}), textTurn("done")],
			[probe("bash", runs), probe("read", runs)],
			{ requests },
		);
		const texts = results(await drain(agent));
		const declared = (requests as { tools?: { function: { name: string } }[] }[]).map((request) =>
			(request.tools ?? []).map((tool) => tool.function.name),
		);
		assert.deepEqual(declared, [["read"], ["read"]]);
		assert.deepEqual(texts, ["Denied by policy: Bash"]);
		assert.deepEqual(runs, []);
	});

	it("a policy given as a function is read on every call", async () => {
		let current: ToolPolicy = { assess: () => ({ risk: "low", action: "allow" }) };
		const runs: string[] = [];
		const agent = await agentWith(
			{ policy: () => current },
			[toolCallTurn("t", {}), textTurn("one"), toolCallTurn("t", {}), textTurn("two")],
			[probe("t", runs)],
		);
		await drain(agent);
		current = { assess: () => ({ risk: "high", action: "deny" }) };
		const texts = results(await drain(agent));
		assert.deepEqual(runs, ["t"]);
		assert.deepEqual(texts, ["Denied by policy: high-risk tool call"]);
	});

	it("nested calls ask with parentToolCallId (D20)", async () => {
		const requests: ApprovalRequest[] = [];
		const said: string[] = [];
		const script: Extension = (api) => {
			api.registerTool({ ...probe("danger", [], { exposure: "codemode" }), risk: "high" });
			api.registerTool({
				...probe("script", [], {
					execute: async (_args, _signal, _onUpdate, ctx) => {
						const outcome = await ctx?.executeTool?.("danger", {});
						said.push(outcome ? `${outcome.isError}:${toolResultText(outcome.result)}` : "");
						return { content: [{ type: "text", text: "ok" }] };
					},
				}),
				risk: "low",
			});
		};
		const agent = await agentWith(
			{
				policy: createDefaultPolicy({ mode: "supervised" }),
				ask: async (request) => {
					requests.push(request);
					return false;
				},
			},
			[toolCallTurn("script", {}), textTurn("done")],
			[],
			{ extensions: [script] },
		);
		await drain(agent);
		assert.deepEqual(
			requests.map((request) => [request.toolName, request.parentToolCallId]),
			[["danger", "call_1"]],
		);
		assert.deepEqual(said, ["true:Denied by policy: approval declined (high-risk tool call in supervised mode)"]);
	});

	it("a child's permissions come from the host (childExtensions): marks on its requests, the parent's votes reach it", async () => {
		const requests: ApprovalRequest[] = [];
		const ask = async (request: ApprovalRequest) => {
			requests.push(request);
			return true;
		};
		const parentPolicy = createDefaultPolicy({ mode: "supervised" });
		const options = withCompat({
			config,
			platform: fakePlatform([
				makeSseResponse(toolCallTurn("write", { path: "a" })),
				makeSseResponse(textTurn("child done")),
			]),
			tools: [probe("write", [], { parameters: { type: "object", properties: { path: { type: "string" } } } })],
			extensions: await ExtensionRegistry.load([
				(api) => {
					// A parent hook's vote (PreToolUse "ask") lands on the child's call too.
					api.on("tool_call", (event) => votePermission(event, "ask"));
				},
				createToolPermissions({ policy: parentPolicy, ask }),
			]),
		});
		const agent = new Agent(options);
		const child = await createChildAgent(
			parentAgentConfig(agent, options, {
				childExtensions: (request) => [
					createToolPermissions({
						policy: parentPolicy.forChild(request.mode),
						ask,
						marks: {
							...(request.label !== undefined ? { subagent: request.label } : {}),
							...(request.detached ? { detached: true } : {}),
						},
					}),
				],
			}),
			{ label: "helper", detached: true, mode: "autonomous" },
		);
		for await (const _event of child.prompt("do it")) {
			// drain
		}
		assert.equal(requests.length, 1);
		assert.equal(requests[0]?.subagent, "helper");
		assert.equal(requests[0]?.detached, true);
		assert.equal(requests[0]?.toolName, "write");
	});
});
