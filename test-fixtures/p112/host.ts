// P112. Like pi's session-manager, append each message. Keep the storage and recovery
// policy here in the host, outside the portable loop. One trusted file per conversation.
import { DatabaseSync } from "node:sqlite";
import {
	type AgentEvent,
	type AgentMessage,
	TauError,
	type ToolResultMessage,
} from "../../packages/kernel/src/index.ts";
import { inspectHistory, type LoopOptions, runLoop } from "../p111/loop.ts";

export class LoopHost {
	private readonly db: DatabaseSync;
	private active = false;

	constructor(file: string) {
		this.db = new DatabaseSync(file);
		try {
			this.db.exec("CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY, body TEXT)");
		} catch (error) {
			this.db.close();
			throw error;
		}
	}

	close() {
		this.db.close();
	}

	read() {
		const rows = this.db.prepare("SELECT seq, body FROM messages ORDER BY seq").all();
		const history: AgentMessage[] = [];
		let marked = false;
		for (const [index, { seq, body }] of rows.entries()) {
			if (seq !== index + 1) throw new TauError("invalid_state", "Broken history");
			if (body === null) {
				marked = true;
				continue;
			}
			if (typeof body !== "string") throw new TauError("invalid_state", "Broken message");
			const message: AgentMessage = JSON.parse(body);
			// A loadout declaration can land before the next prompt does.
			if (message.role !== "system") marked = false;
			history.push(message);
		}
		const { last, pending } = inspectHistory(history);
		const ended = !pending.length && (last?.role === "assistant" || marked);
		return { history, version: rows.length, last, pending, ended };
	}

	// Compare and append in one statement, even if another connection advanced the file.
	private append(version: number, message: AgentMessage | null) {
		const { changes } = this.db
			.prepare("INSERT INTO messages (seq, body) SELECT ?, ? WHERE (SELECT coalesce(max(seq), 0) FROM messages) = ?")
			.run(version + 1, message === null ? null : JSON.stringify(message), version);
		if (changes !== 1) throw new TauError("invalid_state", "Stale history");
	}

	/** Only after stopping the previous writer and obtaining independent evidence of the outcome. */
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
		this.append(version, result);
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
			const append = (message: AgentMessage) => {
				// Duplicate ids would make a receipt ambiguous. Reject them before dispatch.
				if (message.role === "assistant") inspectHistory([message]);
				this.append(cursor, message);
				cursor++;
			};
			for await (const event of runLoop({ ...options, history, append })) {
				if (event.type === "agent_end" && event.messages.at(-1)?.role === "toolResult") this.append(cursor, null);
				// The driver still needs the original call after yielding these events.
				yield event.type === "assistant_message" || event.type === "tool_start" ? structuredClone(event) : event;
			}
		} finally {
			this.active = false;
		}
	}
}
