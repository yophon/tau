# Event reference

This page lists every event in tau, for looking up names, fields and return values. tau has two sets of events. Some names overlap, but they serve different purposes:

- **Host events** are the `AgentEvent`s that the host (the program that embeds tau) reads. The host creates an `Agent` object, calls `agent.prompt(input)` to get an event stream, and reads it one event at a time with `for await` to update its interface and decide the outcome. The host can only read these events, not change them.
- **Extension events** are lifecycle events that extensions subscribe to. An extension is a function that receives an `api` object when it loads, and subscribes with `api.on(name, handler)`. Handlers run inside the kernel, and some events let a handler rewrite content, block a tool call or ask the run to continue.

Messages and tool results pass through extensions before they reach the host, so what the host sees in `assistant_message` and `tool_result` is the content after extensions have rewritten it. Tool call arguments come in both forms: in the `tool_start` and `tool_result` events, `toolCall.arguments` is always what the model wrote, and `input` is what the tool actually uses, after extensions have rewritten the arguments and the kernel has validated them.

The names `agent_end`, `agent_settled` and `tool_result` exist in both sets. The first two differ in one field: when a run ends by throwing, the one extensions receive also has `error`, while the host gets that exception from `for await`; `tool_result` has different fields in each. Before you look something up, make sure you know which set you are looking at.

## Three levels: prompt, run, turn

The tables below use these three words throughout. End events fire different numbers of times because they belong to different levels.

| Term | Meaning | Boundaries |
|---|---|---|
| Prompt | One `agent.prompt()` call by the host, from the call until the event stream has been read to the end | Extension events `input` to `agent_settled` |
| Run | A stretch of continuous work within a prompt. Most prompts have a single run | `agent_start` to `agent_end` |
| Turn | One step within a run: one request to the model, plus the tool calls its reply leads to | `turn_start` to `turn_end` |

A run can have many turns. When the model calls a tool, when a steering message or follow-up message arrives mid-run, or when a `turn_end` handler asks to continue, the same run goes through another turn. A second run within the same prompt happens in only two cases: messages are still in the queue at the moment a run ends (for example, ones sent by an `agent_end` handler), or an `agent_before_settle` handler asks to continue.

## Host events

The host reads events with `for await`. The function below prints a run to the terminal and decides the outcome once the event stream has been read to the end:

<!-- snippet: examples/loop/main.ts#show -->
```ts
/**
 * Print a run as it happens. The events are for display only: the messages themselves arrive
 * through `append`, also when the run throws or this loop is left early.
 */
async function show(run: AsyncIterable<AgentEvent>): Promise<void> {
	let reply: AssistantMessage | undefined;
	for await (const event of run) {
		if (event.type === "text_delta") process.stdout.write(event.delta);
		else if (event.type === "tool_start") {
			console.log(`[tool] ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
		} else if (event.type === "tool_result") {
			console.log(`[tool ${event.result.isError ? "error" : "result"}] ${toolResultText(event.result)}`);
		} else if (event.type === "assistant_message") {
			reply = event.message;
		}
	}
	// The last reply tells how the run ended. A failed request does not throw: it is a reply with
	// stopReason "error".
	if (reply?.stopReason === "error") console.log(`[failed] ${reply.errorMessage}`);
	else console.log();
}
```

`AgentEvent`, `AssistantMessage` and `toolResultText` are all imported from `@yophon/tau-kernel`. The `run` parameter is the return value of `agent.prompt(input)` or of the lightweight loop's `runLoop(options)`. The function comes from the lightweight loop example; the `append` in its comment is an option of `runLoop()` and has nothing to do with `Agent`.

`AgentEvent` is defined in [`agent-core.ts`](../../../packages/kernel/src/agent-core.ts) and has 10 kinds. `agent.prompt()`, `agent.resume()` and `runLoop()` all produce this type.

| Event | Fields | Meaning |
|---|---|---|
| `text_delta` | `delta: string` | A delta of the model's reply text |
| `reasoning_delta` | `delta: string` | A delta of the model's reasoning |
| `tool_call_delta` | `index: number`, `name: string`, `argumentsText: string` | The model is writing a tool call. `argumentsText` is the full argument text so far, not a delta; `index` tells apart several calls in the same reply |
| `assistant_message` | `message: AssistantMessage` | A model reply is complete and stored in the session. A failed request also produces this event, with `message.stopReason` set to `"error"` or `"aborted"` and the reason in `message.errorMessage` |
| `user_message` | `message: UserMessage \| CustomMessage` | A message entered the conversation during a run: a steering message (`steer`), a follow-up message (`followUp`), a custom message an extension queued with `sendMessage()` or `trySendMessage()` during the run, or a custom message appended by a `turn_end` or `agent_before_settle` handler. These do not produce this event: the input of `prompt()` itself, messages injected by a `before_agent_start` handler, and custom messages held with `deliverAs: "nextTurn"` or `triggerTurn: false` and then written directly |
| `tool_start` | `toolCall: ToolCall`, `input?: Readonly<Record<string, unknown>>` | A tool call is about to go to approval. The extensions' `tool_call` handlers and argument validation have run, and `input` holds the arguments the tool will use. Calls blocked before this step, calls to unknown tools and calls with invalid arguments also get this event, without `input` |
| `tool_update` | `toolCall: ToolCall`, `partialOutput: string`, `stream?: "stdout" \| "stderr"` | A piece of output a tool reports while it runs |
| `tool_result` | `toolCall: ToolCall`, `result: ToolResult`, `input?: Readonly<Record<string, unknown>>`, `durationMs?: number` | The result of a tool call is stored in the session. Calls that were blocked, had invalid arguments or failed during execution also have a result, with `result.isError` set to `true`. `input` is the same as in `tool_start`. `durationMs` is the time in milliseconds the tool's `execute` itself took, without the extensions' blocking, the argument validation or the wait for the user's approval before it. Only calls that ran (including those that failed while running) have this field; calls that never ran (blocked, denied, invalid arguments, not yet started when cancelled) do not |
| `agent_end` | `messages: readonly AgentMessage[]` | A run ended. `messages` is the full conversation at this point. A prompt has one for each run |
| `agent_settled` | `aborted: boolean` | The prompt is completely over and the Agent is idle again. As long as `prompt()` or `resume()` does not throw, this is always the last event, and there is exactly one. `aborted` means the run stopped because it was cancelled, not that the last reply was cut short: a transport that ignores the abort signal may still return a complete reply |

Keep four things in mind when you read this table:

- **Deciding the final outcome of a prompt**: in the loop, remember the last `assistant_message`, and after the event stream has been read to the end, check its `stopReason`. Whether the prompt was cancelled is in `agent_settled.aborted`. The `show` function above does this. Do not draw a conclusion as soon as an `assistant_message` with an error arrives: with the retry extension installed, a retryable failure first reaches the host as a failed reply, then the turn runs again and a later reply replaces it. Do not look at the last entry of `agent_end.messages` either: it can be a tool result or a custom message, and a prompt can have several `agent_end`s. See [When things fail](../embed/errors.md).
- **When a prompt throws** (for example `max_turns` when the turn limit is exceeded), the exception is thrown from `for await`. The host receives neither the `agent_end` of the run that threw nor the prompt's `agent_settled`. For runs earlier in the same prompt that had already ended, the host has already received their `agent_end`.
- **When an extension takes over a new prompt** (an `input` handler returns `{ action: "handled" }` for the input of `prompt()`), the model is not called. The host receives `agent_end` and then `agent_settled`, and the conversation is unchanged. When a steering message or follow-up message is taken over during a run, only that message stays out of the queue; the run in progress is not affected.
- **`tool_start` does not mean the tool is already running**: after it, the call still goes through approval, and waits its turn when there is a concurrency limit; blocked calls get it too. For the same reason, do not time a tool by the gap between `tool_start` and `tool_result`: that gap includes the time spent waiting for the user to answer an approval question. For the tool's own running time, read `durationMs` on `tool_result`.

### Events from the lightweight loop

`runLoop()` (`@yophon/tau-kernel/loop`) produces the same `AgentEvent`s and ends with `agent_end` and `agent_settled`. How it differs from `Agent`:

- The lightweight loop has no steering queue and no extensions, so it never produces `user_message` and has no extension events at all.
- The `messages` of `agent_end` is a frozen copy of the whole history.
- When the run throws or the host leaves `for await` early, there is no `agent_end`. To get every message, use the `append` callback instead of relying on events; when the host leaves early, it also gets the half-streamed reply, with `stopReason` `"aborted"`. See [The lightweight loop](../embed/loop.md).

### Events extension packages give to the host

Retry and compaction are not part of the kernel. Their progress does not go through `AgentEvent`; each passes it to the host through the `onEvent` callback in its own options. The callback is called inside the loop, in the order things happen relative to `AgentEvent`s.

`createRetry()` and `createCompaction()` both return an object with an `extension` member, and that member is what you give the registry: `ExtensionRegistry.load([retry.extension])`.

Retry extension `createRetry({ onEvent })` (`@yophon/tau-ext-retry`):

| Event | Fields | Meaning |
|---|---|---|
| `auto_retry_start` | `attempt`, `maxAttempts`, `delayMs`, `errorMessage` | A request failed and will be retried after waiting `delayMs` milliseconds. `attempt` starts at 1 |
| `auto_retry_end` | `success: boolean`, `attempt`, `finalError?: string` | A round of retries ended: the retry succeeded, was cancelled, or ran out of attempts; `attempt` is 0 when the service asked for too long a wait and nothing was retried |

Not every failure is retried; for the conditions, see [Retries and compaction](../embed/reliability.md).

Compaction extension `createCompaction({ onEvent })` (`@yophon/tau-ext-compaction`):

| Event | Fields | Meaning |
|---|---|---|
| `compaction` | `result: CompactionResult`, `reason?` | A compaction completed |
| `compaction_failed` | `reason`, `errorMessage?`, `aborted: boolean` | A compaction failed or was cancelled |
| `summarization_retry_scheduled` | `attempt`, `maxAttempts`, `delayMs`, `errorMessage` | The request that writes the summary failed and will be retried |
| `summarization_retry_attempt_start` | `source: "compaction" \| "branchSummary"`, `reason?` | One retry of the summary request starts |
| `summarization_retry_finished` | none | Retries of the summary request ended |

`reason` is `"manual"`, `"threshold"` (the context is close to the limit) or `"overflow"` (recovery after a request failed because the context was too large).

`createCompaction({ onEvent })` receives the compactions the loop starts itself (near the limit, queued requests, recovery after overflow). When you call `compaction.compact(agent, { onEvent })` by hand, the events of that compaction go to the `onEvent` you pass there, and the result also comes back through the return value and thrown exceptions. A branch summary with `compaction.summarizer(agent, { onEvent })` is not a compaction; its `onEvent` receives only the three `summarization_retry_*` events.

The subagent extension (`@yophon/tau-ext-subagents`) also has an `onEvent` in its `runSubagent` options. It receives the subagent's own `AgentEvent`s.

## Extension events

An extension subscribes to events in its setup function. A handler receives the event object and a context, `ctx`:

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

A handler can affect the run in two ways. One is its return value: returning `undefined` (or nothing) means it has no opinion. Events whose "Returns" column says "none" in the table below are for observation only, and whatever their handlers return is ignored. The other is changing the event object in place: `event.input` of `tool_call`, `event.messages` of `context` and `event.headers` of `before_provider_headers` can be edited directly, and the change takes effect regardless of the return value. The example above uses both.

The tables below list only names, when each event fires, and the type of the return value. For the fields of each event, how the results of several handlers combine, and in what order they run, see [Extension events](../extensions/events.md). For what happens when a handler throws, see [When a handler throws](../extensions/handler-errors.md).

### Kernel events

Defined in [`extension-events.ts`](../../../packages/kernel/src/extension-events.ts), 24 in total.

| Event | When it fires | Returns |
|---|---|---|
| `input` | User input arrives, before it is written to the conversation or queued. Fired by `agent.prompt()`, by `agent.steer()` and `agent.followUp()` during a run, and by an extension's `sendUserMessage()` | `{ action: "continue" }`, `{ action: "transform", text, images? }` or `{ action: "handled" }` |
| `before_agent_start` | Once when the input of `prompt()` was not taken over by an `input` handler, before the user message is written to the session. `agent.resume()` also fires it once (it has no `input`) | `{ systemPrompt?, message? }` |
| `agent_start` | A run starts | none |
| `turn_start` | Each turn starts | none |
| `context` | Before each request to the model, with the conversation about to be sent (without system messages) | `{ messages? }`; you can also edit `event.messages` in place |
| `context_with_system` | After all `context` handlers, with the full content including system messages | `{ messages? }` |
| `prepare_request` | Once per request, after the two events above | `{ transport?, model? }`, affecting only this request |
| `message_start` | Once for each message written to the session: user messages, custom messages, tool results (each followed immediately by its `message_end`), and model replies (before the request goes to the transport, while the reply is still empty) | none |
| `message_update` | Each delta of a streaming model reply: text, reasoning, tool calls. Not fired when the final message arrives | none |
| `message_end` | Each message, once it is final and before it is written to the session | `{ message? }`, replacing the message; the role must stay the same |
| `tool_call` | A tool call from the model, before argument validation | `{ block?, reason?, terminate? }`; to change arguments, edit `event.input` in place |
| `before_tool_execution` | After all `tool_call` handlers have run and the arguments pass validation, before the tool runs | `{ block?, reason? }`; the permission extension does approval here |
| `tool_execution_start` | The call passed blocking and validation and is about to run. Blocked calls do not get this event | none |
| `tool_execution_update` | A tool reports output while it runs | none |
| `tool_execution_end` | The tool's `execute` returned or threw, and the result has not entered the conversation yet | none |
| `tool_result` | After the tool runs, before the result is written to the session. Blocked calls do not get this event | `{ content?, details?, structuredContent?, isError?, usage? }` |
| `turn_end` | Each turn ends, with all of the turn's tool results already written to the session. Also fired for a turn whose request failed | `{ entries?, continue? }` |
| `agent_end` | A run ends, including on failure, on cancellation and when it throws. Has `error` when it ended by throwing | none |
| `agent_before_settle` | After `agent_end`, when no messages are queued. Not fired for a cancelled run | `{ entries?, continue? }` |
| `agent_settled` | The prompt is completely over and the Agent is idle. Fired once per prompt, including one an `input` handler took over; has `error` when it ended by throwing. Not fired when the prompt throws before a run starts, for example because an `input` handler threw | none |
| `model_select` | When an extension calls `api.setModel()`, and when the host calls `registry.runModelSelectBefore()` and `registry.notifyModelSelected()`. `event.phase` is `"before"` or `"after"` | `{ cancel?, reason?, model? }`, effective only in the `before` phase |
| `session_start` | When the host calls `registry.notifySessionStart(reason, ctx)` | none |
| `session_shutdown` | When the host calls `registry.notifySessionShutdown(reason, ctx)` | none |
| `session_info_changed` | After the session name changes | none |

A few points that are easy to misread:

- **`message_start` and `message_end` do not fire only for model replies.** Every message written to the session passes through them; use `event.message.role` to tell them apart. Custom messages an extension sends with `sendMessage()` or `trySendMessage()` while the Agent is idle pass through them too. Messages a host writes with `agent.appendMessage()` do not fire these two events.
- **`terminate` only works together with `block: true`.** It means you want no further model request after this batch of tool calls. The run ends after the batch only if every result in the batch asks for this.
- **`tool_execution_start` does not mean the tool has started running.** When a reply contains several tool calls, the kernel first finishes blocking and validation for each call in turn and emits this event, and only then lets them run concurrently. With a concurrency limit configured, calls also wait in a queue; if the run is cancelled in the meantime, `execute` may never be called.
- **`continue: true` does not guarantee the run continues.** A cancelled turn does not continue. A turn that ended normally continues only if the model has something new to respond to (the last message in the conversation is not a model reply, or messages are queued). A failed turn does not run again when that would send the request that just failed unchanged: append a message first, or remove the failed reply from the conversation. Nor does the run continue when the host's `finishTurn` ended it. A request that does not meet these conditions is ignored and reported to the host as an error (not for a cancelled turn).
- **The kernel does not emit `session_start` and `session_shutdown` by itself.** The command-line program emits them; when you embed tau yourself, the host must call the methods in the table above, or extensions that depend on these two events never get notified. See [Lifecycle](../extensions/lifecycle.md).
- **The host calling `agent.setModel()` directly does not fire `model_select`.**

### Events added by packages

Packages outside the kernel define their own events with `api.defineEvent(name)`, and other extensions subscribe to them with `api.on` as usual.

At runtime you can subscribe to any name: if the extension that defines the event is not loaded, the subscription does not fail; it simply never fires. `registry.undefinedEvents()` lists names that someone subscribed to but nobody defined, which helps you catch typos. In TypeScript, the event name passed to `api.on` must be declared in `ExtensionEventMap`: the events of each package in the table below get their types once you import that package; for your own events, first add them to `ExtensionEventMap` with declaration merging, as shown in [Extension events](../extensions/events.md#custom-events).

| Event | Defined by | When it fires | Returns |
|---|---|---|---|
| `auto_retry_start` | `@yophon/tau-ext-retry` | About to retry a failed request | none |
| `auto_retry_end` | `@yophon/tau-ext-retry` | A round of retries ended | none |
| `session_before_compact` | `@yophon/tau-ext-compaction` | Before compaction starts | `{ cancel?, result? }`; can cancel, or supply the compaction result directly |
| `session_compact` | `@yophon/tau-ext-compaction` | Compaction completed | none |
| `session_compact_failed` | `@yophon/tau-ext-compaction` | Compaction failed or was cancelled | none |
| `subagent_start` | `@yophon/tau-ext-subagents` | A subagent starts | `{ context? }`, appended to the subagent's system prompt |
| `subagent_stop` | `@yophon/tau-ext-subagents` | A prompt of the subagent ends (its event stream has been read to the end). Not fired when the subagent is cancelled | `{ continue? }`; if it gives text, the subagent is prompted again with that text as input |
| `resources_discover` | `@yophon/tau-ext-resources` | When the resources extension loads skill and template directories: usually in its own `session_start` handler (`session_start` handlers after it have not run yet at that point); if the host did not send `session_start`, in the first `before_agent_start` | `{ skillPaths?, promptPaths?, themePaths? }` |
| `before_provider_headers` | `@yophon/tau-providers` | Before each model request | none; edit `event.headers` in place: a string adds or replaces a header, `null` removes it |
| `before_provider_request` | `@yophon/tau-providers` | Before the request body is sent | A value other than `undefined` replaces the request body |
| `after_provider_response` | `@yophon/tau-providers` | After the response headers arrive, before the stream is read | none |
| `provider_stream_event` | `@yophon/tau-providers` | For each server stream event parsed | none |
| `session_before_tree` | `@yophon/tau-sessions` | Before navigating in the session tree | `{ cancel?, summary?, customInstructions?, replaceInstructions?, label? }` |
| `session_tree` | `@yophon/tau-sessions` | Navigation completed | none |
| `session_before_fork` | `@yophon/tau-sessions` | Before forking the session | `{ cancel? }` |
| `session_before_switch` | `@yophon/tau-sessions` | Before the host switches to another session | `{ cancel? }` |
| `user_bash` | `@yophon/tau-host-ext` | Before the user runs a shell command directly from the interface | `{ cancel?, reason?, command?, recordInContext? }` |
| `ui_prompt_start` | `@yophon/tau-host-ext` | An extension starts waiting on an interface dialog | none |
| `ui_prompt_end` | `@yophon/tau-host-ext` | An extension stops waiting on an interface dialog | none |
| `project_trust` | `@yophon/tau-host-ext` | The host decides whether to trust a project directory | `{ trusted: "yes" \| "no" \| "undecided", remember? }` |
| `command_prompt` | `@yophon/tau-host-ext` | A slash command the user typed has been expanded into a prompt, before it is sent (skills, prompt templates, MCP prompts) | `{ cancel?, reason? }` |
| `thinking_level_select` | `@yophon/tau-host-ext` | The user switches the thinking level in the interface. `event.phase` is `"before"` or `"after"` | `{ cancel?, reason?, level? }`, effective only in the `before` phase |

These events fire only when the extension or host that defines them is installed. The four `*_provider_*` events also need two pieces of wiring from the host; subscribing alone does not make them fire:

1. Call `createProviderEvents()` (`@yophon/tau-providers`) and load the `extension` of the returned object into the registry.
2. Wrap the transport with `wrap(transport, context)` from the same returned object, and give the wrapped transport to `Agent`.

With [the standard assembly](../embed/standard-assembly.md), `assembly.load()` and `assembly.createAgent()` do both steps for you. The transport itself must also declare support: `before_provider_headers` needs the transport to declare `supportsHeaders`, and the other three need `supportsProviderEvents`. The four protocols built into `@yophon/tau-providers` declare both. If a transport you wrote yourself lacks one of these declarations and a handler subscribes to the matching events, the request fails with `unsupported` and becomes a failed model reply; the kind nobody subscribes to is not affected.

## Related

- [Extension events](../extensions/events.md)
- [When a handler throws](../extensions/handler-errors.md)
- [When things fail](../embed/errors.md)
- [Retries and compaction](../embed/reliability.md)
- [Error codes](errors.md)
