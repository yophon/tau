// Each agent's permission policy (P66): the mode moved off the kernel's Agent onto the
// permissions package's policy, one per agent the workspace builds. Hosts that held an
// Agent and read or switched its mode go through here.
import type { Agent } from "@yophon/tau-kernel";
import type { PermissionMode, PermissionPolicy } from "@yophon/tau-permissions";

const policies = new WeakMap<Agent, PermissionPolicy>();

/** Records the policy the workspace built `agent` with. */
export function attachPermissionPolicy(agent: Agent, policy: PermissionPolicy): void {
	policies.set(agent, policy);
}

/** The agent's mode, or undefined for an agent built without one. */
export function agentPermissionMode(agent: Agent): PermissionMode | undefined {
	return policies.get(agent)?.mode();
}

/** Switches the agent's mode from its next tool call on (TUI Shift+Tab, /mode, ACP, the hub). */
export function setAgentPermissionMode(agent: Agent, mode: PermissionMode): void {
	policies.get(agent)?.setMode(mode);
}
