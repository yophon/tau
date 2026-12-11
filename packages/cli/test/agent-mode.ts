// Test helper (P66): an Agent built with a permission policy in `mode`, recorded the way
// the workspace records it, so the hub, the TUI and /mode read and switch it. P75: the approval
// step is an extension in the agent's registry, deciding with the policy of the agent last built
// on that registry (as the workspace's toolPermissions does).
import type { Agent, ExtensionRegistry } from "@yophon/tau-kernel";
import {
	ALLOW_ALL_POLICY,
	type ApprovalRequest,
	createDefaultPolicy,
	createToolPermissions,
	type PermissionMode,
	type ToolPolicy,
} from "@yophon/tau-permissions";
import { attachPermissionPolicy } from "../src/agent-permissions.ts";

const policies = new WeakMap<ExtensionRegistry, ToolPolicy>();

/** Installs the approval step in a test workspace's registry; `ask` is the host's approval handler. */
export async function installPermissions(
	registry: ExtensionRegistry,
	ask?: (request: ApprovalRequest) => Promise<boolean>,
): Promise<ExtensionRegistry> {
	await registry.add([
		createToolPermissions({ policy: () => policies.get(registry) ?? ALLOW_ALL_POLICY, ...(ask ? { ask } : {}) }),
	]);
	return registry;
}

export function withMode(mode: PermissionMode, registry: ExtensionRegistry, build: () => Agent): Agent {
	const policy = createDefaultPolicy({ mode });
	const agent = build();
	attachPermissionPolicy(agent, policy);
	policies.set(registry, policy);
	return agent;
}
