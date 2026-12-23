# Events

An extension subscribes to the events the kernel fires during a prompt with `api.on(eventName, handler)`. This page lists every kernel event: the order they fire in, what a handler receives, what its return value does, and how the results of several handlers combine. Check here which event to subscribe to before you write a handler.

The extension below subscribes to `context` and adds a status line to every request sent to the model. The line is never written to the session:

<!-- snippet: examples/extension/events-effects.test.ts#context-note -->
```ts
/** Adds one line to every request. The line is never written to the session. */
const buildStatus: Extension = (api) => {
	api.on("context", (event) => ({
		messages: [
			...event.messages,
			{ role: "custom", customType: "status", content: "Build #7 is running.", display: false, timestamp: Date.now() },
		],
	}));
};
```

Every code sample on this page comes from [`examples/extension/events-effects.test.ts`](../../../examples/extension/events-effects.test.ts), which has one test for the return-value effect of each event. Run it from the repository root (no API key needed):

```bash
node --test examples/extension/events-effects.test.ts
```

## The shape of a handler

```ts
type ExtensionHandler<E, R = undefined> = (event: E, ctx: ExtensionHandlerContext) => Promise<R | void> | R | void;
```

- `event` is the event object. `event.type` equals the event name.
- `ctx` is the extension context: read-only state of the current Agent (`ctx.messages`, `ctx.model`, `ctx.signal`, `ctx.sessionManager`), `ctx.writer` for writing to the session (see [Writing to the session](session-writes.md)), and `ctx.tasks` for registering background tasks (see [Background tasks](background-tasks.md)). A handler always has the last two. `ctx` is a live view of the current Agent, not a snapshot taken for this call.
- Returning `undefined` (or nothing) means "no opinion". Only the events listed in the "Return values" table below read the return value. The others are notifications, and their return values are ignored.
- Handlers can be async. When an event fires, the kernel awaits its handlers one by one in subscription order before the run continues, so one slow handler holds up the whole run. Subscription order is extension load order, and within one extension it is the order of the `api.on` calls. The exception is `tool_execution_update`: the tool does not wait for its handlers, so when a tool reports progress several times in a row, the handlers for those reports may run at the same time (they all finish before `tool_execution_end`).
- `api.on` returns a function that unsubscribes. You can also call `api.on` after setup; the new handler goes to the end of the list.

Event names and event object types come from `ExtensionEventMap`, so a misspelled event name fails type checking.

## Order within a prompt

The rest of this page uses three levels of terms:

| Term | Meaning | Boundaries |
| --- | --- | --- |
| prompt | One `agent.prompt()` call by the host, from the call until the event stream it returns ends | `input` to `agent_settled` |
| run | A stretch of continuous work inside a prompt. Most prompts have one run. If messages are still queued when a run ends, or an extension asks to continue, the next run starts within the same prompt | `agent_start` to `agent_end` |
| turn | One step of a run: one request to the model, plus the tool calls its reply leads to | `turn_start` to `turn_end` |

The extension in [`examples/extension/events-trace.ts`](../../../examples/extension/events-trace.ts) subscribes to every kernel event and prints each one as a line. The script makes the model call the tool `clock` once and then answer. Below is its actual output. The indented `host:` lines are the events the host's `for await` loop receives at the same moment; they are here only for comparison. For how the two sets of events differ, see [Extension events and host events](#extension-events-and-host-events).

```text
session_start (startup)
input
before_agent_start
message_start (user)
message_end (user)
agent_start
turn_start (turn 0)
context
context_with_system
prepare_request (turn 0)
message_start (assistant)
message_update (tool_call)
message_end (assistant)
    host: assistant_message
tool_call (clock)
    host: tool_start
before_tool_execution (clock)
tool_execution_start (clock)
tool_execution_update (clock)
tool_execution_end (clock)
tool_result (clock)
    host: tool_update
message_start (toolResult)
message_end (toolResult)
    host: tool_result
turn_end (turn 0)
turn_start (turn 1)
context
context_with_system
prepare_request (turn 1)
message_start (assistant)
message_update (text_delta)
    host: text_delta
message_end (assistant)
    host: assistant_message
turn_end (turn 1)
agent_end
    host: agent_end
agent_before_settle
agent_settled
    host: agent_settled
session_info_changed
session_shutdown (quit)
```

The output shows these rules:

- `input` and `before_agent_start` fire before the user message enters the session; `agent_start` fires after.
- Each turn starts with `turn_start` and ends with `turn_end`. The exception is a turn cancelled in a `turn_start` handler, before its request: it has no `turn_end`. When the model calls tools, the kernel usually starts another turn with the tool results. It does not in three cases: every tool result in the batch carries `terminate` (see the `tool_call` return value below), the `finishTurn` the host configured on the Agent decides to stop, or the run is cancelled.
- `message_start` and `message_end` fire for every message written to the session: user messages, custom messages from extensions (including those sent while the Agent is idle), model replies, and tool results. Tell them apart with `event.message.role`. Only model replies have `message_update` between the two. A message the host writes with `agent.appendMessage()` fires neither event.
- `agent_end` comes before `agent_before_settle`. `agent_settled` is the last event and fires once per prompt. When an `input` handler marks the input as handled, no run starts at all: `agent_start` and `agent_end` do not fire, only `agent_settled` does.
- The kernel does not fire `session_start` and `session_shutdown` itself. In the example, host code fires them by calling `registry.notifySessionStart()` and `registry.notifySessionShutdown()`. See [Lifecycle](lifecycle.md).

When one reply contains several tool calls, they run in parallel by default: the kernel first fires `tool_call`, `before_tool_execution`, and `tool_execution_start` for each call in order, then the tools run at the same time (`tool_execution_update`, `tool_execution_end`, and `tool_result` fire in the order each one finishes), and finally the results are written to the session one by one in call order (`message_start`, `message_end`). If any tool in the batch sets `effects: { exclusive: true }`, or the host configures the Agent for sequential execution, the whole batch is processed one call at a time instead: a call goes from `tool_call` all the way to its result being written to the session before the next one starts.

## When each event fires and its fields

In firing order. The "Fields" column leaves out `type`.

| Event | When it fires | Fields of the event object |
| --- | --- | --- |
| `input` | User input arrives, before it is written to the session. Fired by `agent.prompt()`, by `agent.steer()` and `agent.followUp()` during a run, and by an extension's `sendUserMessage()` | `text`; `images` (when there are images); `source`: `"interactive"` or `"extension"`; `streamingBehavior`: `"steer"` or `"followUp"` for input queued during a run, absent for a new prompt |
| `before_agent_start` | Once per prompt, before the user message is written to the session | `prompt`: the input text; `systemPrompt`: the current system prompt (as changed by an earlier handler, if any) |
| `agent_start` | A run starts. A prompt usually has one run. If messages are still queued when the run ends, or `agent_before_settle` asks to continue, another run starts in the same prompt and this fires again | none |
| `turn_start` | Each turn starts, before queued messages are written to the session and before the request is sent | `turnIndex`: starts at 0; a turn that reruns after a failure keeps its number; `timestamp` |
| `context` | Before each request | `messages`: the conversation about to be sent, without the system message. It is a copy, so you can modify it in place |
| `context_with_system` | Before each request, after all `context` handlers | `messages`: every message of this request, including the leading system message (which holds the system prompt and the tool declarations) |
| `prepare_request` | Before each request, after the two above | `turnIndex`; `transport`, `model`: the transport and model this request goes to; `signal` |
| `message_start` | A message starts. For a model reply it fires when streaming starts, with empty `content` and `stopReason` set to `"pending"`; for other messages it fires right before `message_end` | `message` |
| `message_update` | Each streamed delta of a model reply | `message`: the reply so far; `event`: this delta, where `event.type` is `text_delta`, `reasoning_delta`, `tool_call_delta`, or `tool_call` |
| `message_end` | A message is final, before it is written to the session | `message` |
| `tool_call` | A tool call from the model, before argument validation. Unknown tool names and arguments that cannot be parsed never get here | `toolCallId`, `toolName`; `input`: the arguments, which you can modify in place; `effects`: the effects the tool declares; `parentToolCallId`: present only when another tool started this call |
| `before_tool_execution` | After all `tool_call` handlers have run and the arguments pass validation, before the tool runs. Approval happens here | `toolCallId`, `toolName`; `input`: the final arguments, frozen; `tool`: the registered tool object; `call`: the event object the `tool_call` handlers saw; `signal`; `parentToolCallId`; `inherited`: `true` when the parent Agent's registry runs this event for a subagent's call |
| `tool_execution_start` | The tool is about to run. Blocked calls do not get this event | `toolCallId`, `toolName`, `args`, `parentToolCallId` |
| `tool_execution_update` | The tool reported a piece of progress through `onUpdate` | `toolCallId`, `toolName`, `args`, `partialOutput`; `stream`: `"stdout"` or `"stderr"`; `parentToolCallId` |
| `tool_execution_end` | The tool's `execute` returned or threw | `toolCallId`, `toolName`; `result`: the result the tool returned; `durationMs`; `parentToolCallId` |
| `tool_result` | After the tool runs, before the result is written to the session. Blocked calls do not get this event | `toolCallId`, `toolName`, `input`, `content`, `isError`; `effects`: the effects the tool declares; `details`, `usage`, `structuredContent` (only when the tool provided them); `parentToolCallId` |
| `turn_end` | A turn ends: all of its tool results are in the session. Also fires for a turn whose request failed | `turnIndex`; `message`: the model reply of this turn; `toolResults`; `messageEntryId`, `toolResultEntryIds`: their entry ids in the session log; `outcome`: `"completed"`, `"error"`, or `"aborted"`; `failure`: the error the transport threw (when the request failed); `entries`, `continue`: the results earlier handlers already gave |
| `agent_end` | A run ends, including failed and cancelled runs and runs that throw | `messages`: the whole conversation; `error`: what `prompt()` is about to throw, present only when the run ends that way |
| `agent_before_settle` | After `agent_end`, when no messages are queued. Not fired for a cancelled run | `outcome`; `entries`, `continue`: same meaning as in `turn_end` |
| `agent_settled` | The prompt is completely over and the Agent is idle again. Fires once per prompt, including one whose `input` returned `handled`. The exception is a prompt whose `input` or `before_agent_start` handler threw, or whose user message could not be written to the session: no run started, and it does not fire | `aborted`: whether the run stopped because it was cancelled; `error`: as in `agent_end` |

These four events do not belong to any prompt:

| Event | When it fires | Fields of the event object |
| --- | --- | --- |
| `session_start` | The host calls `registry.notifySessionStart(reason, ctx)` | `reason`: `"startup"`, `"resume"`, or `"reload"` |
| `session_shutdown` | The host calls `registry.notifySessionShutdown("quit", ctx)` | `reason`: `"quit"` |
| `session_info_changed` | After the session name is written (`agent.setSessionName()`, `api.setSessionName()`, `ctx.writer.setSessionName()`) | `name` |
| `model_select` | When an extension calls `api.setModel()` or `ctx.writer.setModel()`. It fires once before the switch with `phase` set to `"before"`; if no handler cancels, the switch happens and it fires again with `phase` set to `"after"`. A cancelled switch has no `"after"`. The host calling `agent.setModel()` directly does not fire it | `phase`; `currentModel`: the model before the switch; `requestedModel`: the model the switch asked for; `selectedModel`: the model after handlers rewrote it |

Order when a request fails or is cancelled:

- When the stream the transport returned fails while it is being read (the network drops, the service returns an error, and so on), `prompt()` does not throw. The turn ends with a reply whose `stopReason` is `"error"`, and the usual events follow: `message_end`, `turn_end` (`outcome` is `"error"`, with `failure`), `agent_end`, `agent_before_settle`, `agent_settled`.
- When the transport function throws synchronously before it returns a stream, the exception is thrown from `prompt()`. Before that, `agent_end` and `agent_settled` fire as usual, both with `error`; the turn gets no `turn_end`. The user message stays in the session. A `scriptedTransport` that has run out of script is such a case. Exceeding the turn limit (`max_turns`) also fires `agent_end` and `agent_settled` with `error`.
- A cancelled run ends with `agent_end` and `agent_settled` (`aborted` is `true`) and skips `agent_before_settle`. A host that leaves `for await` early cancels the run: the half-streamed reply is written to the session with `stopReason` `"aborted"`, and extensions get `turn_end`, `agent_end`, and `agent_settled` as usual.
- `aborted` says that the run stopped because of a cancellation, not that the last reply was cut short. A transport that ignores the abort signal may hand back a complete reply; its `stopReason` is then `"stop"` while `aborted` is still `true`.

## Return values

Events not in this table are notifications, and their return values are ignored. The "Several handlers" column says how results combine when more than one handler returns something.

| Event | Can return | Effect | Several handlers |
| --- | --- | --- | --- |
| `input` | `{ action: "transform", text, images? }` | Replaces the input with the new text (and images) | Applied in turn; each handler sees the text as the previous one changed it |
| | `{ action: "handled" }` | The input stops here: nothing is written to the session and the model is not called. `prompt()` yields `agent_end` and `agent_settled` to the host and finishes; extension handlers for `agent_settled` run as usual, those for `agent_start` and `agent_end` do not. For a steering or follow-up message during a run, only that message stays out of the queue | The first handler that returns `handled` wins; later handlers do not run |
| | `{ action: "continue" }` | Same as returning nothing | |
| `before_agent_start` | `{ systemPrompt }` | Replaces the system prompt for this prompt. The changed prompt is recorded in the session | Applied in turn; each handler sees the previous result in `event.systemPrompt` |
| | `{ message: { customType, content, display?, details? } }` | Writes a custom message to the session before the user message. The model can see it | Every handler's message is written, in handler order |
| `context` | `{ messages }`, or modify `event.messages` in place | Changes only the conversation sent to the model for this one request, not the session | Applied in turn; each handler sees the previous result |
| `context_with_system` | `{ messages }`, or modify in place | Same as above, but you can see and change the system message. The kernel does not put the system message back as it does for `context`: removing the leading system message is reported as an error, and the request is still sent as returned. After this, the kernel takes only one more step: it removes declarations of tools that are hidden | Applied in turn |
| `prepare_request` | `{ transport?, model? }` | Sends only this one request to a different transport or model. The Agent's own model does not change, and the next request starts from it again | Each overrides the previous; a handler sees the previous choice on the event object |
| `message_end` | `{ message }` | Writes the returned message to the session instead of the original. Its `role` must match the original, or it is ignored | Applied in turn |
| `tool_call` | Modify `event.input` in place | Rewrites the tool arguments. The changed arguments are validated again and then passed to the tool | Each handler modifies the same object |
| | `{ block: true, reason?, terminate? }` | The tool does not run, and `reason` as is becomes the error result the model gets. `terminate: true` asks that the model not be called again after this batch of tool calls; it takes effect only when every result in the batch asks for it | The first block wins; later handlers do not run |
| `before_tool_execution` | `{ block: true, reason? }` | The tool does not run, and `reason` as is becomes the error result the model gets | The first block wins |
| `tool_result` | `{ content?, details?, structuredContent?, isError?, usage? }` | Overrides the tool result with the returned fields; fields not returned stay as they were. If you replace `content` without giving `structuredContent`, the original `structuredContent` is dropped | Each overrides the previous; a handler sees the result as changed so far on the event object |
| `turn_end`, `agent_before_settle` | `{ entries? }` | Appends entries to the session. `entries` replaces the whole list | A later handler's `entries` replaces the earlier one's entirely; to keep earlier entries, start from `event.entries` and append |
| | `{ continue? }` | `true` asks for one more request to the model | The last handler that gives `continue` decides; `event.continue` holds the current value |
| `model_select` (`before`) | `{ cancel: true, reason? }` | Does not switch, and `after` does not fire. The Promise that `setModel()` returns resolves to `false` (check it after `await`) | The first cancel wins |
| | `{ model }` | Switches to a different model instead | Applied in turn; each handler sees `event.selectedModel` |

The return values of `tool_call` and `before_tool_execution` are checked: they must be `undefined`, `null`, or an object, and in the object `block` and `terminate` must be booleans and `reason` must be a string when present. A value that fails the check counts as the handler throwing, and the call is blocked. Fields are optional: `{}` and `{ block: false }` are the same as returning nothing. `{ block: true }` without `reason` uses the default message `Tool call blocked by extension` for both events.

### Rewriting arguments and blocking tool calls

<!-- snippet: examples/extension/events-effects.test.ts#tool-call-guard -->
```ts
/** Rewrites the arguments of `echo` calls and refuses empty ones. */
const echoGuard: Extension = (api) => {
	api.on("tool_call", (event) => {
		if (event.toolName !== "echo" || typeof event.input.text !== "string") return undefined;
		// Rewrite arguments by editing event.input in place; a returned value cannot change them.
		event.input.text = event.input.text.trim();
		// Block the call: the tool does not run and the model reads the reason as an error result.
		if (event.input.text === "") return { block: true, reason: "echo needs some text" };
		return undefined;
	});
};
```

Both `tool_call` and `before_tool_execution` can block; they differ in timing. `tool_call` runs before argument validation and can change the arguments. `before_tool_execution` sees the final arguments, validated and no longer changing, which makes it the place to decide whether a call is allowed. A blocked call fires no `tool_execution_*` and no `tool_result`, but its error result still goes through `message_start` and `message_end` and is written to the session as a tool result message.

### Rewriting tool results

<!-- snippet: examples/extension/events-effects.test.ts#tool-result-redact -->
```ts
/** Hides a word in every successful tool output before the model reads it. */
const redact: Extension = (api) => {
	api.on("tool_result", (event) => {
		if (event.isError) return undefined;
		const text = event.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		if (!text.includes("hunter2")) return undefined;
		// Only the fields returned are replaced; the others stay as the tool left them.
		return { content: [{ type: "text", text: text.replaceAll("hunter2", "[redacted]") }] };
	});
};
```

### Appending entries and asking to continue

<!-- snippet: examples/extension/events-effects.test.ts#turn-end-continue -->
```ts
/** After the first answer, appends a hidden message and asks the model for one more request. */
const secondLook: Extension = (api) => {
	let asked = false;
	// Once per prompt. agent_start would also reset it at each further run of the same prompt.
	api.on("before_agent_start", () => {
		asked = false;
	});
	api.on("turn_end", (event) => {
		if (asked || event.outcome !== "completed" || event.toolResults.length > 0) return undefined;
		asked = true;
		return {
			// `entries` replaces the list: start from event.entries to keep what earlier handlers drafted.
			entries: [
				...event.entries,
				{ type: "custom_message", customType: "second-look", content: "Check the answer once more.", display: false },
			],
			continue: true,
		};
	});
};
```

Each item in `entries` has one of these two shapes:

| Shape | What is written to the session |
| --- | --- |
| `{ type: "custom", customType, data? }` | An extension data entry the model cannot see |
| `{ type: "custom_message", customType, content, display?, details? }` | A custom message the model can see. The host receives a matching `user_message` event |

`continue: true` does not always take effect:

- A cancelled turn (`outcome` is `"aborted"`) does not continue.
- A turn that ended normally continues only when the model has something new to respond to: the last message of the conversation is not a model reply (for example, because this handler appended a `custom_message`), or messages are queued. Otherwise the request is refused and reported to the host as a `turn_end` error.
- A failed turn (`outcome` is `"error"`): when running it again would send the request that just failed unchanged, the request to continue is refused and reported. Appending a `custom_message` to the session, or first removing the failed reply from the conversation, makes it run again. The [retry extension](built-in.md#yophontau-ext-retry) does the latter, which says that the same request really should be sent once more.
- The host gave the Agent a `finishTurn` that returned `{ action: "end" }` for this turn: the run ends after `turn_end`, `continue: true` does not take effect, and this is reported to the host as a `turn_end` error. The `entries` the handlers returned are still written.

To remove it, call `await ctx.appendContextEdit(event.messageEntryId, null)`. Every message in the session log has an entry id, and `event.messageEntryId` is the id of this turn's reply. `appendContextEdit(id, null)` appends a record to the log so that the context sent to the model no longer includes that message. The original message is still in the log; it is not deleted.

Failed and cancelled replies are left out when the kernel builds a request, whether or not they are still in the conversation, and no transport receives them. So when an appended `custom_message` makes a failed turn rerun, the next request has that message and not the failed reply.

Both `turn_end` and `agent_before_settle` can ask to continue, for different purposes:

- `turn_end` fires after every turn and suits work on that turn's reply, like `secondLook` above. In a turn with tool results (unless every result asked to `terminate`), the kernel makes the next request with those results anyway, so `continue` has no effect there.
- To make sure the model responds once more before the run ends, use `agent_before_settle`. It fires when the run would end and no messages are queued. It still fires, and `continue: true` still takes effect, when the host's `finishTurn` ended the run. The continuation it asks for is a new run in the same prompt, which fires `agent_start` again.

## Common pitfalls

- **Sending a message unconditionally in `agent_end` keeps the agent running forever.** A message sent from an `agent_end` handler starts another run, and the end of that run fires `agent_end` again. Guard the send with a condition that holds only once.
- **State in closures outlives prompts and sessions.** The "asking to continue" example above resets `asked` in `before_agent_start` (which fires once per prompt); without that, it works only for the first prompt. Variables in an extension factory's closure belong to the registry and are not reset when the session changes; see [Lifecycle](lifecycle.md).
- **Do not reset a "once per prompt" flag in `agent_start`.** When `agent_before_settle` asks to continue, a new run starts and fires `agent_start` again: the flag is reset, the handler asks to continue again, and the prompt never ends (the Agent's turn limit, `maxTurnsPerPrompt`, is unlimited by default). Reset it in `before_agent_start`.
- **`context` fires on every request.** Its changes are not saved, so you add them again for the next request. Besides the requests the loop sends, `ctx.nextRequest()` also runs `context` handlers while it prepares the request content (unless you pass `{ context: false }`).
- **`message_end` fires for more than model replies.** To handle only model replies, check `event.message.role === "assistant"` first.
- **Write to the session from a handler with `ctx.writer`, not with the `api` you kept from setup.** After the session changes, actions on the old `api` throw `stale_extension`; see [When a handler throws](handler-errors.md#the-cases-of-stale_extension).
- **What happens when a handler throws depends on the event.** Errors in notification events are isolated; errors in events such as `context` and `message_end` make `prompt()` throw. The full table is in [When a handler throws](handler-errors.md).

## Custom events

Besides the kernel events, hosts and extensions can define their own events. Whoever defines an event fires it and decides what handler return values mean; other extensions subscribe with `api.on` as usual.

<!-- snippet: examples/extension/events-effects.test.ts#define-event -->
```ts
/** The event's types, added to the kernel's event map so that api.on("deploy_finished", ...) is typed. */
interface DeployFinishedEvent {
	type: "deploy_finished";
	ok: boolean;
}
declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		deploy_finished: { event: DeployFinishedEvent; result: { note?: string } | undefined };
	}
}

/** Owns `deploy_finished`: defines it during setup and dispatches it with the channel it got back. */
function deployEvents(notes: string[]): Extension {
	return (api) => {
		const channel = api.defineEvent("deploy_finished");
		api.on("agent_end", async (_event, ctx) => {
			if (!channel) return;
			// This example dispatches the event twice to show both ways; an owner normally picks one.
			// notify(): every handler runs, results are ignored, a throwing handler is reported.
			await channel.notify({ type: "deploy_finished", ok: true }, ctx);
			// handlers() + guarded(): the owner decides what the results mean.
			for (const handler of channel.handlers()) {
				const result = await channel.guarded(() => handler({ type: "deploy_finished", ok: true }, ctx));
				if (result?.note) notes.push(result.note);
			}
		});
	};
}

/** Another extension subscribes like to any kernel event. */
const deployListener: Extension = (api) => {
	api.on("deploy_finished", (event) => ({ note: event.ok ? "deploy succeeded" : "deploy failed" }));
};
```

- `api.defineEvent(name)` can only be called during setup, and returns the event's channel. If the name is already taken by the kernel, the host, or another extension, it returns `undefined` and leaves a warning in `registry.warnings`.
- The channel works only after the extensions have finished loading. Calling `notify()`, `handlers()`, or `guarded()` directly in the setup function throws, which is why the example calls them from a handler.
- The channel has three methods. `notify(event, ctx)` runs every handler in turn, ignores return values, and isolates errors. `handlers()` returns a snapshot of the handler list, and the owner decides how to call them and combine the results. `guarded(run)` runs some code and, if it throws, reports the error to the host and returns `undefined`. There are two ways to fire an event: use `notify()` when you only need to notify, and loop over `handlers()` when you need the return values. The example calls the same subscribers twice to show both; in practice you pick one.
- The event's types are added to `ExtensionEventMap` through declaration merging. Declaration merging applies to the whole TypeScript project, so give your event names a prefix of your own to avoid clashing with other packages.
- Subscribing to an event name nobody defines is not an error, because the same extension may run in a host that does not have that event. A host can list such names with `registry.undefinedEvents()` to catch typos, and find out who defined an event with `registry.eventOwner(name)`.

A host defines events by passing `HostExtensionPoints.events` when it loads the registry, then gets a channel with `registry.channel(name)` to fire them. The events defined by packages in the repository:

| Package | Events |
| --- | --- |
| `@yophon/tau-ext-retry` | `auto_retry_start`, `auto_retry_end` |
| `@yophon/tau-ext-compaction` | `session_before_compact`, `session_compact`, `session_compact_failed` |
| `@yophon/tau-ext-subagents` | `subagent_start`, `subagent_stop` |
| `@yophon/tau-ext-resources` | `resources_discover` |
| `@yophon/tau-providers` | `before_provider_headers`, `before_provider_request`, `after_provider_response`, `provider_stream_event` |
| `@yophon/tau-sessions` | `session_before_tree`, `session_tree`, `session_before_fork`, `session_before_switch` |
| `@yophon/tau-host-ext` | `user_bash`, `ui_prompt_start`, `ui_prompt_end`, `project_trust`, `command_prompt`, `thinking_level_select` |

These events fire only when the corresponding extension or host is installed.

### A message bus between extensions

For notifications that need no return value and no `ctx`, use the lighter `api.events`: one bus per registry that sends and receives arbitrary data by channel name.

<!-- snippet: examples/extension/events-effects.test.ts#event-bus -->
```ts
/** api.events: plain publish and subscribe between the extensions of one registry, no ctx, no results. */
const publisher: Extension = (api) => {
	api.on("tool_execution_end", (event) => {
		api.events.emit("echo:done", { toolName: event.toolName, isError: event.result.isError === true });
	});
};

function subscriber(seen: unknown[]): Extension {
	return (api) => {
		const off = api.events.on("echo:done", (data) => {
			seen.push(data);
		});
		api.onDispose(off);
	};
}
```

`emit` calls the handlers synchronously in subscription order. When a handler throws or its returned Promise rejects, the error is reported to the host under the event name `events:<channel>`. An `emit` called during setup is held until this extension has loaded successfully. The host uses the same bus through `registry.events`. To give other extensions an interface they can call rather than a notification, use [services](services.md).

## Extension events and host events

tau has two sets of events. Some names overlap, but they are not the same thing:

| | Extension events | Host events (`AgentEvent`) |
| --- | --- | --- |
| Used by | Extensions | The host program that embeds tau |
| How you get them | `api.on(eventName, handler)` | `for await (const event of agent.prompt(...))` |
| Can they change the run | Some can (see the tables above) | No, read-only |
| Content | Every step of the run, including each stage before a request is sent | The results a host needs to display and record: text deltas, messages, tool results, the end |

There are ten host events. How they map to extension events:

| Host event | Meaning | Closest extension event |
| --- | --- | --- |
| `text_delta`, `reasoning_delta`, `tool_call_delta` | Deltas of a model reply | `message_update` |
| `assistant_message` | A model reply has been written to the session | `message_end` (the result after handlers rewrote it) |
| `user_message` | A message entered the session during a run: a steering message, a follow-up message, or a custom message appended by a boundary handler | `message_end` |
| `tool_start` | A tool call has passed all `tool_call` handlers and argument validation, and has not reached `before_tool_execution` (approval) yet. `input` holds the arguments after rewriting; a call blocked or found invalid before this point gets the event too, without `input` | none |
| `tool_update` | Progress output from a tool | `tool_execution_update` |
| `tool_result` | A tool result has been written to the session | the final result after `tool_result` and `message_end` |
| `agent_end` | A run ended. A prompt may have several | `agent_end` |
| `agent_settled` | The prompt is completely over. Always the last event when `prompt()` does not throw | `agent_settled` |

The extension events `input`, `before_agent_start`, `turn_start`, `context`, and `turn_end` have no host counterpart. For an extension to tell the host about its own state, accept a callback in the factory function's options (as the retry extension's `onEvent` does), or use the message bus above.

## Related

- [Your first extension](first-extension.md)
- [When a handler throws](handler-errors.md)
- [Writing to the session: `ctx.writer`](session-writes.md)
- [Lifecycle](lifecycle.md)
- [Host and extension events reference](../reference/events.md)
