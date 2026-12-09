// Test helper (P66): an Agent built with a permission policy in `mode`, recorded the way
// the workspace records it, so the hub, the TUI and /mode read and switch it.
import type { Agent, ToolPolicy } from "@yophon/tau-kernel";
import { createDefaultPolicy, type PermissionMode } from "@yophon/tau-permissions";
import { attachPermissionPolicy } from "../src/agent-permissions.ts";

export function withMode(mode: PermissionMode, build: (policy: ToolPolicy) => Agent): Agent {
	const policy = createDefaultPolicy({ mode });
	const agent = build(policy);
	attachPermissionPolicy(agent, policy);
	return agent;
}
