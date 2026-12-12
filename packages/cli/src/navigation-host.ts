// The CLI's /tree (P78, D78): @yophon/tau-sessions' createTreeNavigation for each registry the
// workspace loads (its extension defines session_before_tree and session_tree there), the branch
// summaries written by the agent's compaction. Agent.navigateTo until P77b; the steps, the results
// and the errors are the same.
//
// P79 (D79): the same navigation asks session_before_fork and session_before_switch (the kernel
// registry's runSessionBeforeFork / runSessionBeforeSwitch until P78), through the registry it was
// loaded into (extension-loading.ts loads one into every registry).
import type { Agent, EventBus, ExtensionContext } from "@yophon/tau-kernel";
import {
	createTreeNavigation,
	type NavigateOptions,
	type SessionBeforeForkEvent,
	type SessionBeforeForkResult,
	type SessionBeforeSwitchEvent,
	type TreeNavigation,
	treeNavigationOf,
} from "@yophon/tau-sessions";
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

/** A registry, as treeNavigationOf finds its navigation (by its event bus). */
type Registry = { readonly events: EventBus };

/** Nobody to ask: a registry without a navigation runs no handlers (the fork or switch goes ahead). */
const UNLOADED: TreeNavigation = createTreeNavigation();

function navigationOf(extensions: Registry): TreeNavigation {
	return treeNavigationOf(extensions) ?? UNLOADED;
}

/** session_before_fork (P79): the registry's extensions may refuse a fork before an entry. */
export function beforeFork(
	extensions: Registry,
	event: Omit<SessionBeforeForkEvent, "type">,
	ctx: ExtensionContext,
): Promise<NonNullable<SessionBeforeForkResult>> {
	return navigationOf(extensions).runSessionBeforeFork(event, ctx);
}

/** session_before_switch (P79): the registry's extensions may refuse leaving for another session. */
export function beforeSwitch(
	extensions: Registry,
	event: Omit<SessionBeforeSwitchEvent, "type">,
	ctx: ExtensionContext,
): Promise<{ cancelled: boolean }> {
	return navigationOf(extensions).runSessionBeforeSwitch(event, ctx);
}
