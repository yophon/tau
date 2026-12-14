// P98: the host names the one source that may loosen the approval step (createPermissionVoter,
// allowVotesFrom); anyone may still ask. Run for a descendant's call (`inherited`), the step only
// restricts: its denials stand, what it would ask goes to the descendant's own step, and without one
// inheritedApprovalGate denies the call.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentEvent,
	type BeforeToolExecutionEvent,
	type Extension,
	type ExtensionContext,
	ExtensionRegistry,
	type Tool,
	type ToolCallEvent,
	toolResultText,
} from "@yophon/tau-kernel";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import {
	ALLOW_ALL_POLICY,
	type ApprovalRequest,
	createDefaultPolicy,
	createPermissionVoter,
	createToolPermissions,
	inheritedApprovalGate,
	permissionVote,
	type ToolPolicy,
	votePermission,
} from "../src/index.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake" };

function probe(runs: string[]): Tool {
	return {
		name: "write",
		description: "write",
		parameters: { type: "object", properties: { path: { type: "string" } } },
		execute: async () => {
			runs.push("write");
			return { content: [{ type: "text", text: "write ran" }] };
		},
	};
}

async function run(extensions: Extension[], runs: string[]): Promise<string[]> {
	const agent = new Agent(
		withCompat({
			config,
			platform: fakePlatform([
				makeSseResponse(toolCallTurn("write", { path: "a" })),
				makeSseResponse(textTurn("done")),
			]),
			tools: [probe(runs)],
			extensions: await ExtensionRegistry.load(extensions),
		}),
	);
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt("go")) events.push(event);
	return events.flatMap((event) => (event.type === "tool_result" ? [toolResultText(event.result)] : []));
}

const supervised = () => createDefaultPolicy({ mode: "supervised" });

describe("P98 trusted allow votes", () => {
	it("with allowVotesFrom, only the host's voter may skip an ask; anyone may still ask", async () => {
		const voter = createPermissionVoter();
		const asked: string[] = [];
		const ask = async (request: ApprovalRequest) => {
			asked.push(request.toolCallId);
			return false;
		};
		// An extension's open "allow" vote no longer loosens the step.
		const runs: string[] = [];
		const open = await run(
			[
				(api) => void api.on("tool_call", (event) => votePermission(event, "allow")),
				createToolPermissions({ policy: supervised(), ask, allowVotesFrom: voter }),
			],
			runs,
		);
		assert.deepEqual(asked, ["call_1"]);
		assert.match(open[0] ?? "", /^Denied by policy: approval declined/);
		assert.deepEqual(runs, []);

		// The host's voter does.
		asked.length = 0;
		const trusted = await run(
			[
				(api) => void api.on("tool_call", (event) => voter.vote(event, "allow")),
				createToolPermissions({ policy: supervised(), ask, allowVotesFrom: voter }),
			],
			runs,
		);
		assert.deepEqual(asked, []);
		assert.deepEqual(trusted, ["write ran"]);

		// An "ask" from anyone wins over the trusted allow.
		runs.length = 0;
		await run(
			[
				(api) => void api.on("tool_call", (event) => voter.vote(event, "allow")),
				(api) => void api.on("tool_call", (event) => votePermission(event, "ask")),
				createToolPermissions({ policy: ALLOW_ALL_POLICY, ask, allowVotesFrom: voter }),
			],
			runs,
		);
		assert.deepEqual(asked, ["call_1"]);
		assert.deepEqual(runs, []);
	});

	it("another voter's allow does not count; the default trusts no allow votes", async () => {
		const voter = createPermissionVoter();
		const stranger = createPermissionVoter();
		const ask = async () => false;
		const runs: string[] = [];
		await run(
			[
				(api) => void api.on("tool_call", (event) => stranger.vote(event, "allow")),
				createToolPermissions({ policy: supervised(), ask, allowVotesFrom: voter }),
			],
			runs,
		);
		assert.deepEqual(runs, []);
		await run(
			[
				(api) => void api.on("tool_call", (event) => votePermission(event, "allow")),
				createToolPermissions({ policy: supervised(), ask }),
			],
			runs,
		);
		assert.deepEqual(runs, []);
	});

	it("permissionVote reports votes from any source, ask first", () => {
		const call: ToolCallEvent = { type: "tool_call", toolCallId: "1", toolName: "write", input: {} };
		assert.equal(permissionVote(call), undefined);
		createPermissionVoter().vote(call, "allow");
		assert.equal(permissionVote(call), "allow");
		votePermission(call, "ask");
		assert.equal(permissionVote(call), "ask");
	});
});

describe("P98 inherited decisions", () => {
	const ctx = { messages: [] } as ExtensionContext;
	const event = (call: ToolCallEvent, inherited: boolean): BeforeToolExecutionEvent => ({
		type: "before_tool_execution",
		toolCallId: call.toolCallId,
		toolName: call.toolName,
		input: call.input,
		tool: probe([]),
		call,
		...(inherited ? { inherited: true } : {}),
	});
	const registry = (extensions: Extension[]) => ExtensionRegistry.load(extensions);
	const deny: ToolPolicy = { assess: () => ({ risk: "high", action: "deny", reason: "parent says no" }) };
	const asks: ToolPolicy = { assess: () => ({ risk: "high", action: "ask", reason: "parent asks" }) };

	it("an ancestor's denial stands; its ask never prompts from the ancestor", async () => {
		const asked: string[] = [];
		const ask = async () => {
			asked.push("ancestor");
			return true;
		};
		const parent = await registry([createToolPermissions({ policy: deny, ask })]);
		const call: ToolCallEvent = { type: "tool_call", toolCallId: "1", toolName: "write", input: {} };
		assert.equal(await parent.runBeforeToolExecution(event(call, true), ctx), "Denied by policy: parent says no");
		const asking = await registry([createToolPermissions({ policy: asks, ask })]);
		assert.equal(await asking.runBeforeToolExecution(event(call, true), ctx), undefined);
		assert.deepEqual(asked, []);
	});

	it("a deferred ask is taken up by the descendant's own step, which no allow vote skips", async () => {
		const voter = createPermissionVoter();
		const requests: ApprovalRequest[] = [];
		// The parent trusts its own voter only: the child's allow does not loosen it.
		const parent = await registry([
			createToolPermissions({ policy: asks, ask: async () => true, allowVotesFrom: createPermissionVoter() }),
		]);
		const child = await registry([
			createToolPermissions({
				policy: ALLOW_ALL_POLICY,
				ask: async (request) => {
					requests.push(request);
					return false;
				},
				allowVotesFrom: voter,
				marks: { subagent: "helper" },
			}),
			inheritedApprovalGate(),
		]);
		const call: ToolCallEvent = { type: "tool_call", toolCallId: "1", toolName: "write", input: {} };
		voter.vote(call, "allow");
		await parent.runBeforeToolExecution(event(call, true), ctx);
		assert.equal(
			await child.runBeforeToolExecution(event(call, false), ctx),
			"Denied by policy: approval declined (parent asks)",
		);
		assert.equal(requests.length, 1);
		assert.equal(requests[0]?.subagent, "helper");
		assert.equal(requests[0]?.reason, "parent asks");
	});

	it("without a step of the descendant's own, the gate denies a deferred ask", async () => {
		const parent = await registry([createToolPermissions({ policy: asks })]);
		const child = await registry([inheritedApprovalGate()]);
		const call: ToolCallEvent = { type: "tool_call", toolCallId: "1", toolName: "write", input: {} };
		await parent.runBeforeToolExecution(event(call, true), ctx);
		assert.equal(
			await child.runBeforeToolExecution(event(call, false), ctx),
			"Denied by policy: approval required (parent asks), but no approval handler is available",
		);
		// Taken: a second check finds nothing pending.
		assert.equal(await child.runBeforeToolExecution(event(call, false), ctx), undefined);
	});

	it("an ancestor that refuses to ask denies at once", async () => {
		const ci: ToolPolicy = { ...asks, deniesAsks: () => "the session is non-interactive" };
		const parent = await registry([createToolPermissions({ policy: ci })]);
		const call: ToolCallEvent = { type: "tool_call", toolCallId: "1", toolName: "write", input: { path: "a" } };
		const reason = await parent.runBeforeToolExecution(event(call, true), ctx);
		assert.match(reason ?? "", /approval required .*, and the session is non-interactive$/);
	});
});
