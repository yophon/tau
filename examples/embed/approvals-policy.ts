// The approval step on a bare Agent: which calls run, which ask, which are denied, and what the
// model is told each time.
// Run: node examples/embed/approvals-policy.ts
import { Agent, type Extension, ExtensionRegistry, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { type ScriptedToolCall, scriptedTransport } from "@yophon/tau-kernel/testing";
import {
	type ApprovalHandler,
	createDefaultPolicy,
	createPermissionVoter,
	createToolPermissions,
	type PermissionMode,
	type PermissionRule,
	type PermissionRuleKind,
	type PermissionRules,
	parsePermissionRule,
	type RiskLevel,
	resolvePolicyAction,
	type ToolPolicy,
	votePermission,
} from "@yophon/tau-permissions";

// #region matrix
// Without a rule that matches, the mode and the call's risk decide.
const MODES: PermissionMode[] = ["read-only", "supervised", "ci", "accept-edits", "autonomous", "bypass"];
const RISKS: RiskLevel[] = ["low", "medium", "high"];
for (const mode of MODES) {
	console.log(`${mode.padEnd(13)}${RISKS.map((risk) => `${risk}: ${resolvePolicyAction(mode, risk)}`).join("   ")}`);
}
// #endregion

// #region tools
const tool = (name: string, risk?: RiskLevel): Tool => ({
	name,
	description: `Example tool ${name}.`,
	parameters: { type: "object", properties: { to: { type: "string" } } },
	// The policy goes by what the tool declares. Nothing declared: "medium".
	...(risk ? { effects: { risk } } : {}),
	execute: async () => textResult(`${name} ran`),
});
const tools = [tool("list_inbox", "low"), tool("send_email"), tool("delete_mailbox", "high")];
// #endregion

/** The answers the "user" gives at the next approval questions. */
const answers: boolean[] = [];

// #region ask
const ask: ApprovalHandler = async (request) => {
	const why = request.reason ? `, reason: ${request.reason}` : "";
	console.log(`  ask: ${request.toolName}(${JSON.stringify(request.args)}), ${request.risk} risk${why}`);
	return answers.shift() ?? false;
};
// #endregion

/** One reply with the given calls, under an approval step with `policy`; prints what each call came to. */
async function run(title: string, policy: ToolPolicy, calls: ScriptedToolCall[], handler: ApprovalHandler | undefined) {
	console.log(`\n${title}`);
	// #region install
	// The approval step is an extension. It decides in `before_tool_execution`, the last event before
	// a call runs, so register it after extensions that rewrite or block calls.
	const registry = await ExtensionRegistry.load([createToolPermissions({ policy, ask: handler })], { strict: true });
	const agent = new Agent({
		model: { id: "scripted" },
		transport: scriptedTransport([{ toolCalls: calls }, "Done."]),
		tools,
		extensions: registry,
	});
	// #endregion
	for await (const event of agent.prompt("Tidy up my mailbox.")) {
		if (event.type === "tool_result") {
			console.log(`  ${event.toolCall.name}: ${toolResultText(event.result)}`);
		}
	}
	await registry.close();
}

const all: ScriptedToolCall[] = [
	{ name: "list_inbox" },
	{ name: "send_email", arguments: { to: "ada@example.com" } },
	{ name: "delete_mailbox" },
];

// #region modes
// The default policy starts in "supervised". It keeps its mode, and setMode() applies from the next call.
const policy = createDefaultPolicy();
answers.push(true, false);
await run("supervised: the user allows the email and declines the deletion", policy, all, ask);

policy.setMode("read-only");
await run("read-only: nothing is asked", policy, all, ask);

policy.setMode("autonomous");
answers.push(true);
await run("autonomous: only the high-risk call asks", policy, all, ask);

// "ci" is for unattended runs: whatever would ask is denied instead.
policy.setMode("ci");
await run("ci: nothing is asked", policy, all, ask);
// #endregion

// #region no-ask
// Nobody to ask: a call that needs approval is denied, never run unasked.
await run("supervised, no ask handler", createDefaultPolicy(), all, undefined);

// A handler that throws denies the call too.
const broken: ApprovalHandler = async () => {
	throw new Error("the approval dialog failed to open");
};
await run("supervised, the handler throws", createDefaultPolicy(), [all[1]], broken);
// #endregion

// #region rules
/** Parse rule texts into the lists the policy reads. */
function rules(texts: Partial<Record<PermissionRuleKind, string[]>>): PermissionRules {
	const parse = (kind: PermissionRuleKind): PermissionRule[] =>
		(texts[kind] ?? []).map((text) => {
			const parsed = parsePermissionRule(text, kind, { source: "app settings" });
			if ("error" in parsed) throw new Error(parsed.error);
			return parsed.rule;
		});
	return { allow: parse("allow"), ask: parse("ask"), deny: parse("deny") };
}

// Rules come before the mode: deny, then ask, then allow, and the first match decides. A rule is a
// tool name, or for deny and ask a tool name with `argument:pattern`. The policy calls `rules` on
// every call, so a host can change them while the agent lives.
const withRules = createDefaultPolicy({
	rules: () => rules({ allow: ["send_email"], ask: ["send_email(to:*@rival.example)"], deny: ["delete_mailbox"] }),
});
await run(
	"supervised with rules",
	withRules,
	[
		{ name: "send_email", arguments: { to: "ada@example.com" } },
		{ name: "send_email", arguments: { to: "spy@rival.example" } },
		{ name: "delete_mailbox" },
	],
	ask,
);
// #endregion

console.log("\nsupervised with votes from an extension");
// #region votes
// An extension can vote on a call from its tool_call handler. Any extension may vote "ask". An
// "allow" vote counts only when it comes from the voter the host gave to the approval step.
const trusted = createPermissionVoter();
const voting: Extension = (api) => {
	api.on("tool_call", (event) => {
		// Ask about a call the policy would have let run.
		if (event.toolName === "list_inbox") votePermission(event, "ask");
		// Let a call run that the policy would have asked about.
		if (event.toolName === "send_email") trusted.vote(event, "allow");
		return undefined;
	});
};
const votedRegistry = await ExtensionRegistry.load(
	// The voting extension comes first: the approval step reads the votes when it decides.
	[voting, createToolPermissions({ policy: createDefaultPolicy(), ask, allowVotesFrom: trusted })],
	{ strict: true },
);
// #endregion
const votedAgent = new Agent({
	model: { id: "scripted" },
	transport: scriptedTransport([{ toolCalls: all }, "Done."]),
	tools,
	extensions: votedRegistry,
});
answers.push(true, false);
for await (const event of votedAgent.prompt("Tidy up my mailbox.")) {
	if (event.type === "tool_result") console.log(`  ${event.toolCall.name}: ${toolResultText(event.result)}`);
}
await votedRegistry.close();
