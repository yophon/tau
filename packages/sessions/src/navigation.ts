// /tree's navigation (P78, D78; pi's AgentSession.navigateTree): which entry selecting one leads to,
// the summary of the branch left behind (a session_before_tree handler's, or the caller's
// summarizer — @yophon/tau-ext-compaction's Compaction.summarizer), the label, the text that goes
// back to an editor, and the tree events. The kernel did all of it as Agent.navigateTo from P38c,
// P40d, P50 (navigation.ts) and P74 (the summarizer) until P77b; it keeps only Agent.moveLeaf, the
// move itself inside the agent's operation lock. The steps, results and errors are unchanged.
// session_before_tree and session_tree keep their names and shapes (defined here with defineEvent,
// as P72 and P74 moved subagent_start/stop and the compaction events).
import {
	type Agent,
	type EventName,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionHandler,
	type InlineExtension,
	type SessionEntry,
	SessionError,
	type SessionStore,
	type TauAbortSignal,
	TauError,
	type Usage,
	userContentText,
} from "@yophon/tau-kernel";

declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		session_before_tree: { event: SessionBeforeTreeEvent; result: SessionBeforeTreeResult };
		session_tree: { event: SessionTreeEvent; result: undefined };
	}
}

/** What a tree navigation is about to do (pi TreePreparation). */
export interface TreePreparation {
	targetId: string;
	oldLeafId: string | null;
	commonAncestorId: string | null;
	entriesToSummarize: SessionEntry[];
	/** P40d (pi): whether the user asked for a summary of the branch left behind. */
	userWantsSummary: boolean;
	customInstructions?: string;
	/** P40d (pi): customInstructions replace the default prompt instead of being appended. */
	replaceInstructions?: boolean;
	/** P40d (pi): a label for the branch summary entry. */
	label?: string;
}

/** Fired before tree navigation; may cancel it or supply the branch summary. */
export interface SessionBeforeTreeEvent {
	type: "session_before_tree";
	preparation: TreePreparation;
	/** Aborts with the navigation (pi: required). */
	signal: TauAbortSignal;
}

export type SessionBeforeTreeResult =
	| {
			cancel?: boolean;
			/** Extension-provided summary; skips generation. */
			summary?: { summary: string; details?: unknown; usage?: Usage };
			/** Override custom instructions for summarization. */
			customInstructions?: string;
			/** Override whether customInstructions replace the default prompt (P40d, pi). */
			replaceInstructions?: boolean;
			/** Override the label for the branch summary entry (P40d, pi). */
			label?: string;
	  }
	| undefined;

/** Fired after tree navigation completed. */
export interface SessionTreeEvent {
	type: "session_tree";
	newLeafId: string | null;
	oldLeafId: string | null;
	summaryEntry?: SessionEntry;
	fromExtension?: boolean;
}

/**
 * Writes the summary of the branch a navigation leaves (P74, D74), when no session_before_tree
 * handler supplied one: the entries left behind, oldest first, and the instructions as the
 * handlers left them. Throwing TauError("aborted") cancels the navigation; another error fails it.
 */
export type BranchSummarizer = (request: {
	entries: readonly SessionEntry[];
	customInstructions?: string;
	replaceInstructions?: boolean;
	signal: TauAbortSignal;
}) => Promise<{ summary: string; details?: unknown; usage?: Usage }>;

/** Entries selected for branch summarization. */
export interface CollectEntriesResult {
	/** Entries to summarize in chronological order. */
	entries: SessionEntry[];
	/** Deepest common ancestor between the previous leaf and target entry. */
	commonAncestorId: string | null;
}

/**
 * Collect the entries a navigation leaves behind (pi collectEntriesForBranchSummary, P67: moved
 * here from branch.ts, whose summarization went to @yophon/tau-ext-compaction; P78: from the kernel).
 */
export async function collectEntriesForBranchSummary(
	store: Pick<SessionStore, "getEntry" | "getPathToRoot">,
	oldLeafId: string | null,
	targetId: string,
): Promise<CollectEntriesResult> {
	if (!oldLeafId) {
		return { entries: [], commonAncestorId: null };
	}
	const oldPath = new Set((await store.getPathToRoot(oldLeafId)).map((entry) => entry.id));
	const targetPath = await store.getPathToRoot(targetId);
	let commonAncestorId: string | null = null;
	for (let i = targetPath.length - 1; i >= 0; i--) {
		if (oldPath.has(targetPath[i].id)) {
			commonAncestorId = targetPath[i].id;
			break;
		}
	}
	const entries: SessionEntry[] = [];
	let current: string | null = oldLeafId;
	while (current && current !== commonAncestorId) {
		const entry = await store.getEntry(current);
		if (!entry) throw new SessionError("invalid_session", `Entry ${current} not found`);
		entries.push(entry);
		current = entry.parentId;
	}
	entries.reverse();
	return { entries, commonAncestorId };
}

/** Where selecting an entry takes the leaf, and the text that goes back to an editor. */
export interface NavigationTarget {
	leafId: string | null;
	editorText?: string;
}

/**
 * pi's choice (P38c): a user or custom message moves the leaf to its parent and its text goes back
 * to edit and send again; any other entry is the leaf itself.
 */
export function editTarget(entry: SessionEntry): NavigationTarget {
	if (entry.type === "message" && entry.message.role === "user") {
		return { leafId: entry.parentId, editorText: userContentText(entry.message.content) };
	}
	if (entry.type === "custom_message") return { leafId: entry.parentId, editorText: userContentText(entry.content) };
	return { leafId: entry.id };
}

export interface NavigateOptions {
	summarize?: boolean;
	customInstructions?: string;
	/** P40d (pi): customInstructions replace the default summary prompt. */
	replaceInstructions?: boolean;
	/** P40d (pi): a label for the branch summary entry (or the target, without a summary). */
	label?: string;
	signal?: TauAbortSignal;
	/**
	 * P74: writes the summary of the branch left behind when no session_before_tree handler supplied
	 * one (@yophon/tau-ext-compaction's Compaction.summarizer). Absent: no summary.
	 */
	summarizer?: BranchSummarizer;
	/** Where the selected entry takes the leaf (default editTarget); a host may continue after a message instead. */
	target?: (entry: SessionEntry) => NavigationTarget;
}

/** What navigateTo returned (the branch_summary entry a move wrote is in session_tree, and Agent.moveLeaf's result). */
export interface NavigateResult {
	cancelled: boolean;
	editorText?: string;
}

/** /tree for one registry's agents. */
export interface TreeNavigation {
	/** Register in the agent's registry: defines session_before_tree and session_tree. Without it navigate still works, without events. */
	extension: InlineExtension;
	/**
	 * Navigate the session tree to another entry (was Agent.navigateTo; pi navigateTree): summarize
	 * the branch being left with `summarizer` (unless summarize: false or a session_before_tree
	 * handler supplies or cancels it), move the leaf (Agent.moveLeaf: busy while a run holds the
	 * agent, abort cancels), record the branch summary and the label, and rebuild the conversation.
	 */
	navigate(agent: Agent, entryId: string, options?: NavigateOptions): Promise<NavigateResult>;
}

type Channel<E, R> = {
	handlers(): readonly ExtensionHandler<E, R>[];
	notify(event: E, ctx: ExtensionContext): Promise<void>;
};

/** defineEvent by a name the augmentation above adds (cast: technical debt #42, as provider-events.ts). */
function define<E, R>(api: ExtensionAPI, event: string): Channel<E, R> | undefined {
	return api.defineEvent(event as EventName) as unknown as Channel<E, R> | undefined;
}

/**
 * /tree's navigation for one registry (like createCompaction: the events it dispatches are that
 * registry's). Navigating an agent of another registry would send the events to the wrong place.
 */
export function createTreeNavigation(): TreeNavigation {
	let beforeTree: Channel<SessionBeforeTreeEvent, SessionBeforeTreeResult> | undefined;
	let tree: Channel<SessionTreeEvent, undefined> | undefined;

	/** session_before_tree: cancel short-circuits; summary/customInstructions merge (later wins). A failing handler fails the navigation. */
	const runBeforeTree = async (
		event: Omit<SessionBeforeTreeEvent, "type">,
		ctx: ExtensionContext,
	): Promise<NonNullable<SessionBeforeTreeResult>> => {
		const merged: NonNullable<SessionBeforeTreeResult> = {};
		for (const handler of beforeTree?.handlers() ?? []) {
			const result = await handler({ type: "session_before_tree", ...event }, ctx);
			if (!result) continue;
			if (result.cancel) return { cancel: true };
			if (result.summary) merged.summary = result.summary;
			if (result.customInstructions !== undefined) merged.customInstructions = result.customInstructions;
			if (result.replaceInstructions !== undefined) merged.replaceInstructions = result.replaceInstructions;
			if (result.label !== undefined) merged.label = result.label;
		}
		return merged;
	};

	return {
		extension: {
			name: "tree-navigation",
			factory: (api) => {
				beforeTree = define(api, "session_before_tree");
				tree = define(api, "session_tree");
			},
		},
		async navigate(agent, entryId, options) {
			const target = options?.target ?? editTarget;
			const ctx = agent.extensionContext();
			let cancelled = false;
			let planned = false;
			let editorText: string | undefined;
			let fromExtension = false;
			const result = await agent.moveLeaf(
				async ({ oldLeafId, signal, store }) => {
					if (oldLeafId === entryId) return undefined;
					const targetEntry = await store.getEntry(entryId);
					if (!targetEntry) throw new SessionError("not_found", `Entry ${entryId} not found`);
					const { entries, commonAncestorId } = await collectEntriesForBranchSummary(store, oldLeafId, entryId);
					const preparation: TreePreparation = {
						targetId: entryId,
						oldLeafId,
						commonAncestorId,
						entriesToSummarize: entries,
						userWantsSummary: options?.summarize !== false,
						customInstructions: options?.customInstructions,
						...(options?.replaceInstructions !== undefined ? { replaceInstructions: options.replaceInstructions } : {}),
						...(options?.label !== undefined ? { label: options.label } : {}),
					};
					const hook = await runBeforeTree({ preparation, signal }, ctx);
					if (hook.cancel || signal.aborted) {
						cancelled = true;
						return undefined;
					}
					// pi: handlers may override the instructions, whether they replace the prompt, and the label.
					const replaceInstructions = hook.replaceInstructions ?? options?.replaceInstructions;
					const label = (hook.label ?? options?.label)?.trim();

					let summaryText = hook.summary?.summary;
					let summaryDetails = hook.summary?.details;
					let summaryUsage = hook.summary?.usage;
					const summarizer = options?.summarizer;
					if (!summaryText && summarizer && options?.summarize !== false && entries.length > 0) {
						try {
							const generated = await summarizer({
								entries,
								customInstructions: hook.customInstructions ?? options?.customInstructions,
								...(replaceInstructions !== undefined ? { replaceInstructions } : {}),
								signal,
							});
							summaryText = generated.summary;
							summaryDetails = generated.details;
							summaryUsage = generated.usage;
						} catch (error) {
							// As in pi: an aborted summary generation cancels the navigation.
							if (error instanceof TauError && error.code === "aborted") {
								cancelled = true;
								return undefined;
							}
							throw error;
						}
					}
					if (signal.aborted) {
						cancelled = true;
						return undefined;
					}

					const destination = target(targetEntry);
					editorText = destination.editorText;
					fromExtension = hook.summary !== undefined;
					planned = true;
					return {
						leafId: destination.leafId,
						...(summaryText
							? {
									branchSummary: {
										summary: summaryText,
										details: summaryDetails,
										usage: summaryUsage,
										fromHook: fromExtension || undefined,
									},
								}
							: {}),
						// pi: the label goes on the summary entry, or on the target when there is no summary.
						...(label ? { label: summaryText ? { text: label } : { text: label, entryId } } : {}),
					};
				},
				options?.signal ? { signal: options.signal } : undefined,
			);
			if (!result.moved) return { cancelled: cancelled || planned };
			await tree?.notify(
				{
					type: "session_tree",
					newLeafId: result.newLeafId,
					oldLeafId: result.oldLeafId,
					summaryEntry: result.summaryEntry,
					fromExtension,
				},
				ctx,
			);
			return editorText !== undefined ? { cancelled: false, editorText } : { cancelled: false };
		},
	};
}
