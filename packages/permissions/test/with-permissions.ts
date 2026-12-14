// P75 (D75): tests written against the old AgentOptions.policy / onApproval build their agents
// through this, so their assertions stay as they were: the approval step the kernel ran is now
// createToolPermissions in the agent's registry (added to the test's own registry when it has one).
import type { UiCapability } from "@yophon/tau-host-ext/ui";
import { ExtensionRegistry } from "@yophon/tau-kernel";
import type { CompatAgentOptions } from "../../kernel/test/compat.ts";
import { createToolPermissions, type PermissionVoter } from "../src/extension.ts";
import { ALLOW_ALL_POLICY, type ApprovalRequest, type ToolPolicy } from "../src/types.ts";

/** The old options: a policy and an approval handler beside the agent's own (P77b: and the old `ui`). */
export type WithPolicy = CompatAgentOptions & {
	policy?: ToolPolicy;
	allowVotesFrom?: PermissionVoter;
	onApproval?: (request: ApprovalRequest) => Promise<boolean>;
	ui?: UiCapability;
};

/** `options` without policy/onApproval, their approval step registered as an extension instead. */
export async function withPermissions(options: WithPolicy): Promise<CompatAgentOptions> {
	const { policy, onApproval, ui, allowVotesFrom, ...withoutUi } = options;
	// P77b: ctx.ui is a host member (AgentOptions.hostContext), as the CLI gives it.
	const rest: CompatAgentOptions = ui ? { ...withoutUi, hostContext: () => ({ ui }) } : withoutUi;
	if (policy === undefined && onApproval === undefined) return rest;
	const registry = rest.extensions ?? (await ExtensionRegistry.load([]));
	await registry.add([
		createToolPermissions({
			allowVotesFrom,
			policy: policy ?? ALLOW_ALL_POLICY,
			...(onApproval ? { ask: onApproval } : {}),
		}),
	]);
	return { ...rest, extensions: registry };
}
