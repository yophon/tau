// P112. Like pi's session-manager, append each message. Keep the storage and recovery
// policy here in the host, outside the portable loop. One trusted file per conversation.
// P114: against the public entry. Whether a message ends its run (the loop's info.final) is a column
// of that message's row, written by the same statement, so no exit can separate the two.
import { DatabaseSync } from "node:sqlite";
import {
	type AgentEvent,
	type AgentMessage,
	TauError,
	type ToolResultMessage,
} from "../../packages/kernel/src/index.ts";
import { inspectHistory, type LoopOptions, runLoop } from "../../packages/kernel/src/loop.ts";

export class LoopHost {
	private readonly db: DatabaseSync;
	private active = false;

	constructor(file: string) {
		this.db = new DatabaseSync(file);
		try {
			this.db.exec(
				"CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY, body TEXT NOT NULL, final INTEGER NOT NULL)",
			);
		} catch (error) {
			this.db.close();
			throw error;
		}
	}

	close() {
		this.db.close();
	}

	read() {
		const rows = this.db.prepare("SELECT seq, body, final FROM messages ORDER BY seq").all();
		const history: AgentMessage[] = [];
		let ended = false;
		for (const [index, { seq, body, final }] of rows.entries()) {
			if (seq !== index + 1) throw new TauError("invalid_state", "Broken history");
			if (typeof body !== "string") throw new TauError("invalid_state", "Broken message");
			const message: AgentMessage = JSON.parse(body);
			// A loadout declaration can land before the next prompt does: the run before it stays ended.
			if (message.role !== "system") ended = final === 1;
			history.push(message);
		}
		const { last, pending } = inspectHistory(history);
		return { history, version: rows.length, last, pending, ended };
	}

	// Compare and append in one statement, even if another connection advanced the file.
	private append(version: number, message: AgentMessage, final: boolean) {
		const { changes } = this.db
			.prepare(
				"INSERT INTO messages (seq, body, final) SELECT ?, ?, ? WHERE (SELECT coalesce(max(seq), 0) FROM messages) = ?",
			)
			.run(version + 1, JSON.stringify(message), final ? 1 : 0, version);
		if (changes !== 1) throw new TauError("invalid_state", "Stale history");
	}

	/**
	 * Only after stopping the previous writer and obtaining independent evidence of the outcome.
	 * Never final: what the tool asked for was lost with its result, so the model answers next.
	 */
	reconcile(version: number, result: ToolResultMessage) {
		if (this.active) throw new TauError("invalid_state", "Run still active");
		const state = this.read();
		const next = state.pending[0];
		if (
			state.version !== version ||
			!next ||
			result.role !== "toolResult" ||
			next.id !== result.toolCallId ||
			next.name !== result.toolName
		)
			throw new TauError("invalid_state", "Expected the next missing result at the current version");
		this.append(version, result, false);
	}

	async *run(options: Omit<LoopOptions, "history" | "append">): AsyncGenerator<AgentEvent> {
		if (this.active) throw new TauError("invalid_state", "Run still active");
		const { history, last, pending, ended, version } = this.read();
		if (pending.length) throw new TauError("invalid_state", "Reconcile missing results first");
		if (options.input === undefined && ended) throw new TauError("invalid_state", "Nothing to resume");
		if (options.input !== undefined && last && !ended)
			throw new TauError("invalid_state", "Resume the previous request first");
		let cursor = version;
		this.active = true;
		try {
			// The loop refuses a reply with a repeated call id before this is called, and what its events
			// carry cannot be edited, so the host neither checks the reply again nor copies the events.
			const append: LoopOptions["append"] = (message, { final }) => {
				this.append(cursor, message, final);
				cursor++;
			};
			yield* runLoop({ ...options, history, append });
		} finally {
			this.active = false;
		}
	}
}
