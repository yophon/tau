// Moving the session's leaf (P78, D78): the mechanism under /tree — pi's SessionManager.branch and
// branchWithSummary, inside the agent's operation lock. Everything a navigation decides (which entry
// a selection leads to, the branch summary, the label, the text that goes back to an editor, the
// session_before_tree / session_tree events) is @yophon/tau-sessions' createTreeNavigation; it was
// this file's runNavigation from P50 (split out of agent.ts) to P77b. P113: the move is the session
// log's (AgentLog.moveLeaf): the standard log's SessionCoordinator.moveLeaf does it inside its own
// writer, with its own recorder (runLeafMove here until P112), and this file keeps the types.

import type { Usage } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import type { SessionEntry, SessionStore } from "./session.ts";

/** A move of the session's leaf (P78): where it goes, and what is written with it. */
export interface LeafMove {
	/** The entry the leaf moves to; null = before the first entry. */
	leafId: string | null;
	/** Written at the new position as a branch_summary entry; the leaf then sits on it. */
	branchSummary?: { summary: string; details?: unknown; usage?: Usage; fromHook?: boolean };
	/** A label written after the move: on `entryId`; without one, on the branch_summary entry this move writes, if it writes one. */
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
