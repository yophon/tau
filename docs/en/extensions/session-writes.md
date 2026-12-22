# Writing to the session: `ctx.writer`

When an extension needs to add something to the session, it uses `ctx.writer`: to leave a message for the model, store its own data, rename the session or switch the model. This page lists every method of `ctx.writer`, explains why you must use the `ctx.writer` your handler or tool received, and shows how to affect a single request without changing the session.

The function below comes from the `build-watch` extension in the example. When a background build finishes, it sends the result as a message to the session that started the build:

<!-- snippet: examples/extension/build-watch.ts#deliver -->
```ts
/** Send finished builds' results to a session; a record goes once its result is in that log. */
function deliver(finished: Build[], writer: SessionWriter): void {
	// `writer` is the one the tool call (or the handler) received: it only ever writes to its session.
	const delivery = writer.trySendMessage(resultMessage(finished));
	// "stale" or "switching": the host moved this registry on to another session (registry.handover).
	// Nothing was sent. The records stay, and session_start sends them when that session is back.
	if (delivery.status !== "queued") return;
	for (const build of finished) build.sending = true;
	delivery.recorded.then(
		() => {
			for (const build of finished) builds.delete(build.id);
		},
		() => {
			// Never written: the store failed, the host dropped it from the queue, or it switched
			// sessions first. The host's error sink got the reason; session_start sends it again.
			for (const build of finished) build.sending = false;
		},
	);
}
```

The `writer` here is the `ctx.writer` that the tool `start_build` took from its fourth argument, `ctx`, when it was called; see [Registering tools and commands](tools-and-commands.md). `resultMessage` builds the message content (`customType` and `content`). The function uses `trySendMessage`: it tells the extension at once whether the message was taken, and once taken, `recorded` tells it whether the message made it into the session; see [Knowing whether the message was written](#knowing-whether-the-message-was-written) below. For how this extension resends a result that did not arrive, see [Background tasks](background-tasks.md#when-the-result-cannot-be-delivered).

## Where the writer comes from

A handler's second argument and a tool execute function's fourth argument are both `ctx`, and `ctx.writer` is on it:

```ts
api.on("turn_end", (_event, ctx) => {
	ctx.writer.appendEntry("my-extension", { seenAt: Date.now() });
});
```

A handler's `ctx` always has `writer`, and the type says so. On the `ctx` of a tool's execute function, `writer` is optional in the type: it is always there when an Agent runs with a registry, and missing when a host or test bypasses the Agent and calls `tool.execute(args)` directly.

## Why you use the writer from this call

`api` has a set of methods with the same names (`api.sendMessage`, `api.appendEntry` and so on). It is tempting to keep `api` in a closure from the setup function and call them whenever you like. This has two problems:

1. **They are not available during setup.** The extension has not taken effect yet, so calling them throws `TauError("invalid_extension")`: `api.sendMessage() is not available while "<name>" is being set up; call it from a handler`.
2. **They stop working after the host switches sessions.** A registry can serve several Agents one after another: when the user starts a new session or resumes or forks an old one, the host uses `registry.handover` to switch the same registry to a different Agent, and extensions are not set up again. The methods on `api` are bound to the first Agent after the extension loaded; after a switch, calling them throws `TauError("stale_extension")`.

`ctx.writer` does not have this problem: every time a handler or tool is called, the `ctx` it receives belongs to the current Agent. One Agent always hands out the same `ctx.writer` object, so you can use it as a `WeakMap` key to keep state per Agent. Conversely, if you store the `ctx.writer` from one call to use later, it can only write to the Agent it belongs to; once that Agent has been switched out, it also throws `stale_extension`. This is by design: a late result from background work never gets written into a different session.

So the rule is: **in handlers and tools, use the `ctx.writer` this call received.** When background work needs to write later, keep the `ctx.writer` of the call that started it, send with its `trySendMessage`, and handle the cases where the message does not arrive; see [Background tasks](background-tasks.md#when-the-result-cannot-be-delivered).

For the cases of `stale_extension` and the exact error messages, see [When a handler throws](handler-errors.md).

## All methods

| Method | Effect |
| --- | --- |
| `sendMessage(message, options?)` | Writes a custom message to the session. The model can see it. See [Sending messages](#sending-messages) |
| `trySendMessage(message, options?)` | Like `sendMessage`, but never throws `stale_extension`; returns whether the message was taken and whether it was written to the session. See [Knowing whether the message was written](#knowing-whether-the-message-was-written) |
| `sendUserMessage(content, options?)` | Sends a message as the user, handled the same way as user input. See [Sending user messages](#sending-user-messages) |
| `appendEntry(customType, data)` | Stores a piece of the extension's own data in the session log. The model cannot see it. See [Storing the extension's own data](#storing-the-extensions-own-data) |
| `setSessionName(name)` | Renames the session. Returns a Promise; once the write completes, the `session_info_changed` event fires. If the write fails, the Promise rejects |
| `setLabel(entryId, label)` | Labels a log entry; passing `undefined` as `label` clears it. Labels do not enter the model context. `entryId` is the entry's `id`; see [Log entries and their ids](#log-entries-and-their-ids). Throws `SessionError("not_found")` when the entry does not exist |
| `setModel(model)` | Switches the model the session uses; the argument is a model id. Returns `Promise<boolean>`, so `await` it before checking: the `model_select` event fires before the switch, and if a handler cancels, you get `false` (and the after-switch event does not fire); a successful switch gives `true` |
| `setThinkingLevel(level)` | Sets the thinking level: one of `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`, or `undefined` for the server's default |
| `getAllTools()` | All registered tools (without their execute functions), whether or not they are declared to the model |
| `getActiveTools()` | The names of the currently active tools. Active tools are usually the tools declared to the model, but some tools can hide other tools' declarations from a request; to know which tools the model actually sees in a given request, use `ctx.declaredTools()` |
| `setActiveTools(names)` | Sets the active tools. Unknown names are ignored. Takes effect from the next request |

### Writes are queued

`sendMessage`, `appendEntry` and `setLabel` return nothing and return immediately. They only queue the write; **returning normally does not mean the write is in the session**:

- When the Agent is idle, the write completes in the background, and what you wrote appears in `ctx.messages` a little later. If storage fails (for example, the disk is full), the caller does not receive the error: it is recorded and thrown the next time the host waits for writes, that is, at the next `agent.prompt()` or `agent.flush()`.
- During a run, a `sendMessage` message first goes into a waiting queue and is written at the agreed point (see [When messages enter the session](#when-messages-enter-the-session)). When the run is cancelled, messages stay in the queue and are handled when the next run starts. The host can also clear the queue; when the CLI does, it takes out only the messages the user queued, and writes the messages extensions sent into the session as they are.

So an extension cannot take "`sendMessage` did not throw" as proof that the message arrived. Send content that must arrive with `trySendMessage`; see the next section.

When the host needs to read the latest writes right away, it calls `await agent.flush()`.

### Knowing whether the message was written

`trySendMessage(message, options?)` takes the same arguments as `sendMessage`, and the message takes the same path (see [When messages enter the session](#when-messages-enter-the-session)). The difference is that it returns what became of the message and never throws `stale_extension`:

```ts
const delivery = writer.trySendMessage({ customType: "build_result", content: "Build #1 (app) succeeded: 0 errors" });
if (delivery.status !== "queued") keepForLater(); // "stale" or "switching": nothing was taken
else delivery.recorded.then(forget, keepForLater); // in the session log, or never will be
```

| Result | Meaning |
| --- | --- |
| `{ status: "queued", recorded }` | The message was taken. `recorded` resolves once the message is in the session log, and rejects when the write fails, the host drops it from the queue, or the Agent is replaced before it is written |
| `{ status: "switching" }` | The host is handing the registry over; nothing was taken |
| `{ status: "stale" }` | The Agent the writer belongs to has been replaced, or the registry was closed; nothing was taken |

When the write of a message taken by `trySendMessage` fails, the error goes to `recorded` and to the host's error sink; it is **not** thrown at the host's next `prompt()` or `flush()`. For every case and how to resend, see [Background tasks](background-tasks.md#when-the-result-cannot-be-delivered).

### Log entries and their ids

A session is stored as a sequence of log entries. Each message in the conversation is an entry, and so is each piece of data stored with `appendEntry`, each label and each session name. Every entry has an `id`. `ctx.sessionManager.getEntries()` returns all entries, `ctx.sessionManager.getLeafEntry()` returns the last one in the current conversation, and the `messageEntryId` of the `turn_end` event is the id of the entry holding that turn's model reply. This is the kind of id `setLabel` takes.

## Sending messages

```ts
writer.sendMessage({ customType: "build_result", content: "Build #1 (app) succeeded: 0 errors" });
```

Fields of `message`:

| Field | Details |
| --- | --- |
| `customType` | A type name you choose, used to recognise this kind of message in the session |
| `content` | The message text |
| `display` | A hint for the host's interface: whether to show this message to the user. Defaults to `true`. It does not affect the model |
| `details` | Attached structured data. It is stored in the session and not sent to the model |

### How the model sees custom messages

The message is stored in the session with `role: "custom"` and its `customType`. When it is sent to the model, every transport turns it into a **user-role** message whose content is `content`. The model cannot tell it apart from user input, so write `content` so that the model understands who is speaking, like `Build #1 (app) succeeded: 0 errors` in the example.

By step 5 of the example run, the build result is in the session, and the model receives it in the next request:

```text
what the model received in that request:
    user: Build the app.
    assistant: calls start_build({"target":"app"})
    toolResult: Started build #1 (app). Its result will arrive as a message.
    assistant: The build is running in the background.
    user: How many builds are running?
    assistant: calls build_status({})
    toolResult: 1 build running
    assistant: One build is running.
    custom(build_result): Build #1 (app) succeeded: 0 errors
    user: How did the build go?
    custom(build_watch_status): [build-watch] 0 builds running
```

### When messages enter the session

That depends on whether the Agent is running when you call, and on `options`:

| State when called | `options` | Result |
| --- | --- | --- |
| Idle | None | The message goes through the `message_start` and `message_end` handlers and is then written to the session. No model request is made; the model sees it at the next prompt |
| Idle | `{ triggerTurn: true }` | The message is written to the session, and then the host is asked to start a run so the model responds right away. This needs the host to provide a "resume" action (`resumeTurn`); without it, the message is still written but no run starts, and the kernel hands a `TauError("no_host")` to the host's error sink saying the host lacks `resumeTurn` |
| Running | None, or `{ deliverAs: "steer" }` | The message is queued and written after the current turn ends, and the model then replies once more. If the run is cancelled before that, the message stays in the queue |
| Running | `{ deliverAs: "followUp" }` | The message is queued and written when the run would otherwise end, so the run continues and the model replies once more |
| Running | `{ triggerTurn: false }` | The message is written after the current turn ends, without an extra request for it |
| Any time | `{ deliverAs: "nextTurn" }` | The message is held until the next run starts (the user's next prompt, or a resume by the host), and written before that run's first request |

A "turn" here means one model reply plus the tool calls it makes running to completion.

"Resume" (`resumeTurn`) and "submit a prompt" (`submitPrompt`, in the next section) are two actions the host provides to the registry. The CLI's interactive mode provides them; the `-p` one-shot mode does not. When you write your own host, register them with `registry.attachHostActions`:

```ts
registry.attachHostActions({
	resumeTurn: () => void runAndRender(agent.resume()),
	submitPrompt: (content) => void runAndRender(agent.prompt(content)),
});
```

`runAndRender` stands for the code in your host that consumes the event stream, the same code you use for user input.

Calling `sendMessage` unconditionally in an `agent_end` handler makes the run keep going, one run after another; see [Events](events.md#common-pitfalls).

## Sending user messages

A message sent with `sendUserMessage(content, options?)` is handled the same way as something the user typed: it first goes through `input` handlers, which can rewrite it, or consume it as handled (then it does not enter the session and the model does not reply). A message that is not consumed causes a model reply:

- When the Agent is running, the message is queued, and `options.deliverAs` is `"steer"` (the default) or `"followUp"`, with the same meaning as in the table above.
- When the Agent is idle, the host must provide the "submit a prompt" action (`submitPrompt`, see the previous section). Without it, the call throws `TauError("no_host")`: `sendUserMessage() while idle requires a host that provides submitPrompt`.
- Once a prompt has started but its loop is not yet running (that is, in the `input` and `before_agent_start` handlers that the prompt itself triggers), the call throws `TauError("busy")`; use `sendMessage` there instead. `input` handlers triggered by a steering message during a run are not affected and can call it.

`sendMessage` is enough for most extensions. Use `sendUserMessage` when an extension needs to start a prompt on the user's behalf.

## Storing the extension's own data

`appendEntry(customType, data)` appends an entry of type `custom` to the session log. It does not enter the model context and does not appear in `ctx.messages`, but it is saved with the session. Read it back later through `ctx.sessionManager`:

```ts
const mine = ctx.sessionManager
	?.getEntries()
	.filter((entry) => entry.type === "custom" && entry.customType === "my-extension");
```

Use it for extension state that must survive a restart: after a session is resumed, read your entries from the log and rebuild the state. `data` must be serialisable to JSON.

When you call `appendEntry` during a run, the entry goes into the same queue as every other write and is written to the log in call order, without waiting for the turn to end, so it lands at the end of the log as it stands at the moment of the call. Called in a `tool_call` handler or in a tool's execute function, the entry lands between the model reply that made the tool call and the tool result. Called in a `message_end` handler, it lands before that message, because `message_end` fires before the message is written. For what happens when the write fails, see [Writes are queued](#writes-are-queued) above.

The `entries` that `turn_end` and `agent_before_settle` handlers return can write the same kind of entry (`{ type: "custom", customType, data }`). How the two ways differ:

| | `ctx.writer.appendEntry` | `entries` returned from `turn_end` or `agent_before_settle` |
| --- | --- | --- |
| Where in the log | At the end, at the moment of the call | `turn_end`: after the turn's tool results, before the next request; `agent_before_settle`: after the run ends |
| Where you can use it | Any handler, a tool's execute function, background work, also while the Agent is idle | Only in handlers of these two events |
| Can it write messages the model sees | No; use `sendMessage` for that | Yes (`custom_message`), and it can ask to continue at the same time |
| Other handlers | Independent of each other | A later handler's `entries` replace the earlier one's entirely |

To record something that happened at a given moment (for example, a tool call that was blocked), call `appendEntry` in that handler. To summarise a turn, or to combine the entries with `continue`, use the return value of `turn_end`.

## Affecting a single request

Some content has to go with every request but should not stay in the session, for example a status line that keeps changing. Writing it to the session would pile up a string of outdated statuses in the history. For this, subscribe to the `context` event:

<!-- snippet: examples/extension/build-watch.ts#status-line -->
```ts
// context runs before every model request with a copy of the conversation (system messages
// left out). What the handler returns is sent with this one request and never stored.
api.on("context", (event, ctx) => {
	const count = running(sessionOf(ctx));
	const status: CustomMessage = {
		role: "custom",
		customType: "build_watch_status",
		content: `[build-watch] ${count} ${count === 1 ? "build" : "builds"} running`,
		display: false,
		timestamp: Date.now(),
	};
	return { messages: [...event.messages, status] };
});
```

`context` fires before every model request. `event.messages` is a copy of the current conversation (without system messages), and the `{ messages }` the handler returns is used for this one request only. Modifying `event.messages` directly (for example, `push`ing a message) has the same effect. Neither changes the session: the next request starts from the session again, so the handler has to add its content every time.

The message object here must spell out `role: "custom"`, `customType`, `content`, `display` and `timestamp` itself, because it does not go through `sendMessage`.

In the example, the last message of every request is this status line, yet the session holds none of them:

```text
  request 2: 4 messages, the last is custom(build_watch_status): [build-watch] 1 build running
```

```text
status lines stored in the session: 0
```

## Other ways to write

Besides `ctx.writer`, handlers for a few events can add to the session through their return value, and the kernel does the write at a fixed point:

| Event | Return value | Effect |
| --- | --- | --- |
| `before_agent_start` | `{ message: { customType, content, … } }` | Writes this custom message to the session before the run's first model request |
| `turn_end`, `agent_before_settle` | `{ entries: […] }` | Appends custom entries or custom messages; see [Events](events.md#appending-entries-and-asking-to-continue) |

## Common pitfalls

- **Keeping `api` in a closure to write to the session.** In a host that never switches sessions it keeps working; move to a host that does (the CLI) and it throws `stale_extension` once the user opens a second session. An extension usually does not know which kind of host it will run in, so always use `ctx.writer`.
- **Reading `ctx.messages` right after writing.** Writes while idle are queued, so right after the call you cannot read them yet.
- **Calling `ctx.writer` in a `context` handler.** `context` fires on every request, so writing to the session there makes the session grow without end. Write content you want to keep once; return content that must go with every request.
- **A `context` handler that throws makes that `prompt()` fail.** Catch failures inside it yourself; see [When a handler throws](handler-errors.md).
- **To the model, a custom message is something the user said.** Do not put data the model should not see in `content`; put it in `details` or use `appendEntry`.

## Related

- [Background tasks](background-tasks.md)
- [Events](events.md)
- [Lifecycle](lifecycle.md)
- [When a handler throws](handler-errors.md)
- [Saving, resuming and branching sessions (for embedders)](../embed/sessions.md)
