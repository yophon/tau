// Navigating the session tree (P50: split out of agent.ts; pi navigateTree): summarize the
// branch being left, move the leaf, record the branch summary, rebuild the conversation. The
// summary comes from a session_before_tree handler or the caller's summarizer (P74: was the
// P67 seam's summarizeBranch; @yophon/tau-ext-compaction's Compaction.summarizer makes one);
// without either the leaf moves without one.

import type { AgentInternals } from "./agent-internals.ts";
import { SessionError, TauError } from "./errors.ts";
import type { TreePreparation } from "./extensions.ts";
import { type Usage, userContentText } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import type { SessionEntry, SessionStore } from "./session.ts";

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

/** What a navigation reads from the agent (live: getters and forwarding methods). */
export type NavigationHost = Pick<
	AgentInternals,
	| "enqueueWrite"
	| "extensionContext"
	| "extensions"
	| "flushWrites"
	| "priced"
	| "refresh"
	| "restoreToolsFromTranscript"
	| "session"
>;

/** Entries selected for branch summarization. */
export interface CollectEntriesResult {
	/** Entries to summarize in chronological order. */
	entries: SessionEntry[];
	/** Deepest common ancestor between the previous leaf and target entry. */
	commonAncestorId: string | null;
}

/**
 * Collect the entries a navigation leaves behind (pi collectEntriesForBranchSummary, P67: moved
 * here from branch.ts, whose summarization went to @yophon/tau-ext-compaction).
 */
export async function collectEntriesForBranchSummary(
	store: SessionStore,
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

/** Agent.navigateTo's work, inside the operation it holds (abort cancels through `signal`). */
export async function runNavigation(
	host: NavigationHost,
	entryId: string,
	signal: TauAbortSignal,
	options:
		| {
				summarize?: boolean;
				customInstructions?: string;
				replaceInstructions?: boolean;
				label?: string;
				summarizer?: BranchSummarizer;
		  }
		| undefined,
): Promise<{ cancelled: boolean; editorText?: string }> {
	await host.flushWrites();
	const store = host.session.store;
	const oldLeafId = await store.getLeafId();
	if (oldLeafId === entryId) return { cancelled: false };
	const targetEntry = await store.getEntry(entryId);
	if (!targetEntry) throw new SessionError("not_found", `Entry ${entryId} not found`);

	const ctx = host.extensionContext();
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
	const hook = host.extensions ? await host.extensions.runSessionBeforeTree({ preparation, signal }, ctx) : {};
	if (hook.cancel || signal.aborted) return { cancelled: true };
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
			if (error instanceof TauError && error.code === "aborted") return { cancelled: true };
			throw error;
		}
	}
	if (signal.aborted) return { cancelled: true };

	// pi: a user or custom message goes back to the editor; the leaf moves to its parent.
	let leafId: string | null = entryId;
	let editorText: string | undefined;
	if (targetEntry.type === "message" && targetEntry.message.role === "user") {
		leafId = targetEntry.parentId;
		editorText = userContentText(targetEntry.message.content);
	} else if (targetEntry.type === "custom_message") {
		leafId = targetEntry.parentId;
		editorText = userContentText(targetEntry.content);
	}

	const fromExtension = hook.summary !== undefined;
	const summaryEntry = await host.enqueueWrite(async () => {
		const entry = await host.session.moveTo(
			leafId,
			summaryText
				? {
						summary: summaryText,
						details: summaryDetails,
						usage: summaryUsage && host.priced(summaryUsage),
						fromHook: fromExtension || undefined,
					}
				: undefined,
		);
		// pi: the label goes on the summary entry, or on the target when there is no summary.
		if (label) {
			const labelled = summaryText ? entry?.id : entryId;
			if (labelled) await host.session.appendLabel(labelled, label);
		}
		await host.refresh();
		host.restoreToolsFromTranscript();
		return entry;
	});
	const newLeafId = await store.getLeafId();
	await host.extensions?.notifySessionTree({ newLeafId, oldLeafId, summaryEntry, fromExtension }, ctx);
	return editorText !== undefined ? { cancelled: false, editorText } : { cancelled: false };
}
