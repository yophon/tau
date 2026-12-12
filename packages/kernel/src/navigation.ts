// Moving the session's leaf (P78, D78): the mechanism under /tree — pi's SessionManager.branch and
// branchWithSummary, inside the agent's operation lock. Everything a navigation decides (which entry
// a selection leads to, the branch summary, the label, the text that goes back to an editor, the
// session_before_tree / session_tree events) is @yophon/tau-sessions' createTreeNavigation; it was
// this file's runNavigation from P50 (split out of agent.ts) to P77b.

import type { AgentInternals } from "./agent-internals.ts";
import type { Usage } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import type { SessionEntry, SessionStore } from "./session.ts";

/** A move of the session's leaf (P78): where it goes, and what is written with it. */
export interface LeafMove {
	/** The entry the leaf moves to; null = before the first entry. */
	leafId: string | null;
	/** Written at the new position as a branch_summary entry; the leaf then sits on it. */
	branchSummary?: { summary: string; details?: unknown; usage?: Usage; fromHook?: boolean };
	/** A label written after the move: on `entryId`, or on the branch_summary entry this move writes when absent. */
	label?: { text: string; entryId?: string };
}

export interface LeafMoveResult {
	/** False when the plan returned undefined or the operation was aborted before the move was written. */
	moved: boolean;
	oldLeafId: string | null;
	newLeafId: string | null;
	/** The branch_summary entry the move wrote. */
	summaryEntry?: SessionEntry;
}

/** What a plan sees: the leaf under the lock (pending writes flushed), the operation's signal, the log to read. */
export interface LeafMoveState {
	oldLeafId: string | null;
	signal: TauAbortSignal;
	store: Pick<SessionStore, "getEntry" | "getPathToRoot" | "getEntries">;
}

/** What a move reads from the agent (live: getters and forwarding methods). */
export type NavigationHost = Pick<AgentInternals, "enqueueWrite" | "flushWrites" | "refreshBranch" | "session">;

/** Agent.moveLeaf's work, inside the operation it holds (abort cancels through `signal`). */
export async function runLeafMove(
	host: NavigationHost,
	plan: (state: LeafMoveState) => LeafMove | undefined | Promise<LeafMove | undefined>,
	signal: TauAbortSignal,
): Promise<LeafMoveResult> {
	await host.flushWrites();
	const store = host.session.store;
	const oldLeafId = await store.getLeafId();
	const move = await plan({ oldLeafId, signal, store });
	if (!move || signal.aborted) return { moved: false, oldLeafId, newLeafId: oldLeafId };
	const summaryEntry = await host.enqueueWrite(async () => {
		let entry: SessionEntry | undefined;
		const before = host.session.currentLeafId;
		try {
			entry = await host.session.moveTo(move.leafId, move.branchSummary);
			const labelled = move.label?.entryId ?? entry?.id;
			if (move.label && labelled) await host.session.appendLabel(labelled, move.label.text);
		} catch (error) {
			// A leaf move is persistent even if a later summary or label failed.
			// Preserve the write error. A failed refresh is retried at the next flush.
			if (host.session.currentLeafId !== before) await host.refreshBranch().catch(() => undefined);
			throw error;
		}
		await host.refreshBranch();
		return entry;
	});
	const newLeafId = await store.getLeafId();
	return { moved: true, oldLeafId, newLeafId, ...(summaryEntry ? { summaryEntry } : {}) };
}
