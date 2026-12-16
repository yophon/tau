// The shape every file in scenarios/ exports. The page runs one scenario twice, side by side: once
// with the lightweight loop and once with the default Agent (run.ts).
import type { RetryEvent } from "@yophon/tau-ext-retry";
import type { Extension, Tool } from "@yophon/tau-kernel";
import type { ScriptedReply } from "@yophon/tau-kernel/testing";
import type { ApprovalHandler } from "@yophon/tau-permissions";

/** A text of the page in both languages. Words between backticks are shown as code. */
export interface Text {
	en: string;
	zh: string;
}

/** What the page hands to the extensions of the Agent column. */
export interface Host {
	/** Shows the Allow and Decline buttons and resolves with the click. */
	ask: ApprovalHandler;
	/** Lists a retry event in the Agent column. */
	onRetryEvent: (event: RetryEvent) => void;
}

export interface Scenario {
	id: "answer" | "tool" | "retry" | "approval" | "cancel";
	title: Text;
	summary: Text;
	/** One sentence above each column: what this way of running does with the scenario. */
	notes: { loop: Text; agent: Text };
	/** What the user asks. */
	prompt: string;
	/** The model's script: the n-th request gets the n-th reply. Called once per column. */
	replies: () => ScriptedReply[];
	/** The tools the model may call. Called once per column, so each has its own data. */
	tools: () => Tool[];
	/** Extensions for the Agent column only: the lightweight loop takes none. */
	extensions?: (host: Host) => Extension[];
}
