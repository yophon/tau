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
	type TauAbortSignal,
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
		assert.equal(resolvePolicyAction("ci", "medium"), "deny");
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
			[probe("deploy", runs, { effects: { risk: "medium" } }), probe("look", runs, { effects: { risk: "low" } })],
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
		// P117: with nobody to ask, the denial names what the host can change.
		assert.deepEqual(results(await drain(headless)), [
			"Denied by policy: approval required (because), but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare what the tool changes (effects), or use a more permissive mode.",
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
			[
				probe("w1", runs, { effects: { risk: "low" } }),
				probe("w2", runs, { effects: { risk: "low" } }),
				probe("h3", runs, { effects: { risk: "high" } }),
			],
		);
		const texts = results(await drain(agent, controller.signal));
		assert.deepEqual(runs, []);
		assert.equal(texts.length, 3, "every tool call still gets a result");
		// P117: the call that was asking is cancelled, the prepared ones aborted.
		for (const text of texts) assert.match(text, /abort|cancelled/i);
		assert.equal(texts[2], "Denied by policy: approval cancelled (high-risk tool call in autonomous mode)");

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
					effects: { exclusive: true },
					execute: async () => {
						later.abort();
						return { content: [{ type: "text", text: "a1 ran" }] };
					},
				}),
				probe("h2", [], { effects: { risk: "high" } }),
			],
		);
		await drain(sequential, later.signal);
		assert.equal(asked, 0);
	});

	it("P117: ask gets the call's abort signal; a call cancelled while it waits says cancelled, not declined", async () => {
		const asking: ToolPolicy = { assess: () => ({ risk: "high", action: "ask", reason: "because" }) };
		const runs: string[] = [];
		const controller = new AbortController();
		let seen: TauAbortSignal | undefined;
		let withdrawn = false;
		const agent = await agentWith(
			{
				policy: asking,
				// A host prompt that stays open until it is answered, or withdrawn through the signal.
				ask: (_request, signal) =>
					new Promise<boolean>((resolve) => {
						seen = signal;
						signal?.addEventListener(
							"abort",
							() => {
								withdrawn = true;
								resolve(false);
							},
							{ once: true },
						);
						setTimeout(() => controller.abort(), 5);
					}),
			},
			[toolCallTurn("t", {}), textTurn("done")],
			[probe("t", runs)],
		);
		const texts = results(await drain(agent, controller.signal));
		assert.equal(seen?.aborted, true, "the signal ask was given has fired");
		assert.equal(withdrawn, true, "the host could take its prompt back");
		assert.deepEqual(texts, ["Denied by policy: approval cancelled (because)"]);
		assert.deepEqual(runs, []);

		// A host that ignores the signal and answers "yes" after the abort still does not run the call.
		const ignoring = new AbortController();
		const late = await agentWith(
			{
				policy: asking,
				ask: () =>
					new Promise<boolean>((resolve) => {
						setTimeout(() => ignoring.abort(), 5);
						setTimeout(() => resolve(true), 20);
					}),
			},
			[toolCallTurn("t", {}), textTurn("done")],
			[probe("t", runs)],
		);
		assert.deepEqual(results(await drain(late, ignoring.signal)), ["Denied by policy: approval cancelled (because)"]);
		assert.deepEqual(runs, []);

		// An explicit "no" keeps its own wording.
		const refused = await agentWith(
			{ policy: asking, ask: async () => false },
			[toolCallTurn("t", {}), textTurn("done")],
			[probe("t", runs)],
		);
		assert.deepEqual(results(await drain(refused)), ["Denied by policy: approval declined (because)"]);
	});

	it("P117: a call whose signal is already aborted when the step reaches it is cancelled without asking", async () => {
		// Straight through the handler: the kernel's own abort check never lets such a call reach the step.
		let asked = 0;
		const registry = await ExtensionRegistry.load([
			createToolPermissions({
				policy: { assess: () => ({ risk: "high", action: "ask", reason: "because" }) },
				ask: async () => {
					asked++;
					return true;
				},
			}),
		]);
		const agent = new Agent(withCompat({ config, platform: fakePlatform([]), extensions: registry }));
		const controller = new AbortController();
		controller.abort();
		const call = { type: "tool_call" as const, toolName: "t", toolCallId: "call_1", input: {} };
		const reason = await registry.runBeforeToolExecution(
			{ ...call, type: "before_tool_execution", call, tool: probe("t", []), signal: controller.signal },
			agent.extensionContext(),
		);
		assert.equal(reason, "Denied by policy: approval cancelled (because)");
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
			api.registerTool({ ...probe("danger", [], { exposure: "codemode" }), effects: { risk: "high" } });
			api.registerTool({
				...probe("script", [], {
					execute: async (_args, _signal, _onUpdate, ctx) => {
						const outcome = await ctx?.executeTool?.("danger", {});
						said.push(outcome ? `${outcome.isError}:${toolResultText(outcome.result)}` : "");
						return { content: [{ type: "text", text: "ok" }] };
					},
				}),
				effects: { risk: "low" },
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
