// The CLI's /tree (P78, D78): @yophon/tau-sessions' createTreeNavigation for each registry the
// workspace loads (its extension defines session_before_tree and session_tree there), the branch
// summaries written by the agent's compaction. Agent.navigateTo until P77b; the steps, the results
// and the errors are the same.
import type { Agent } from "@yophon/tau-kernel";
import { createTreeNavigation, type NavigateOptions, type TreeNavigation } from "@yophon/tau-sessions";
import { branchSummarizer } from "./compaction-host.ts";

const byAgent = new WeakMap<Agent, TreeNavigation>();

/** The workspace records the navigation of the registry each agent it builds uses. */
export function attachNavigation(agent: Agent, navigation: TreeNavigation): void {
	byAgent.set(agent, navigation);
}

/**
 * /tree's move (the REPL's /tree, the hub's thread/navigate): back before a selected message with
 * its text for the editor (pi), the branch left behind summarized by the agent's compaction unless
 * `summarize: false`. An agent the workspace did not build moves without the tree events.
 */
export async function navigateTree(
	agent: Agent,
	entryId: string,
	options: Omit<NavigateOptions, "summarizer" | "target">,
): Promise<{ cancelled: boolean; editorText?: string }> {
	const navigation = byAgent.get(agent) ?? createTreeNavigation();
	const result = await navigation.navigate(agent, entryId, {
		...options,
		...(options.summarize === false ? {} : branchSummarizer(agent)),
	});
	return { cancelled: result.cancelled, ...(result.editorText !== undefined ? { editorText: result.editorText } : {}) };
}
