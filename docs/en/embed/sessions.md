# Saving and resuming sessions

A session is the complete record of a conversation. This page explains how to save a session to a file, pick the conversation up again after your program restarts, go back to an earlier point and try again, and what happens when you reopen a session after the process exited in the middle of a tool call.

By default, `Agent` keeps the session in its own memory, and it is gone when the process exits. To keep it, give `Agent` a `session`. The function below opens the most recent session in a directory, or creates one if there is none. It comes from the notes assistant example, `examples/embed/session.ts`. `dataDir` is the absolute path of a directory the host chooses, `join` comes from `node:path`, and the return type `OpenedSession` is the example's own `{ recorder, messages, resumed }`. The other names come from three packages: `NodeFileSystem` from `@yophon/tau-host-node`, `JsonlSessionRepo` from `@yophon/tau-sessions`, and `SessionRecorder`, `restoreSession` and `Platform` from `@yophon/tau-kernel`.

<!-- snippet: examples/embed/session.ts#open-session -->
```ts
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
```

Then pass the result to `Agent`:

```ts
const session = await openSession(dataDir, platform);
const agent = new Agent({
	platform,
	model,
	transport,
	session: session.recorder,
	initialMessages: session.messages,
});
```

From then on, each message is written to the file as it is produced. On the next start, open the session with the same function and the conversation continues where it left off.

## Three objects

| Object | Comes from | Role |
|---|---|---|
| Repository (`JsonlSessionRepo`) | `@yophon/tau-sessions` | All the sessions in one directory: list, create, open, delete, copy |
| Store (`SessionStore`) | Returned by the repository's `create()` or `open()` | The entries of one session. Here it is a JSONL file with one entry per line |
| Recorder (`SessionRecorder`) | `@yophon/tau-kernel` | Appends entries to a store. `Agent` writes the session through it |

There is also a function, `restoreSession(store)`. It replays the entries of the store's current branch into the list of messages sent to the model, and returns `{ messages, name? }`.

## Repository constructor arguments

<!-- snippet: examples/embed/sessions-resume.ts#repo -->
```ts
// A repository is the sessions of one directory. Its arguments: the file system it reads and
// writes through (on Node, host-node's), the platform (for ids), the directory the session files
// go in, and the working directory recorded in each file's header.
const repo = new JsonlSessionRepo(new NodeFileSystem(dataDir), platform, sessionsDir, dataDir);
```

| Argument | Meaning |
|---|---|
| `fs` | The file system capability used to read and write files. On Node.js, use `NodeFileSystem` from `@yophon/tau-host-node`; in a browser, use the implementation from `@yophon/tau-host-browser` |
| `platform` | The platform object, used to generate session ids and entry ids |
| `sessionsDir` | The directory the session files live in. Each session is one file, named `<creation time>_<session id>.jsonl` |
| `cwd` | The working directory recorded in the header of each session file. It is only a record and does not affect where the files are stored |

Repository methods:

| Method | What it does |
|---|---|
| `list()` | All the sessions in the directory, most recently active first. Returns an empty array when the directory does not exist; files that cannot be read are skipped |
| `create(options?)` | Creates a session and returns its store. **No file exists yet**: the file appears when the first message is written. Entries written before that (a name, for example) stay in memory and reach the disk together with the first message. So a new session that has never been prompted leaves no file, and if the process exits at that point, any name you gave it is lost |
| `open(metadata)` | Opens one of the items `list()` returned and returns its store |
| `delete(metadata)` | Deletes the session file |
| `fork(source, options?)` | Copies a session into a new, independent session. With no options it copies every entry, including all branches. With `entryId` it copies a single path: by default (`position: "before"`) the entry must be a user message, and the copy stops just before it, without that message; `position: "at"` copies up to and including the entry |
| `importFile(path)` | Copies a session file from elsewhere into this directory and opens it |

Each item `list()` returns (a `SessionMetadata`) always has `id`, `cwd`, `timestamp` (creation time), `modified` (time of the most recent activity), `filePath` and `messageCount` (the number of message entries in the file, counting all branches and system messages). Three more fields may be `undefined`: `name` (the session name, absent if the session was never named), `firstMessage` (the first user message with text, trimmed of leading and trailing whitespace and cut to 500 characters; absent if there is no such message), and `parentSession` (the source of a copy, present only on sessions made by `fork()`). That is enough to build a "past sessions" list.

If you do not need files and only want to manage several sessions in memory, use `InMemorySessionRepo` from the same package. It has the same `create`, `open`, `list`, `delete` and `fork`, with two differences: it has no `importFile()`, and `list()` returns sessions in creation order rather than by most recent activity, so "the first item is the most recent session" does not hold for it.

## Creating, resuming, managing

The example below simulates two starts of a program. It comes from `examples/embed/sessions-resume.ts`. Each start builds the agent from a store with the same function:

<!-- snippet: examples/embed/sessions-resume.ts#agent -->
```ts
async function agentOver(store: Awaited<ReturnType<typeof repo.create>>, replies: ScriptedReply[]): Promise<Agent> {
	// The recorder appends to the store. restoreSession() replays the store into the messages the
	// model is sent; a new store gives an empty list.
	const recorder = await SessionRecorder.open(store);
	const { messages } = await restoreSession(store);
	return new Agent({
		platform,
		model: { id: "scripted" },
		transport: scriptedTransport(replies),
		systemPrompt: "Answer in one short sentence.",
		// With `session`, every message is written to the store as it happens and each request is
		// built from the store. `initialMessages` only fills `agent.messages` until the first run.
		session: recorder,
		initialMessages: messages,
	});
}
```

On the first start, create a session and ask two questions:

<!-- snippet: examples/embed/sessions-resume.ts#create -->
```ts
// create() makes a store but no file: the file appears when the first message is written.
const created = await repo.create();
console.log(`files after create(): ${filesOnDisk()}`);
const first = await agentOver(created, ["Paris.", "About two million."]);
await print(first.prompt("What is the capital of France?"));
await print(first.prompt("How many people live there?"));
// A session can carry a name; list() reports it.
await first.setSessionName("Geography");
console.log(`files after two questions: ${filesOnDisk()}`);
```

On the second start, open the most recent session and ask again. The request the model receives contains all the earlier questions and answers:

<!-- snippet: examples/embed/sessions-resume.ts#resume -->
```ts
// list() returns what the directory holds, most recently active first.
const [latest] = await repo.list();
console.log(
	`latest session: "${latest.name}", ${latest.messageCount} messages, first question: "${latest.firstMessage}"`,
);
const store = await repo.open(latest);
const second = await agentOver(store, [
	// A scripted reply can be a function of the request: this one reports what the model was sent.
	(request) => {
		const questions = request.messages.filter((message) => message.role === "user").map(messageText);
		return `You asked ${questions.length} questions; the first was "${questions[0]}".`;
	},
]);
// The restored messages start with a system message (the prompt and the tool declarations), so
// their count is not the number of turns.
console.log(`restored: ${second.messages.map((message) => message.role).join(", ")}`);
await print(second.prompt("What have I asked you so far?"));
```

Copying and deleting:

<!-- snippet: examples/embed/sessions-resume.ts#manage -->
```ts
// A copy that continues separately; the original is untouched.
const fork = await repo.fork(latest);
await (await SessionRecorder.open(fork)).setName("Geography (copy)");
const names = (await repo.list()).map((session) => session.name);
console.log(`sessions: ${names.sort().join(", ")}`);
await repo.delete(await fork.getMetadata());
console.log(`after delete: ${(await repo.list()).length} session`);
```

The output of the whole example follows. Note that the directory holds no file after `create()`, and that on the second start the model sees three questions, the first two from the file:

```text
== first start ==
files after create(): 0
Paris.
About two million.
files after two questions: 1

== second start ==
latest session: "Geography", 5 messages, first question: "What is the capital of France?"
restored: system, user, assistant, user, assistant
You asked 3 questions; the first was "What is the capital of France?".

== other operations ==
sessions: Geography, Geography (copy)
after delete: 1 session
```

## What `initialMessages` does when you pass `session`

This point is easy to get wrong.

- **With `session`, what the model is sent comes only from the session.** Each request is rebuilt from the entries of the store's current branch, and `initialMessages` plays no part. Leave it out and the model still sees the earlier conversation.
- **In that case `initialMessages` decides only one thing**: whether `agent.messages` has content at the moment the agent is constructed. After construction, the agent loads messages from the session in the background. This is asynchronous, so without `initialMessages`, reading `agent.messages` right away gives an empty array; it holds the session's messages only once `await agent.flush()` completes or the first run starts. If the host wants to show the conversation history immediately at startup, pass in the messages `restoreSession()` returned, or `await agent.flush()` before reading.
- **Without `session`**, `initialMessages` is the starting content of the in-memory session and is written into that in-memory log. Pass ordinary conversation messages here. If you pass the result of `restoreSession()` as is, its system message will sit alongside the system messages that later runs record.

## Four layers

"What is in the session", "`agent.messages`" and "what the model sees" are not the same thing. From most complete to most condensed, there are four layers:

| Layer | What it is | Where to read it |
|---|---|---|
| All entries of the session | Every entry in the store: messages on all branches, plus records of naming, compaction, leaf moves and so on | `agent.sessionManager().getEntries()` |
| The current branch | The entries on the path from the first entry to the current leaf | `agent.sessionManager().getBranch()` |
| Messages of the current branch | The current branch replayed as a list of messages: compacted parts are replaced by their summary, and system messages as well as failed and cancelled replies are included | `agent.messages`, or `restoreSession(store).messages` |
| The request sent to the model service | The transport turns the previous layer into the format the protocol requires, leaving out failed and cancelled replies along the way | The host usually does not need to read it |

Render the conversation UI from the third layer. Build features such as "history" or "branch tree" from the first two.

## Restored messages include a system message

The first message of `restoreSession().messages` and of `agent.messages` is usually a message whose `role` is `"system"`. It records the system prompt that run used and the tools declared to the model, and it is part of the session. So:

- The number of messages is not the number of turns. To count how many times the user asked, filter for messages with `role === "user"`.
- Skip messages whose `role` is `"system"` when you render the conversation history.
- Use `messageText(message)`, exported by the kernel, to get the text of a message.

One more kind of message stays in the session but is not seen by the model: replies that were cancelled or failed. Their `stopReason` is `"aborted"` or `"error"`. They stay in the record for the UI and for logs, and the transports in `@yophon/tau-providers` leave them out when sending a request. So if the user cancels an answer and then asks "where were you?", the model does not know it said half a sentence.

## When entries are written

Each message is appended to the store as it is produced, not written all at once when the run ends. When a `for await` loop ends normally, every write of that run has completed, and no data is still waiting to reach the disk. To end the program, still follow [the standard assembly](standard-assembly.md#closing): close the registry, then let the event loop end on its own instead of calling `process.exit()` right after.

`agent.setSessionName(name)` names the session; the name appears in the results of `list()`. `agent.sessionManager()` returns a read-only view of the session, from which you can read the session id (`getSessionId()`), the file path (`getSessionFile()`), the entries of the current branch (`getBranch()`) and all entries (`getEntries()`).

**After construction, wait for loading to finish before you read the session view.** The agent loads the session's content in the background. On a freshly constructed agent, `agent.sessionManager()` reads an empty session: `getSessionName()` is `undefined`, `getEntries()` is an empty array, and `getSessionId()` is an empty string; `agent.entryIdOf(message)` also returns `undefined`. Passing `initialMessages` does not change this; it only fills `agent.messages`. To read these before the first prompt (for example, to show the session name in the title bar after a restart), `await agent.flush()` first. Once the first run has started, there is no need to wait. If all you need is the session name, you can also use the `name` of the item from `repo.list()` or the `name` returned by `restoreSession()`. If all you need is the session id, `await agent.sessionManager().ready()` resolves to `{ id }` once loading has finished, and that `id` is never an empty string.

## Branches and going back to an earlier entry

A session is not a line but a tree. Each entry records the entry before it, and the session has a **current leaf**: the point the conversation continues from. What the model is sent is the messages on the path from the root to the current leaf. Move the leaf back to an earlier entry and prompt again, and the new messages attach after that entry, forming a new branch. The old branch is not deleted.

The snippet below comes from `examples/embed/sessions-branch.ts`. Before it, `agent` has already answered two questions (the capital of France, and how many people live there). `print()` and `conversation()` are helpers in the example: the first reads a run to the end and prints the answer, the second lays out `agent.messages` on one line to show the current branch.

<!-- snippet: examples/embed/sessions-branch.ts#navigate -->
```ts
// Every message of the conversation is an entry of the session, and each entry has an id.
const secondQuestion = agent.messages.filter((message) => message.role === "user")[1];
const entryId = agent.entryIdOf(secondQuestion);
if (!entryId) throw new Error("The message is not in the session");
const oldLeaf = agent.sessionManager().getLeafId();

// Selecting a user message moves the conversation to just before it and hands its text back, so
// the user can edit and send it again. Selecting any other entry continues right after that entry.
// `summarize: false`: no summary of the branch being left is written.
const navigation = createTreeNavigation();
const { editorText } = await navigation.navigate(agent, entryId, { summarize: false });
console.log(`back before: "${editorText}"`);
console.log(`branch: ${conversation()}`);

// The next question starts a new branch. The old one stays in the session.
await print(agent.prompt("Which river is it on?"));
console.log(`branch: ${conversation()}`);
console.log(`entries in the session: ${agent.sessionManager().getEntries().length}`);
```

`createTreeNavigation()` comes from `@yophon/tau-sessions`. The rules of `navigate(agent, entryId, options?)` are:

- Select a **user message** (or a custom message an extension wrote into the conversation): the leaf moves to the entry before it, and the message's text is handed back as `editorText`. This matches "go back to before this question, edit it and ask again".
- Select **any other entry** (a reply, for example): that entry becomes the leaf, and the conversation continues after it.
- It returns `{ cancelled, editorText? }`. Selecting the entry that is already the leaf does nothing.

Commonly used fields of `options`:

| Field | Meaning |
|---|---|
| `summarize` | `false` means `summarizer` is not called to summarize the branch being left |
| `summarizer` | The function that writes branch summaries. The compaction extension provides one, `compaction.summarizer(agent)`; see [Retries and compaction](reliability.md). Without it, `navigate()` writes no summary by itself |
| `customInstructions` | Extra instructions for the summary |
| `label` | Puts a label on the target entry (on the summary entry, when there is a summary) |
| `signal` | Cancels this navigation |
| `target` | Customizes where the leaf goes when an entry is selected, replacing the rules above |

A branch summary lets the model, on the new branch, still know what happened on the other one. Without a `summarizer`, navigation only moves the leaf. There is one exception: when the navigation object is installed in the registry as an extension (as the standard assembly does), and another extension supplies a summary directly in a handler for the `session_before_tree` event. That summary is always written; neither `summarize: false` nor leaving out `summarizer` stops it.

Under `navigate()` is `agent.moveLeaf()`, which you can use directly to move the leaf to any entry:

<!-- snippet: examples/embed/sessions-branch.ts#move-leaf -->
```ts
// The mechanism under navigate(): move the leaf, the entry the conversation continues from.
// Here it goes back to the end of the first branch.
if (oldLeaf) await agent.moveLeaf(() => ({ leafId: oldLeaf }));
console.log(`branch: ${conversation()}`);
await print(agent.prompt("Is that everything I asked?"));
```

The output up to this point:

```text
Paris.
About two million.
branch: user: What is the capital of France? / assistant: Paris. / user: How many people live there? / assistant: About two million.
back before: "How many people live there?"
branch: user: What is the capital of France? / assistant: Paris.
It lies on the Seine.
branch: user: What is the capital of France? / assistant: Paris. / user: Which river is it on? / assistant: It lies on the Seine.
entries in the session: 7
branch: user: What is the capital of France? / assistant: Paris. / user: How many people live there? / assistant: About two million.
Yes: two questions.
```

The 7 entries in the output are the 6 messages on the two branches plus one entry recording that the leaf moved. Because the move itself is written to the session, when you reopen a session saved to a file, the leaf is still on the branch where it was last.

Three things to know:

- Navigation and prompting cannot happen at the same time. Calling `navigate()` or `moveLeaf()` while the agent is running throws `TauError("busy")`.
- Get entry ids with `agent.entryIdOf(message)` from the messages in `agent.messages`, or read them from `agent.sessionManager().getEntries()`.
- With the [standard assembly](standard-assembly.md), the navigation object is already built and lives on `assembly.navigation`, and extensions can subscribe to events before and after navigation.

To leave the original session untouched and continue in a separate one, use the repository's `fork()`.

### Undoing the last prompt

To undo the last prompt, the conversation has to go back to the point before that prompt. Do not find the prompt as "the last user message of the conversation": steering messages (`steer()`) and follow-up messages (`followUp()`) also enter the conversation as messages with `role` `"user"`. In the conversation below, the user added a remark while the tool of the second prompt ran, and that remark is the last user message:

<!-- snippet: examples/embed/sessions-branch.ts#undo-wrong -->
```ts
// Wrong: the last user message is not always the last prompt. A steering message (and a follow-up
// message) enters the conversation as a user message too.
const lastUserMessage = other.messages.filter((message) => message.role === "user").at(-1);
const wrongTarget = lastUserMessage && other.entryIdOf(lastUserMessage);
if (wrongTarget) await navigation.navigate(other, wrongTarget, { summarize: false });
console.log(`back before the last user message: ${otherBranch()}`);
```

Navigating to it moves the leaf to just before the remark. The second prompt is still there, a tool result is left at the end of the branch, and nothing reports an error:

```text
branch: user: What is the capital of France? / assistant: Paris. / user: How many people live there? / assistant:  / toolResult: 2.1 million / user: Count the suburbs too. / assistant: About 12 million with the suburbs.
back before the last user message: user: What is the capital of France? / assistant: Paris. / user: How many people live there? / assistant:  / toolResult: 2.1 million
```

The reliable way is for the host to note the leaf itself before each prompt, and to go back there with `moveLeaf()` to undo:

<!-- snippet: examples/embed/sessions-branch.ts#undo -->
```ts
/** Where the conversation stood before each prompt, the latest last. Undo goes back there. */
const undoPoints: (string | null)[] = [];

async function send(input: string): Promise<void> {
	// The session view is empty until the agent has loaded the session; flush() waits for that.
	await other.flush();
	undoPoints.push(other.sessionManager().getLeafId());
	for await (const event of other.prompt(input)) {
		// The user adds a remark while the tool runs.
		if (event.type === "tool_update") await other.steer("Count the suburbs too.");
	}
}

async function undo(): Promise<void> {
	const point = undoPoints.pop();
	// null: the prompt was the first of the session; the conversation goes back to empty.
	if (point !== undefined) await other.moveLeaf(() => ({ leafId: point }));
}
```

```text
after undo(): user: What is the capital of France? / assistant: Paris.
```

Read `getLeafId()` only after the session has loaded, so `await agent.flush()` first. While the session is still empty it returns `null`, and moving back to `null` returns to an empty conversation. The host keeps the text of the undone prompt itself: unlike `navigate()`, `moveLeaf()` does not hand back an `editorText`. These notes live only in memory and are gone when the program restarts.

## After the process exits in the middle of a tool call

The process can exit at the moment a tool has already produced its side effects but its result has not yet been written to the session. The session file then ends with a tool call that has no result. The example below makes the first process exit from inside the tool, then reopens the session. It comes from `examples/embed/sessions-interrupted.ts`:

<!-- snippet: examples/embed/sessions-interrupted.ts#reopen -->
```ts
const agent = await open(dataDir, [
	(request) => {
		const result = request.messages.findLast((message) => message.role === "toolResult");
		return `I do not know whether the transfer went through. The tool reported: "${result ? messageText(result) : "nothing"}"`;
	},
]);
// Opening only reads the file. The log still ends with a tool call that has no result.
console.log(`after opening: ${agent.messages.map((message) => message.role).join(", ")}`);

// The next run first gives that call an error result, so the model learns the outcome is
// unknown. The tool is not run again.
for await (const event of agent.prompt("Did the transfer go through?")) {
	if (event.type === "text_delta") process.stdout.write(event.delta);
}
console.log();
console.log(`after the run: ${agent.messages.map((message) => message.role).join(", ")}`);
```

`open()` is a function in the example. It does the same as `openSession()` at the top of this page and builds the agent with the replies from the script. Output:

```text
first process exited with code 1
after opening: system, user, assistant
I do not know whether the transfer went through. The tool reported: "Execution status unknown after interruption. Check for side effects before retrying."
after the run: system, user, assistant, toolResult, user, assistant
```

The rules are:

- **Opening a session only reads the file and repairs nothing.** At this point, the last message in `agent.messages` is the call that has no result.
- **When the next prompt (or resume) starts, the kernel first gives each of these calls an error result**, with the text `Execution status unknown after interruption. Check for side effects before retrying.`, and only then handles the new input.
- **The kernel does not run these tools again on its own.** It does not know whether the side effects happened before the exit. The text above is a hint to the model, giving it a chance to check the actual state before deciding whether to redo the work; there is no guarantee the model does so. Tools with side effects are best made safe to call repeatedly, or paired with a tool that queries the state.

If the last line of the file was only half written (the process exited mid-write), it is skipped on open, and later writes start on a new line.

## When things go wrong

| Situation | What happens |
|---|---|
| The first line of the session file is not a valid header, or the chain of entries on the current branch is broken | `repo.open()` throws `SessionError` with `code` `"invalid_session"` |
| A line is a valid JSON object but lacks fields an entry must have (no `id` or `timestamp`, a wrong `parentId`, a message entry with no message) | `SessionError` with `code` `"invalid_entry"` |
| A line is not JSON at all, or not an object with a `type` | No error; the line is skipped. If the skipped line is on the current branch, the entries after it cannot find their previous entry, and the result is the `"invalid_session"` above |
| The session to open or delete has no file path; the target entry of `navigate()` does not exist | `SessionError` with `code` `"not_found"` |
| The split point of `fork()` is invalid (by default it must be a user message) | `SessionError` with `code` `"invalid_fork_target"` |
| A write fails during a run (the disk is full, or the directory is not writable, for example) | The error the store throws comes out unchanged from the `for await` that reads the events; see [When things fail](errors.md) |

## Implementing your own store

A session does not have to be stored as a file. `SessionRecorder` can wrap any object that implements the `SessionStore` interface, such as a table in a database. The interface has eight methods; for how to write them and the contract they must follow, see [Composing your own parts](compose.md). If you only want to change where sessions are stored, you do not need to replace the kernel's session log: implement `SessionStore` and pass `session` as usual.

## Related

- [Retries and compaction](reliability.md)
- [Run control](control.md)
- [Composing your own parts](compose.md)
- [The standard assembly](standard-assembly.md)
- [Package index](../reference/packages.md)
