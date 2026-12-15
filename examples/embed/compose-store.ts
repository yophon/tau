// Keeping a session somewhere of your own: a SessionStore over a table of rows, given to the
// default Agent as `session`. Nothing of the agent is replaced; only where its entries live.
// Run: node examples/embed/compose-store.ts
// The model is scripted, so this needs no API key and prints the same text every time.
import {
	Agent,
	defaultPlatform,
	messageText,
	restoreSession,
	type SessionEntry,
	type SessionMetadata,
	SessionRecorder,
	type SessionStore,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";

// #region store
/** Stands in for a database table: one row per entry, the entry kept as JSON text. */
type Table = { sessionId: string; entry: string }[];

class TableSessionStore implements SessionStore {
	private readonly table: Table;
	private readonly sessionId: string;
	// The agent reads every entry back after each write, so they are also kept in memory.
	private readonly entries: SessionEntry[] = [];
	private readonly byId = new Map<string, SessionEntry>();
	private leafId: string | null = null;
	private name: string | undefined;

	constructor(table: Table, sessionId: string) {
		this.table = table;
		this.sessionId = sessionId;
		for (const row of table) {
			if (row.sessionId === sessionId) this.remember(JSON.parse(row.entry) as SessionEntry);
		}
	}

	private remember(entry: SessionEntry): void {
		this.entries.push(entry);
		this.byId.set(entry.id, entry);
		// The leaf is the end of the branch in use. A new entry becomes the leaf; an entry of type
		// "leaf" is a pointer that moves it to another entry (or to null, before the first entry).
		this.leafId = entry.type === "leaf" ? entry.leafId : entry.id;
		// The session's name is read from the metadata, so the store keeps track of the entries that set it.
		if (entry.type === "session_info") this.name = entry.name;
	}

	async getMetadata(): Promise<SessionMetadata> {
		return { id: this.sessionId, cwd: "/", timestamp: "2026-01-01T00:00:00.000Z", name: this.name };
	}

	async getLeafId(): Promise<string | null> {
		return this.leafId;
	}

	/** The second write: called when the session switches to another branch. Stored as an entry here, so a reload ends up on the same branch. */
	async setLeafId(leafId: string | null): Promise<void> {
		const id = await this.createEntryId();
		await this.appendEntry({ type: "leaf", id, parentId: null, timestamp: new Date().toISOString(), leafId });
	}

	/** An id no other entry of this session has. */
	async createEntryId(): Promise<string> {
		return `e${this.entries.length + 1}`;
	}

	/** Called for every new entry. When it rejects, the run that was writing rejects with the same error. */
	async appendEntry(entry: SessionEntry): Promise<void> {
		this.table.push({ sessionId: this.sessionId, entry: JSON.stringify(entry) });
		this.remember(entry);
	}

	async getEntry(id: string): Promise<SessionEntry | undefined> {
		return this.byId.get(id);
	}

	/** The entries from the first one down to `leafId`, following parentId: one branch of the tree. */
	async getPathToRoot(leafId: string | null): Promise<SessionEntry[]> {
		const path: SessionEntry[] = [];
		for (let id = leafId; id !== null; ) {
			const entry = this.byId.get(id);
			if (!entry) throw new Error(`Entry ${id} is missing`);
			path.unshift(entry);
			id = entry.parentId;
		}
		return path;
	}

	/** Every entry of every branch, in the order they were appended. Return the same objects each time. */
	async getEntries(): Promise<SessionEntry[]> {
		return [...this.entries];
	}
}
// #endregion

const platform = defaultPlatform();

// #region open
/** An agent over the session `sessionId` of `table`: a new session when the table has no rows for it. */
async function openAgent(table: Table, sessionId: string, replies: ScriptedReply[]) {
	const store = new TableSessionStore(table, sessionId);
	// The recorder turns messages into entries and appends them to the store.
	const session = await SessionRecorder.open(store);
	// What the stored entries add up to: the conversation so far. Empty for a new session.
	const { messages } = await restoreSession(store);
	const transport = scriptedTransport(replies);
	const agent = new Agent({
		platform,
		model: { id: "scripted" },
		transport,
		systemPrompt: "Answer in one sentence.",
		session,
		initialMessages: messages,
	});
	return { agent, transport };
}
// #endregion

async function ask(agent: Agent, input: string): Promise<void> {
	console.log(`> ${input}`);
	for await (const event of agent.prompt(input)) {
		if (event.type === "text_delta") process.stdout.write(event.delta);
	}
	console.log();
}

const table: Table = [];

console.log("== First process ==");
{
	const { agent } = await openAgent(table, "chat-1", ["The capital of France is Paris."]);
	await ask(agent, "What is the capital of France?");
	await agent.setSessionName("Capitals");
}
// One row per entry. A message is stored as an entry of type "message".
for (const row of table) {
	const entry = JSON.parse(row.entry) as SessionEntry;
	const what = entry.type === "message" ? `message (${entry.message.role})` : entry.type;
	console.log(`row: ${row.sessionId} ${entry.id} <- ${entry.parentId ?? "none"}  ${what}`);
}

console.log("\n== Second process: the same table, a new store and a new agent ==");
{
	const { agent, transport } = await openAgent(table, "chat-1", ["Rome."]);
	console.log(`restored: ${agent.messages.map((message) => message.role).join(", ")}`);
	// The agent loads the session from the store in the background. flush() waits for that (and for
	// any pending write); before it, the session view may still be empty.
	await agent.flush();
	console.log(`name: ${agent.sessionManager().getSessionName()}`);
	await ask(agent, "And of Italy?");
	// The request was built from the stored entries: the model saw the first question and its answer.
	const sent = transport.requests[0].messages.filter((message) => message.role !== "system");
	console.log(`request: ${sent.map(messageText).join(" | ")}`);
	console.log(`rows: ${table.length}`);
}
