# Composing your own parts: swapping the store, the log, or the loop

The default `Agent` is a skeleton, `AgentCore`, plus three standard parts: the turn loop, the session log, and the tool executor. This page shows how to take only some of them, or replace them with your own implementations. Most hosts (the programs you write that embed tau) do not need this page. Those that do usually want one of two things: to store sessions in their own database, or a smaller bundle.

The smallest composition is an Agent that only chats and runs no tools:

<!-- snippet: examples/embed/compose-parts.ts#chat-only -->
```ts
// Only `loop` is required. Left out, `session` is the standard log and `tools` runs nothing,
// so the tool scheduler is not part of the bundle.
const agent = new AgentCore({ platform, model, transport: scriptedTransport(["Paris."]) }, { loop: createTurnLoop });
```

`AgentCore` is imported from `@yophon/tau-kernel/compose`, and the standard loop `createTurnLoop` from `@yophon/tau-kernel/standard`. In the example, `platform` is `defaultPlatform()`, `model` is `{ id: "scripted" }`, and a scripted model, `scriptedTransport`, answers the requests (see [Testing your host without a key](testing.md)).

The examples on this page come from two scripts you can run as they are, with no key:

```bash
node examples/embed/compose-store.ts
node examples/embed/compose-parts.ts
```

## First decide which kind you need

| What you want to do | How | How much to write |
| --- | --- | --- |
| Store session entries in a database, object storage, or somewhere else | Implement `SessionStore` and give it to the default `Agent`. **No parts need replacing** | Eight methods |
| Store them as local files | Use the ready-made implementation in `@yophon/tau-sessions`; see [Saving and resuming sessions](sessions.md) | Nothing |
| Drop tools, or the full session log, for a smaller bundle | `new AgentCore(options, parts)`, listing only the parts you want | A few lines |
| Manage messages entirely yourself, without entries or branches | Implement `AgentLog` | Three required members |
| Store messages entirely yourself, without an `Agent` object either | Not this page; see [the lightweight loop](loop.md) | |
| Change how a prompt runs | Implement `LoopFactory` | A complete loop; see the end of this page |

## Changing only where entries are stored: `SessionStore`

The standard session log records each message as an **entry** and stores the entries in a `SessionStore`. Each entry has its own `id` and a `parentId` pointing to the entry it follows, so all the entries form a tree: two different continuations from one earlier entry are two **branches**. The store also keeps a **leaf** (`leafId`), the last entry of the branch in use. The chain from the first entry along `parentId` links down to the leaf is the conversation the model sees; entries on other branches stay stored but are not sent to the model.

Without `session`, the Agent uses `InMemorySessionStore`, which keeps everything in memory. To use your own storage, implement this interface:

```ts
interface SessionStore {
	getMetadata(): Promise<SessionMetadata>;
	getLeafId(): Promise<string | null>;
	setLeafId(leafId: string | null): Promise<void>;
	createEntryId(): Promise<string>;
	appendEntry(entry: SessionEntry): Promise<void>;
	getEntry(id: string): Promise<SessionEntry | undefined>;
	getPathToRoot(leafId: string | null): Promise<SessionEntry[]>;
	getEntries(): Promise<SessionEntry[]>;
}
```

The implementation below stores entries in a "table" (an array standing in for a database), one row per entry:

<!-- snippet: examples/embed/compose-store.ts#store -->
```ts
/** Stands in for a database table: one row per entry, the entry kept as JSON text. */
type Table = { sessionId: string; entry: string }[];

class TableSessionStore implements SessionStore {
	private readonly table: Table;
	private readonly sessionId: string;
	// The agent reads every entry back after each write, so they are also kept in memory.
	private readonly entries: SessionEntry[] = [];
	private readonly byId = new Map<string, SessionEntry>();
	private leafId: string | null = null;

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
	}

	async getMetadata(): Promise<SessionMetadata> {
		return { id: this.sessionId, cwd: "/", timestamp: "2026-01-01T00:00:00.000Z" };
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
```

Open an Agent over it. `SessionRecorder` turns messages into entries and writes them to the store, and `restoreSession` rebuilds the conversation so far from the store:

<!-- snippet: examples/embed/compose-store.ts#open -->
```ts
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
```

First one Agent asks a question and names the session. Then the script simulates a process restart: it builds a new store and a new Agent over the same table and keeps asking.

```text
== First process ==
> What is the capital of France?
The capital of France is Paris.
row: chat-1 e1 <- none  message (system)
row: chat-1 e2 <- e1  message (user)
row: chat-1 e3 <- e2  message (assistant)
row: chat-1 e4 <- e3  session_info

== Second process: the same table, a new store and a new agent ==
restored: system, user, assistant
name: Capitals
> And of Italy?
Rome.
request: What is the capital of France? | The capital of France is Paris. | And of Italy?
rows: 6
```

What each method has to do:

| Method | Requirement |
| --- | --- |
| `getMetadata()` | Returns the session's `id`, `cwd` (working directory; give a fixed string if there is none), and `timestamp` (creation time, an ISO string). The other fields are optional. You do not need to maintain the session name here: the kernel reads it from the latest entry that set it, and the `name` given here counts only while there is no such entry |
| `getLeafId()` | The id of the leaf entry of the current branch. Returns `null` for an empty session |
| `setLeafId(leafId)` | Moves the leaf to another entry. The kernel calls it directly when the session switches branches. This is the second write method, and the new leaf must be persisted. The example records it as an entry of `type` `"leaf"`, so a reload ends up on the same branch |
| `createEntryId()` | Returns an id not yet used in this session |
| `appendEntry(entry)` | Stores one entry; called once for each new entry. A new entry becomes the leaf; a `"leaf"` entry instead points the leaf at its `leafId` |
| `getEntry(id)` | Gets an entry by id, or `undefined` if there is none |
| `getPathToRoot(leafId)` | All the entries on the branch from the first entry to `leafId`, from start to end. Returns an empty array for `null` |
| `getEntries()` | Every entry of every branch, in the order they were appended |

Things to watch when you implement it:

- **Reads must be fast.** The standard log calls `getEntries()` and `getMetadata()` after each write, and `getPathToRoot()` before each model request and after loading, switching branches and compaction, to check that `agent.messages` matches the conversation rebuilt from the store. That is why the example keeps a copy in memory and the database only handles writes and loading at startup.
- **Return the same entry objects each time, and do not change them after handing them out.** The log tells "only a few entries were added at the end" by whether the objects are the same, and then updates incrementally. Returning newly parsed objects each time is still correct, but every write then rebuilds everything.
- **A failed write makes the prompt throw.** When `appendEntry` rejects, `prompt()` rejects with the same error, and that message does not count as part of the conversation. See [When things fail](errors.md#when-prompt-throws).
- Entries are plain JSON data, so you can pass them to `JSON.stringify` directly. A message entry has `type` `"message"`; other types include labels, model switches, and compaction records. The store only needs to recognize `"leaf"`, which moves the leaf. Store and return the rest as they are.
- **Loading is asynchronous.** After the Agent is constructed, it loads the session from the store in the background. Reading `agent.sessionManager()` right after construction may give an empty view; `await agent.flush()` first.
- Once `session` is given, what the model sees comes entirely from the entries in the store. `initialMessages` only decides what `agent.messages` shows before the stored session finishes loading.

For opening the most recent session, resuming, and branching, see [Saving and resuming sessions](sessions.md).

## The three parts: `AgentCore`

```ts
import { AgentCore } from "@yophon/tau-kernel/compose";

new AgentCore(options: AgentOptions, parts: AgentParts);

interface AgentParts {
	readonly loop: LoopFactory;
	readonly session?: SessionFactory;
	readonly tools?: ToolExecutionFactory;
}
```

`options` are exactly the constructor options of the default `Agent`, and the resulting object has the same methods (`prompt()`, `steer()`, `abort()`, and so on). `parts` decides which implementations to use:

| Part | What it handles | When left out | Standard implementation |
| --- | --- | --- | --- |
| `loop` | How a prompt runs: requesting the model, reading the stream, scheduling tool batches, handling steering and follow-up messages | Required | `createTurnLoop`, imported from `@yophon/tau-kernel/standard` |
| `session` | The session log: how messages are stored and where `agent.messages` comes from | The standard log, `createSessionLog` | `createSessionLog`, imported from `@yophon/tau-kernel/compose` |
| `tools` | The tool executor: argument checks, the checks before approval, parallel and sequential runs, timeouts | `noToolExecution`, which runs no tools | `batchToolExecution`, imported from `@yophon/tau-kernel/standard` |

The default `Agent` is exactly the composition `{ loop: createTurnLoop, session: createSessionLog, tools: batchToolExecution }`. There are two entry points because of bundling: `/compose` itself does not reference the standard loop or the tool scheduling code, so only what you import from `/standard` ends up in the bundle.

Each part is created once when the Agent is constructed and cannot be replaced afterwards.

An Agent without a tool executor declares no tools to the model. Tools given to it are refused at construction instead of silently doing nothing:

<!-- snippet: examples/embed/compose-parts.ts#chat-only-tools -->
```ts
try {
	// Tools given to an agent that cannot run them are refused when it is built.
	new AgentCore({ platform, model, transport: scriptedTransport([]), tools: [add] }, { loop: createTurnLoop });
} catch (error) {
	if (error instanceof TauError) console.log(`${error.code}: ${error.message}`);
}
```

Output:

```text
unsupported: AgentOptions.tools (add): this agent runs no tools — its tool execution or loop declares none — so the model would never see them
```

When the model sends a tool call even though no tools were declared, the call gets the error result `This agent runs no tools: <tool name>`, and the conversation stays consistent.

## Replacing the session log: `AgentLog`

`SessionStore` changes where entries are stored. If you do not want entries and branches at all, only "store a message when it arrives and give the messages back when asked", replace the log itself: `parts.session` is a factory function that returns an `AgentLog`.

<!-- snippet: examples/embed/compose-parts.ts#array-log -->
```ts
/** A session log with the three required members: the messages, in an array. */
const stored: AgentMessage[] = [];
const arrayLog: SessionFactory = ({ seed }) => {
	// `seed` is AgentOptions.initialMessages.
	let messages: readonly AgentMessage[] = Object.freeze([...seed]);
	const log: AgentLog = {
		// A new frozen array after each write: a reader of the old one never sees it change.
		get messages() {
			return messages;
		},
		// Resolve once the message is stored and part of `messages`. Reject, and the run rejects.
		// Storing cannot fail halfway here, so the second argument (onRecorded) is not needed.
		async record(message) {
			stored.push(message);
			messages = Object.freeze([...messages, message]);
			return String(messages.length);
		},
		// Nothing is written in the background here, so there is nothing to wait for.
		async flushWrites() {},
	};
	return log;
};

const agent = new AgentCore(
	{
		platform,
		model,
		transport: scriptedTransport([{ toolCalls: [{ name: "add", arguments: { a: 2, b: 40 } }] }, "2 + 40 = 42."]),
		tools: [add],
	},
	{ loop: createTurnLoop, session: arrayLog, tools: batchToolExecution },
);
```

Output:

```text
> What is 2 + 40?
[tool result] 42
2 + 40 = 42.
stored: system, user, assistant, toolResult, assistant
```

The factory receives `{ session, seed, platform, onBranchLoaded }`: `seed` is `initialMessages` from the constructor options, `session` is `session` from the constructor options (your own log can ignore it), and only a log that implements branches needs to call `onBranchLoaded`.

There are only three required members, enough for prompts, replies, tool calls, and cancellation:

| Required member | Requirement |
| --- | --- |
| `messages` | The conversation the model sees, read-only. Once `record()` for a message resolves, the message must be in this array |
| `record(message, onRecorded?)` | Stores one message, in call order, and resolves to the message's id (any string) once it is stored. When it rejects, the prompt in progress throws the same error. `onRecorded` is for a log where "the message is stored, but `record()` may still reject" (for example, it reads the message back after storing it, and the read can fail): call it the moment the message is stored. If you do not call it, the kernel treats a rejected `record()` as not stored, puts the queued input back in the queue, and hands it over again next time, which creates a duplicate. A log whose `record()` rejects only when nothing was stored can ignore it |
| `flushWrites()` | Waits for all writes still in progress to finish. A log with no background writes returns at once |

The other eleven members are optional, and each one backs a group of features. When the log lacks a member, an entry point that needs it to complete a write throws or rejects with a `TauError` with `code` `"unsupported"`, and the message names the missing member, so no write is silently dropped. A few entry points degrade instead of failing; the table below covers each one.

<!-- snippet: examples/embed/compose-parts.ts#unsupported -->
```ts
// What needs a member the log does not have is refused, by name, instead of being dropped.
try {
	agent.sessionManager();
} catch (error) {
	if (error instanceof TauError) console.log(`${error.code}: ${error.message}`);
}
await agent.setSessionName("Sums").catch((error: TauError) => console.log(`${error.code}: ${error.message}`));
// A model switch needs no entry: it takes effect, and this log just keeps no record of it.
agent.setModel("another-model");
console.log(`model: ${agent.model}`);
```

Output:

```text
unsupported: This agent's session log has no sessionManager (AgentLog)
unsupported: This agent's session log has no appendEntry (AgentLog)
model: another-model
```

| Optional member | What it handles | Without it |
| --- | --- | --- |
| `background(write)` | Takes over a write nobody waits for; a failure is thrown at the next `flushWrites()` | While the Agent is idle, an extension's `api.sendMessage`, `api.appendEntry`, and `api.setLabel` throw `unsupported`. `sendMessage` during a run goes through the queue, and `sendMessage` with `deliverAs: "nextTurn"` is only held, so neither is affected |
| `appendEntry(draft)` | Writes entries that are not messages: session names, labels, usage, extensions' custom data | `agent.setSessionName()`, `setLabel()`, `appendUsage()`, and an extension's `api.appendEntry` throw or reject with `unsupported`. The extension context has no `ctx.appendUsage` |
| `sessionManager()` | The read-only session view for extensions and the host | `agent.sessionManager()` and `setLabel()` throw or reject with `unsupported`. The extension context has no `ctx.sessionManager`, and `api.getSessionName()` returns `undefined` |
| `entryIdOf(message)` | The entry id for a message | `agent.entryIdOf()` returns `undefined` without an error |
| `sessionUsage` | Cumulative usage for the whole session | `agent.getSessionUsage()` throws `unsupported` |
| `appendCompaction(result)` | Writes a compaction so the conversation starts from the summary | `agent.appendCompaction()` rejects with `unsupported`. The extension context has no `ctx.appendCompaction`, and the compaction extension cannot write its result |
| `appendContextEdit(targetId, replacement)` | Removes an entry from the model's context or replaces its content | `agent.appendContextEdit()` rejects with `unsupported`. The extension context has no `ctx.appendContextEdit`, and without it the retry extension does not retry |
| `moveLeaf(plan, signal)` | Switches session branches | `agent.moveLeaf()` rejects with `unsupported` |
| `activePath` | The entries of the current branch, used when the log calls `onBranchLoaded` to restore the tool set the branch recorded | Nothing is restored; the tools the host gave stay in use |
| `assertTranscriptMatchesLog()` | Checks before each request that `messages` matches the conversation rebuilt from the log | The `verifyTranscript` constructor option defaults to `false`. Passing `true` explicitly makes constructing the Agent throw `unsupported` |
| `recoverInterruptedBatch()` | Fills in results when the previous run was interrupted and left tool calls without results | No error. The kernel finds the last batch of calls lacking results in `messages` itself and uses `record()` to add "execution status unknown" error results |

One more place does not fail: when the log has no `appendEntry` or `background`, `setModel()` and `setThinkingLevel()` still take effect; they just leave no record of the switch.

A host that only needs to store messages can get by with the three required members. The two common extensions ask more of the log: the retry extension needs `appendContextEdit`; the compaction extension needs `appendCompaction` and `sessionManager()` (it reads the current branch from the session view), and its recovery after an overflow also needs `appendContextEdit`. If you want them, it is less work to keep the standard log and replace only the `SessionStore`.

## Replacing the tool executor and the loop

These two rarely need replacing. This section only says that you can and where to look.

**The tool executor** is a `ToolExecutionFactory`: it receives the platform, the extension registry, the scheduling options, and a function that commits results, and returns three methods, `runSequential`, `runParallel`, and `runNested`, plus a `runsTools` flag. An executor whose `runsTools` is `true` must also bring `createNestedCalls` (imported from `/compose`); otherwise constructing the Agent throws `invalid_options`. The types are defined in [`agent-parts.ts`](../../../packages/kernel/src/agent-parts.ts), and the standard implementation is [`batch-tools.ts`](../../../packages/kernel/src/batch-tools.ts).

**The loop** is a `LoopFactory`: `(ports, settings) => LoopDriver`. A `LoopDriver` has two methods, `prompt(input, signal)` and `resume(signal)`, each an async generator that yields `AgentEvent`s. `ports` is a set of narrow interfaces the kernel hands the loop (input queue, session, commit, model, tools, extension hooks, run boundaries); claiming and releasing the Agent, cancellation, and wrap-up remain the job of `AgentCore`.

**After a cancel, the loop must end on its own.** Once `signal` fires, the generator has to stop requesting the model, settle the tool calls it has already started, and return. When the host leaves the `for await` early, the kernel fires the same signal and then reads the generator to its end, with nobody watching the events it yields; a loop that still yields text deltas (`text_delta` and so on) after the cancel is closed on the spot. When you read the model's stream with `pullResponse()`, exported from `/compose`, pass `signal` as its last argument so that a cancel reaches the stream.

The loop is trusted host code, and the kernel does not isolate it. The contract is in [`loop-contract.ts`](../../../packages/kernel/src/loop-contract.ts), the standard loop is [`turn-loop.ts`](../../../packages/kernel/src/turn-loop.ts), and a small loop that does only one round of question and answer is in [`test-fixtures/mini-agent/mini.ts`](../../../test-fixtures/mini-agent/mini.ts).

A loop factory can carry a `capabilities` property that declares what the loop supports:

| Member | When declared `false` (or absent from the list) |
| --- | --- |
| `steering` | `agent.steer()` rejects with `unsupported`, and the message is not queued |
| `followUp` | `agent.followUp()` rejects with `unsupported`, and the message is not queued |
| `tools` | No tools are declared to the model, and `tools` passed in the constructor options are refused |
| `events` | A list of event names saying which extension events this loop fires. When the host gives the same declaration to an assembly plan from `@yophon/tau-assembly`, extension entries that need events outside the list cannot be assembled: optional entries are skipped, and a required entry makes the whole assembly throw |

Only explicitly declared members count. A member that is not declared is treated as supported.

## Bundle size

For the size of each entry point bundled into one file, see [Choosing an entry point](../guide/entry-points.md#bundle-size-of-each-entry-point). Beyond that table, composing your own parts adds one more combination:

| Composition | Minified | Minified and gzipped |
| --- | ---: | ---: |
| `AgentCore` with a minimal loop of your own, the standard log, no tool execution | 52,922 | 16,555 |
| `AgentCore` with the standard loop, the standard log, no tool execution | 63,831 | 19,960 |
| The default `Agent` (for comparison) | 80,033 | 25,241 |

Sizes are in bytes. The numbers change between versions; run `node scripts/review/kernel-size.mjs` from the repository root to measure them again.

## Related

- [Choosing an entry point](../guide/entry-points.md)
- [Saving and resuming sessions](sessions.md): storing sessions as files, opening the most recent session, branches
- [The lightweight loop](loop.md): using tau without an `Agent` object
- [When things fail](errors.md): what the host sees when a store write fails
- [The standard assembly](standard-assembly.md): the opposite direction, installing approvals, compaction, and retries in one step
