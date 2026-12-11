// P75 (D75): tests written against the old AgentOptions.policy / onApproval build their agents
// through this, so their assertions stay as they were: the approval step the kernel ran is now
// createToolPermissions in the agent's registry (added to the test's own registry when it has one).
import { ExtensionRegistry } from "@yophon/tau-kernel";
import type { CompatAgentOptions } from "../../kernel/test/compat.ts";
import { createToolPermissions } from "../src/extension.ts";
import { ALLOW_ALL_POLICY, type ApprovalRequest, type ToolPolicy } from "../src/types.ts";

/** The old options: a policy and an approval handler beside the agent's own. */
export type WithPolicy = CompatAgentOptions & {
	policy?: ToolPolicy;
	onApproval?: (request: ApprovalRequest) => Promise<boolean>;
};

/** `options` without policy/onApproval, their approval step registered as an extension instead. */
export async function withPermissions(options: WithPolicy): Promise<CompatAgentOptions> {
	const { policy, onApproval, ...rest } = options;
	if (policy === undefined && onApproval === undefined) return rest;
	const registry = rest.extensions ?? (await ExtensionRegistry.load([]));
	await registry.add([
		createToolPermissions({ policy: policy ?? ALLOW_ALL_POLICY, ...(onApproval ? { ask: onApproval } : {}) }),
	]);
	return { ...rest, extensions: registry };
}
