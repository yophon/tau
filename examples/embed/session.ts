// Where the conversation is kept: one JSONL file per session in a directory of this host's choosing.
import { join } from "node:path";
import { NodeFileSystem } from "@yophon/tau-host-node";
import { type AgentMessage, type Platform, restoreSession, SessionRecorder } from "@yophon/tau-kernel";
import { JsonlSessionRepo } from "@yophon/tau-sessions";

export interface OpenedSession {
	/** Give it to the agent as `session`: every message is appended to the file as it happens. */
	recorder: SessionRecorder;
	/** What the model saw so far. Give it to the agent as `initialMessages`. */
	messages: AgentMessage[];
	/** False for a session that was just created. */
	resumed: boolean;
}

// #region open-session
/** Open the most recent session under `dataDir`, or start a new one. */
export async function openSession(dataDir: string, platform: Platform): Promise<OpenedSession> {
	// The repository reads and writes through a FileSystem; on Node that is host-node's. The third
	// argument is the directory the session files live in, the fourth is recorded in each file's
	// header as the session's working directory.
	const repo = new JsonlSessionRepo(new NodeFileSystem(dataDir), platform, join(dataDir, "sessions"), dataDir);
	// list() returns the sessions most recently active first, and an empty list when there are none.
	const [latest] = await repo.list();
	const store = latest ? await repo.open(latest) : await repo.create();
	// The recorder appends to the store; restoreSession() replays the store into the messages the
	// model is sent. That list starts with a system message, so it is not a count of turns.
	const recorder = await SessionRecorder.open(store);
	const { messages } = await restoreSession(store);
	return { recorder, messages, resumed: latest !== undefined };
}
// #endregion
