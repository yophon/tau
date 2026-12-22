# When things fail: how failures reach the host

This page covers what the host (the program you write that embeds tau) sees when a prompt does not finish cleanly: a failed model request, a reply cut off by the output limit, a cancelled run, a tool that throws, and the cases that make `prompt()` throw. Read it before you write the host's error handling.

The most important point: **a failed model request does not make `prompt()` throw.** The kernel records the failure as a model reply marked as an error, and the run ends as usual. The host remembers the last reply inside the loop that reads events and inspects it after the loop ends:

<!-- snippet: examples/embed/errors-outcomes.ts#outcome -->
```ts
/** How one prompt ended, as a host would tell its user. */
type Outcome =
	| { status: "answered"; text: string }
	/** The reply stopped at the output limit: the text is incomplete. */
	| { status: "truncated"; text: string }
	| { status: "failed"; error: string }
	| { status: "cancelled" }
	/** The run ended right after a batch of tools, without a closing answer from the model. */
	| { status: "ended_after_tools" }
	/** The model was never asked: an extension took the input. */
	| { status: "no_reply" };

async function ask(agent: Agent, input: string, onEvent?: (event: AgentEvent) => void): Promise<Outcome> {
	let reply: AssistantMessage | undefined;
	let aborted = false;
	for await (const event of agent.prompt(input)) {
		onEvent?.(event);
		// Only remember the reply here. One with stopReason "error" may be an attempt that a retry
		// extension is about to run again, and a later reply replaces it.
		if (event.type === "assistant_message") reply = event.message;
		if (event.type === "agent_settled") aborted = event.aborted;
	}
	// The loop is over, so `reply` is the model's last reply of this prompt.
	if (aborted) return { status: "cancelled" };
	if (!reply) return { status: "no_reply" };
	switch (reply.stopReason) {
		case "error":
			return { status: "failed", error: reply.errorMessage ?? "Model request failed" };
		case "length":
			return { status: "truncated", text: messageText(reply) };
		case "toolUse":
			return { status: "ended_after_tools" };
		default:
			return { status: "answered", text: messageText(reply) };
	}
}
```

The decision uses only two things: the last `assistant_message` the loop received, and `aborted` on `agent_settled`. `Agent`, `AgentEvent`, `AssistantMessage`, and `messageText` in the code are all imported from `@yophon/tau-kernel`.

The output in the sections below comes from two scripts you can run as they are. They need no key: a scripted model, `scriptedTransport`, answers the requests (see [Testing your host without a key](testing.md)):

```bash
node examples/embed/errors-outcomes.ts
node examples/embed/errors-thrown.ts
```

In the scripts, `newAgent(transport, options)` builds an `Agent` over the given transport, and `report(agent)` sends one prompt through the `ask()` function above, prints each event it receives as one indented line in arrival order, and then prints the outcome `ask()` returned.

## What the kernel does when a model request fails

The transport is the function that sends a request to the model and streams back the reply. When the network is down, the service returns a 4xx or 5xx, or the stream breaks off, the transport throws while the stream is being read, or the stream ends without a final message. The kernel then:

1. Builds an assistant message itself: `stopReason` is `"error"`, `errorMessage` is the error text (`Stream ended without a final message` when the stream ended early), and `content` holds whatever streamed before the failure.
2. Writes that message to the conversation like a normal reply. The host receives an `assistant_message` event.
3. Does not run any tool calls in that reply.
4. Ends the run. The host receives `agent_end`. When no messages are queued and no extension asks to continue, the prompt ends here, followed by `agent_settled` (with `aborted` set to `false`).

<!-- snippet: examples/embed/errors-outcomes.ts#failed-request -->
```ts
// The request fails. prompt() does not throw: the failure is recorded as the model's reply.
const failing = newAgent(scriptedTransport([{ error: "HTTP 400: unknown model" }]));
await report(failing);
const failed = failing.messages.at(-1) as AssistantMessage;
console.log(`recorded: stopReason "${failed.stopReason}", errorMessage "${failed.errorMessage}"`);
```

```text
  assistant_message stopReason: error
  agent_end         last message: assistant
  agent_settled     aborted: false
outcome: {"status":"failed","error":"HTTP 400: unknown model"}
recorded: stopReason "error", errorMessage "HTTP 400: unknown model"
```

One more case takes the same path: the transport delivers a final message normally, but the message itself is marked `stopReason: "error"`. The kernel then uses that message as the transport gave it. The transport decides what `content` and `errorMessage` contain, and `errorMessage` may be missing.

A transport that throws as soon as it is called, before it returns a stream, does not count as a failed model request. The error is thrown from `prompt()`; see "When `prompt()` throws" below.

For the common shapes of `errorMessage` (`HTTP 401: …`, `Network request failed: …`, and so on), see [Error codes](../reference/errors.md#error-messages-when-a-model-request-fails).

To have the model answer again after a failure, call `agent.resume()`. It adds no new message and sends another request over the existing conversation. When the conversation is empty, or its last reply finished normally, there is nothing to resume, and it throws a `TauError` with `code` `"invalid_state"`.

## Why you wait for the loop to end

The kernel does not retry on its own. Retrying, switching to a fallback model, and compacting and trying again after a context overflow are all done by extensions. With a retry extension installed, each failed attempt still reaches the host first as an `assistant_message` with `stopReason` `"error"`; the turn then runs again, and the host receives another reply. So:

- **Do not throw, break out, or report a failure in the loop as soon as you see an `assistant_message` that failed.** It may be retried right away. Only remember it; a later reply replaces it.
- **Do not judge the outcome by the last message in `agent_end.messages`.** That last message is not always the model's reply: it is a tool result when a tool ended the run early, and a custom message when an extension appended something after the reply. A single prompt can also produce more than one `agent_end` (see [Run control](control.md#prompts-runs-and-turns)).

For the full event order in these cases, what to do with the partial text a failed attempt already streamed, and which failures are retried, see [Retries and compaction](reliability.md#how-the-host-reads-the-final-outcome).

## The `stopReason` of the last reply

After the loop ends, check `agent_settled.aborted` first. If it is `true`, the run stopped because it was cancelled, whether that happened while the model was answering or while a tool was running. It describes the run, not the last reply: if a transport you wrote ignores the abort signal and returns a complete reply as usual, that reply has `stopReason` `"stop"` and `aborted` is still `true`. If it was not cancelled, the `stopReason` of the last reply tells the cases apart:

| `stopReason` | Meaning | What the host does |
| --- | --- | --- |
| `"stop"` | The model finished | Show it as usual |
| `"length"` | The output limit cut the reply off, so the content is incomplete | Tell the user the answer was cut off. You can also have the kernel ask for a continuation automatically; see "Replies cut off by the output limit" below |
| `"error"` | The model request failed and no retry saved it (no retry extension is installed, this kind of failure is not retried, or the retries ran out) | Show `errorMessage`. You can offer a "Retry" action that calls `agent.resume()` |
| `"aborted"` | The prompt was cancelled while the model was answering | `content` holds the part that had already streamed. `agent_settled.aborted` is `true` as well |
| `"toolUse"` | The reply asked for tools, and the run did not send another request to the model | Usually treat it as finished; the results are in the tool results. The sources are listed below |

The output of running each outcome once:

```text
== 1. "stop": the model finished its answer ==
  assistant_message stopReason: stop
  agent_end         last message: assistant
  agent_settled     aborted: false
outcome: {"status":"answered","text":"Faster startup and two bug fixes."}

== 2. "length": the output limit cut the answer off ==
  assistant_message stopReason: length
  agent_end         last message: assistant
  agent_settled     aborted: false
outcome: {"status":"truncated","text":"The release brings faster"}
```

```text
== 4. "aborted": cancelled while the model was answering ==
  assistant_message stopReason: aborted
  agent_end         last message: assistant
  agent_settled     aborted: true
outcome: {"status":"cancelled"}
kept text: "Faster "

== 5. Cancelled while a tool was running ==
  assistant_message stopReason: toolUse
  tool_result       error: Reading was cancelled.
  agent_end         last message: toolResult
  agent_settled     aborted: true
outcome: {"status":"cancelled"}

== 6. "toolUse" as the last reply: a tool ended the run ==
  assistant_message stopReason: toolUse
  tool_result       ok: Saved.
  agent_end         last message: toolResult
  agent_settled     aborted: false
outcome: {"status":"ended_after_tools"}
```

`"toolUse"` normally appears only on replies in the middle of a run: after the tools run, the kernel sends their results to the model in a new request. It becomes the last reply in these cases:

- Every tool result in the batch carries `terminate: true` (see [Custom tools](tools.md#return-values)).
- The host's `finishTurn` option asks to end. `finishTurn(turn, signal)` is an `Agent` constructor option. The kernel calls it after the reply and tool results of each turn are settled and before the extensions' `turn_end`; `turn` is `{ message, toolResults }`. When it returns `{ action: "end" }`, the run ends after this turn. If an extension's `turn_end` handler asks to continue at the same time, the host's decision wins, and that request is ignored and reported to the [error sink](../extensions/handler-errors.md). `finishTurn` is also called for failed and cancelled turns, but its return value is not used there: the run ends by the rules for failure or cancellation.
- The transport delivers a reply marked `"toolUse"` that contains no tool calls. There is nothing to run and no tool result, so the run ends right there.

When a run is cancelled while tools are running, the last reply is also `"toolUse"`, but `aborted` is `true`, so the first check already caught it.

There is also the case where the prompt gets no reply at all:

```text
== 10. An extension takes the input: the model is never asked ==
  agent_end         last message: none
  agent_settled     aborted: false
outcome: {"status":"no_reply"}
```

An extension's `input` handler took over the input (for example, it handled it as a command), so the model was never asked. The host then receives only `agent_end` and `agent_settled`, with no `assistant_message` in between. So the host has to be ready for a prompt that has no reply.

As long as the iteration does not throw, its last event is always `agent_settled`, and there is exactly one.

## Replies cut off by the output limit

When a text-only reply is cut off, `stopReason` is `"length"`, the run ends there, and the text so far stays in the conversation. Pass `continueAfterLength: n` when you construct the Agent and the kernel, in this situation, appends a message asking the model to continue and sends another request, up to `n` times in a row. The default is 0: no continuation. It does not append in two cases: a steering message is already queued (the steering message goes first), or `finishTurn` asks to end.

If the cut-off reply contains tool calls, those calls are **not run**: their arguments may be only half written. The kernel records an error result for each call that explains why and asks for the complete call again, then continues with the next request as usual:

```text
  assistant_message stopReason: length
  tool_result       error: Tool call "read_notes" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.
  assistant_message stopReason: toolUse
  tool_result       ok: Faster startup. Two bug fixes.
  assistant_message stopReason: stop
  agent_end         last message: assistant
  agent_settled     aborted: false
outcome: {"status":"answered","text":"Faster startup and two bug fixes."}
```

If three replies in a row are cut off in the middle of a tool call, the run ends and the last reply has `stopReason` `"length"`.

## Tool errors

A tool whose `execute` throws does not make the run fail. The kernel turns the exception's message into an error result (`isError` is `true`), hands it to the model, and the run continues. A call to a tool that does not exist, arguments that do not match `parameters`, and a call denied by approval are also error results, not exceptions. For how a tool reports failure, see [Custom tools](tools.md#return-values); for the text of these results, see [Error codes](../reference/errors.md#denial-text-in-tool-results).

## The model does not see failed or cancelled replies

Failed replies and the partial replies of cancelled runs are both recorded in the session, and the host can show them as usual. They are normally in `agent.messages` too. The exception is a failed attempt that a retry extension ran again: the extension takes it out of the context before retrying, so it stays only in the session record.

The kernel leaves out assistant messages whose `stopReason` is `"error"` or `"aborted"` when it builds a request, whichever transport you use. So the next request contains neither the error nor the model's half-finished answer: one user message is followed directly by the next. The same holds for the `request.messages` that a transport you write yourself, or the `scriptedTransport` used in tests, receives; they do not need to filter anything.

If the model needs to know that its previous answer was interrupted, the host has to say so in the text of the next prompt.

## When `prompt()` throws

The cases below are not failed model requests. They are usage errors or problems in the host's own parts. The exception is thrown from the `for await` that reads the run; with `startPrompt()`, `done` rejects instead.

| Situation | What is thrown | After it is thrown |
| --- | --- | --- |
| The previous prompt has not finished | `TauError` with `code` `"busy"` | The original run is unaffected and still holds the Agent. See [Run control](control.md#only-one-run-at-a-time) |
| `maxTurnsPerPrompt` is exceeded | `TauError` with `code` `"max_turns"` | The messages before the limit are all in the conversation, and you can call `resume()`. See [Run control](control.md#turn-limit-maxturnsperprompt) |
| The transport throws as soon as it is called, before it returns a stream | The transport's error, unchanged | The user message is already in the conversation, with no reply. You can call `resume()` |
| A write to the session store fails | The store's error, unchanged | The message that failed to write is not in the conversation, even if its content already streamed to the host |
| The host's `finishTurn` throws or returns a rejected Promise | Its error, unchanged | The turn's reply and tool results are already in the conversation |
| `resume()` has nothing to resume: the conversation is empty or already answered | `TauError` with `code` `"invalid_state"` | The conversation is unchanged. Ask a new question with `prompt()` |
| An extension's `input`, `before_agent_start`, `context`, `context_with_system`, `prepare_request`, or `message_end` handler throws | The handler's error, unchanged | See [When a handler throws](../extensions/handler-errors.md) |
| This Agent's extension registry has been handed over to another Agent | `TauError` with `code` `"stale_extension"` | This Agent can no longer be used; use the new Agent |

Except for the `busy` and `stale_extension` rows, the Agent returns to idle after the throw and can take another prompt. The host receives no `agent_settled` for that prompt. When the error is thrown after the turn loop has started (the turn limit, a transport that throws when called, or a failed store write, for example), the extensions' `agent_end` and `agent_settled` handlers still run, with that error in the event's `error`, so they can clean up.

So wrap the loop that reads the run in a `try`:

<!-- snippet: examples/embed/errors-thrown.ts#guard -->
```ts
/** Run one prompt. Returns the exception, if the run threw one. */
async function run(agent: Agent, input: string): Promise<unknown> {
	try {
		for await (const _event of agent.prompt(input)) {
			// Draw the events here.
		}
		return undefined;
	} catch (error) {
		// The run is over and the agent is idle: it can be prompted again.
		return error;
	}
}
```

Take a transport that throws directly as an example:

<!-- snippet: examples/embed/errors-thrown.ts#channel-throws -->
```ts
// A transport reports a failed request by throwing from its stream: that becomes a reply with
// stopReason "error". Throwing from the call itself, before any stream exists, is a bug in the
// channel, and the run rejects with it.
const broken: ChatTransport = () => {
	throw new Error("transport is not configured");
};
const agent = new Agent({ platform, model, transport: broken });
console.log(describe(await run(agent, "Hello.")));
// The question was already written to the conversation; there is no reply to it.
console.log(state(agent));
```

```text
Error: transport is not configured
idle: true, conversation: user
```

Another class of errors is thrown when the Agent is constructed, before any prompt:

<!-- snippet: examples/embed/errors-thrown.ts#constructor -->
```ts
try {
	// A JavaScript caller, or options built at run time, can get past the types.
	new Agent({ platform, model } as AgentOptions);
} catch (error) {
	console.log(describe(error));
}
try {
	const noSchema = { name: "ping", description: "Ping.", execute: async () => ({ content: [] }) };
	new Agent({ platform, model, transport: scriptedTransport([]), tools: [noSchema as never] });
} catch (error) {
	console.log(describe(error));
}
try {
	// What the host adds to the extension context may not be named like something the kernel puts there.
	new Agent({ platform, model, transport: scriptedTransport([]), hostContext: () => ({ messages: [] }) });
} catch (error) {
	console.log(describe(error));
}
```

```text
invalid_options: AgentOptions.transport is required: the kernel speaks no protocol itself (use a transport from @yophon/tau-providers or your own)
invalid_tool: Tool "ping" must declare a JSON Schema object in `parameters`
invalid_options: hostContext member "messages" is named like a kernel member
```

| Problem at construction | `code` |
| --- | --- |
| No `transport` was passed; `toolScheduling` has an invalid value; a member given by `hostContext` has the same name as a kernel member | `"invalid_options"` |
| A tool's `parameters` is not a JSON Schema object | `"invalid_tool"` |
| Tools were given to a composition that does not run tools (see [Composing your own parts](compose.md)) | `"unsupported"` |

To tell errors apart, compare `code`; do not match the text of `message`. For every error code, see [Error codes](../reference/errors.md).

## Extension handler errors

When an extension handler throws, the kernel acts according to the kind of event: it only reports the error, blocks the tool call, withholds the tool's output from the model, or throws from `prompt()`. The table above lists only the last kind. For the behavior of each event and how the host gets isolated errors, see [When a handler throws](../extensions/handler-errors.md).

## Related

- [Run control](control.md): cancellation, `busy`, the turn limit
- [Retries and compaction](reliability.md): automatic retries after a failure, and the event order once retries are installed
- [Testing your host without a key](testing.md): producing failed requests with a script
- [When a handler throws](../extensions/handler-errors.md)
- [Error codes](../reference/errors.md)
