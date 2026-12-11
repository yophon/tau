// /tree's navigation for the kernel's tests (P78: Agent.navigateTo became @yophon/tau-sessions'
// createTreeNavigation over Agent.moveLeaf). Imported by path, not through the package index; the
// tests here only move (the tree events and the summaries are tested in packages/sessions).

import { createTreeNavigation, type NavigateOptions, type NavigateResult } from "../../sessions/src/navigation.ts";
import type { Agent } from "../src/agent.ts";

/** What agent.navigateTo(entryId, options) did, without the tree events. */
export function navigate(agent: Agent, entryId: string, options?: NavigateOptions): Promise<NavigateResult> {
	return createTreeNavigation().navigate(agent, entryId, options);
}
