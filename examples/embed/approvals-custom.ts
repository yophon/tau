// A policy of your own in the standard assembly: calls run without asking when their arguments
// meet a condition, something permission rules cannot express (an allow rule names a whole tool).
// Run: node examples/embed/approvals-custom.ts
import { createAssembly } from "@yophon/tau-assembly";
import { type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { type ApprovalHandler, createToolPermissions, type ToolPolicy } from "@yophon/tau-permissions";

const sendEmail: Tool = {
	name: "send_email",
	description: "Send an email.",
	parameters: { type: "object", properties: { to: { type: "string" } }, required: ["to"] },
	execute: async (args) => textResult(`sent to ${String(args.to)}`),
};

const ask: ApprovalHandler = async (request) => {
	console.log(`  ask: ${request.toolName}(${JSON.stringify(request.args)}), ${request.risk} risk`);
	// The scripted user declines.
	return false;
};

// #region policy
// Email to the company's own domain runs; any other address asks first.
const policy: ToolPolicy = {
	assess: (call) => {
		const internal = call.toolName === "send_email" && String(call.args.to).endsWith("@example.com");
		return { risk: call.declaredRisk ?? "medium", action: internal ? "allow" : "ask" };
	},
};
// #endregion

// #region install
// `permissions.policy` of createAssembly() wants a PermissionPolicy (the default policy's type, with
// modes), not a plain ToolPolicy. Turn the standard approval step off and load your own instead.
const assembly = createAssembly({ permissions: false });
// Last in the list: it then decides after your other extensions have rewritten or blocked the call,
// where the standard approval step would sit.
const registry = await assembly.load([createToolPermissions({ policy, ask })], { strict: true });
// #endregion

const agent = assembly.createAgent({
	model: { id: "scripted" },
	transport: scriptedTransport([
		{
			toolCalls: [
				{ name: "send_email", arguments: { to: "ada@example.com" } },
				{ name: "send_email", arguments: { to: "someone@elsewhere.example" } },
			],
		},
		"Done.",
	]),
	tools: [sendEmail],
});
for await (const event of agent.prompt("Send the report to Ada and to the auditor.")) {
	if (event.type === "tool_result") console.log(`  ${toolResultText(event.result)}`);
}
await registry.close();
