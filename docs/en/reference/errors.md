# Error codes

This page lists every error code of the kernel's `TauError`, which operation throws each one, and what the caller should do about it. The sections after that cover the error messages when a model request fails, the text the model sees when a tool call is denied, and the other error classes. Look things up here when you need to branch on the type of an error, or when you see a `code` you do not recognize in a log.

`TauError` carries a string `code`. Compare the `code` when you check an error; do not match the text of `message`. The snippet below makes a prompt exceed its turn limit, catches the error and then finishes the work:

<!-- snippet: examples/embed/control-runs.ts#max-turns -->
```ts
// The scripted model calls the tool in each of its first two replies. With a cap of two turns
// the third request, which would bring the answer, is never sent.
const { agent, transport } = newAgent([crawlDocs, crawlDocs, "The docs have 3 pages."], { maxTurnsPerPrompt: 2 });
try {
	for await (const _event of agent.prompt("How many pages do the docs have?")) {
		// Two turns run here.
	}
} catch (error) {
	if (error instanceof TauError) console.log(`${error.code}: ${error.message}`);
}
// Everything up to the limit is in the conversation, and the agent is idle.
console.log(`idle: ${agent.isIdle}, requests sent: ${transport.requests.length}`);
console.log(`conversation: ${transcript(agent)}`);
// resume() runs the loop on the conversation as it stands, with a fresh budget of turns.
for await (const _event of agent.resume()) {
	// The model answers the last tool result.
}
console.log(`answer: ${messageText(agent.messages.at(-1)!)}`);
```

`TauError` is imported from `@yophon/tau-kernel`. `newAgent(script, options)` is a helper in the example file: it creates an `Agent` with `scriptedTransport` (a fake model that answers from a script) and a tool named `crawl`, and here it also passes `maxTurnsPerPrompt: 2`. `crawlDocs` is a reply that calls `crawl` once, and `transcript` prints the conversation on one line. The full file is [`examples/embed/control-runs.ts`](../../../examples/embed/control-runs.ts), and you can run it directly with `node`.

First, tell apart two kinds of failure. They reach the host in different ways:

- **A failed model request** (no network, the service returns 4xx/5xx, the stream breaks, a no-data timeout) is not thrown from `prompt()`. It becomes a model reply with `stopReason` set to `"error"`, written to the session, and the run ends normally. In its event loop the host remembers the last `assistant_message` and checks its `stopReason` after the event stream has been read to the end. See [Error messages when a model request fails](#error-messages-when-a-model-request-fails) below and [When things fail](../embed/errors.md).
- **Usage errors and run limits** (the Agent is busy, the turn limit is exceeded, an option is invalid) make the called method throw a `TauError`. For async methods, the returned Promise is rejected.

This page does not cover every error class. The MCP client (`McpError`, `McpTimeoutError` and others) and the client protocol (`JsonRpcError`) have their own error classes, whose `code` is a numeric JSON-RPC error code or absent altogether. A few helpers (for example `decodeBase64`) throw a plain `Error`.

## `TauError` codes

`TauError` is defined in [`errors.ts`](../../../packages/kernel/src/errors.ts). The type of `code` is `TauErrorCode`, which has 20 values.

| Code | Meaning | What throws it | What the caller should do |
|---|---|---|---|
| `platform_missing` | The runtime lacks a global object the kernel needs | `defaultPlatform()`, when the environment has no `fetch` or `TextDecoder` | Provide your own `Platform`, or use the adapter package for that environment. See [Platform support](../platforms/support.md) |
| `http_error` | The model service returned a non-2xx status | The transport. The actual type is `HttpError`, with two extra fields, `status` and `bodyText` | Not thrown from `prompt()`; see below. For 401/403, check the key. Whether it is retried automatically is decided by the retry extension from the content of the error, not from the status code alone: a rate-limit 429 and 5xx are retried, a 429 for exhausted quota is not |
| `network_error` | The request was not sent or the connection failed | The transport (`Network request failed: …`); the mini-program adapter (`wx.request failed: …`) | Same as above. The end of `message` carries the underlying cause, such as a refused connection |
| `stream_error` | The response stream broke, ended early or had malformed content | The transport (the stream broke before the end marker, the server reported an error inside the stream, the response has no body); the kernel, when a stream ends without a final message or when a transport throws something other than a `TauError` inside the stream; a `{ error }` reply in `scriptedTransport` | Same as above. Whether it is retried also depends on the error text: interruptions such as `Stream ended without finish_reason` are retried, `Response has no body stream` is not |
| `timeout` | A wait exceeded its time limit | The transport's stall detection (by default, no data for 120 seconds: `… timed out: no data for 120000ms`); a tool running longer than `toolScheduling.timeoutMs`, as the reason on that call's abort signal; `registry.close()` waiting longer than its deadline for background tasks or cleanup, recorded in the report's `errors`; `registry.unload(name, { drainDeadline })` waiting longer than its deadline for the extension's background tasks, handed to the error sink (event name `extension_unload`) | A model request timeout is handled like `network_error`. A tool timeout only fires that call's abort signal; the kernel still waits for the tool's `execute` to return, and after it returns the call gets an error result. A tool that ignores the abort signal keeps holding its execution slot |
| `aborted` | The operation was cancelled | After the abort signal fires: the transport (`Request aborted`), `Platform.sleep` (`Sleep aborted`), `compaction.compact()` (`Compaction aborted`) | Usually nothing to do: cancelling a run does not make `prompt()` throw, and the run ends with `agent_settled.aborted === true`. Catch it around your own calls to `sleep` or `compact` |
| `max_turns` | A prompt used up its turn limit without finishing | `agent.prompt()`, `agent.resume()`, `runLoop()`, when `maxTurnsPerPrompt` is set (`maxTurns` for `runLoop`) | Catch it from `for await`. The messages up to the limit are all in the session. The limit is set when the `Agent` is constructed and cannot be changed afterwards; `agent.resume()` adds no new message, continues from the existing conversation, and starts counting turns from zero again |
| `no_host` | An extension called an action that needs the Agent or the host, and it is not there | Calling actions such as `api.sendMessage()`, `api.appendEntry()` or `api.setModel()` before an Agent has been created on the registry (`sendMessage() requires a host that provides this action`); calling `api.sendUserMessage()` while the Agent is idle and the host has not provided `submitPrompt` | The host provides the two actions with `registry.attachHostActions({ submitPrompt, resumeTurn })`, or the extension uses `ctx.writer` inside a handler instead. Calling `sendMessage(message, { triggerTurn: true })` (or `trySendMessage`) while idle when the host has not provided `resumeTurn` does not throw: the message is written as usual, no run starts, and a `no_host` error saying the host lacks `resumeTurn` goes to the host's error sink. See [Writing to the session](../extensions/session-writes.md) |
| `no_session` | The session has no usable id | `ctx.sessionManager.ready()` (or `agent.sessionManager().ready()`) rejects: the session store reports an empty string as its id | Check the `id` the host gave when it created the session store |
| `busy` | The target is held by another operation | Calling `agent.prompt()` again before the run has ended (`prompt() while prompt holds the agent`); calling `agent.appendMessage()` during a run; calling `registry.unload()` while another `add()` or `unload()` has not finished; `registry.handover()` while the Agent is not idle; binding a second Agent to one registry; `compaction.compact()` while the Agent is running | Wait for the current operation to finish before calling. To add a message during a run, use `agent.steer()` or `agent.followUp()`. See [Run control](../embed/control.md). Note that `registry.add()` does not throw in the same situation: it returns normally, and the `errors` in its return value contain one error with `code` `busy` for each extension |
| `unsupported` | A replaceable part does not support the requested feature | Model request events (`before_provider_headers` and others) have handlers but the wrapped transport does not declare support; in that case the error happens during the request and becomes a failed model reply, and is not thrown from `prompt()`. A custom session log lacks a member that is used; a custom loop does not accept steering or follow-up messages; a `ctx` method that needs the session log is called in the lightweight loop; compaction or a summary is requested without an Agent context | Use a part that supports the feature, or do not use the feature. See [Composing your own parts](../embed/compose.md) |
| `cancelled` | An extension's handler cancelled the operation, or the host dropped a message an extension had queued | `compaction.compact()`, when a `session_before_compact` handler returned `{ cancel: true }`; a message an extension queued with `trySendMessage` was taken by the host with `agent.clearQueue()`, and the host started the next prompt without writing it back with `agent.appendMessage()`: that message's `recorded` rejects with it (and it goes to the error sink) | When a compaction is cancelled, treat it as a normal result, not a fault. When a message was dropped, the extension keeps the result and resends it later; see [Background tasks](../extensions/background-tasks.md#when-the-result-cannot-be-delivered) |
| `compaction_failed` | A compaction or summary request failed | `compaction.compact()` (which first fires the `session_compact_failed` event); a one-off request outside the conversation, such as `completeText()`, that failed or was truncated | For manual compaction, tell the user. Compactions the loop starts on its own do not throw when they fail: if compaction near the limit fails, the turn sends its request without compacting; if recovery compaction after a context overflow fails, the turn is not run again and the run ends with that failed reply |
| `not_running` | A steering or follow-up message was sent with no run in flight | Calling `agent.steer()` or `agent.followUp()` while the Agent is idle (`steer() needs a run in flight; nothing was queued. Start one with prompt()`), including when the run ends while the `input` handlers are still working on the message | The message was not queued; send it with `agent.prompt()`. See [Run control](../embed/control.md) |
| `invalid_response` | The model service returned content that cannot be parsed or is inconsistent | `StructuredOutputError` from `request()` (`@yophon/tau-ext-output`) uses this code too: the tries are used up without a valid answer. The transport: data in the stream is not valid JSON (`Failed to parse stream event: …`, or `Failed to parse stream chunk: …` for the OpenAI-compatible protocol); the Anthropic and OpenAI Responses protocols meet an unknown stop reason. `runLoop()`: one model reply has two tool calls with the same id (`Invalid reply: duplicate tool call …`) | From the transport, not thrown from `prompt()`; see below. Most likely the endpoint URL or the protocol is wrong. From `runLoop()`, thrown from `for await`, and that reply is not passed to `append` |
| `invalid_tool` | A tool definition is invalid | `new Agent()`, `api.registerTool()`, `fixedTools()`: the tool's `parameters` is not a JSON Schema object | Fix the tool definition. See [Custom tools](../embed/tools.md) |
| `invalid_options` | An option passed in is invalid | Constructing an `Agent` without `transport`; a member of `hostContext` has the same name as a kernel member (thrown when constructing the `Agent` or calling `setHostContext()`); an invalid `maxTurns` for `runLoop()`, or `tools` that did not come from `fixedTools()`; a history passed to `runLoop()` with a tool call that has no result (`Invalid history: missing tool result`); an inconsistent history passed to `runLoop()` or `inspectHistory()`: a result without a matching call (`unpaired tool result`), or two calls that both have no result yet and share an id (`duplicate tool call`); an invalid `toolScheduling` value, or one that needs `Platform.sleep` on a platform without it; an empty name for `createServiceKey()`; `background` or `powershell` without `shell` for `createCodingTools()`; `assembly.createAgent()` without a registry, or with one that lacks this assembly's extensions; a `registry.unload()` target that does not exist or that another extension depends on; a `registry.close()` or `registry.unload()` deadline that is not a Promise; a `registry.handover()` callback that returned a Promise; a mistake in a `scriptedTransport` script | Fix the calling code. `message` says which option |
| `invalid_extension` | An extension registered something invalid, or an extension failed to load | An extension fails to load under `ExtensionRegistry.load(exts, { strict: true })`; a required extension fails to load in `assembly.load()`; an extension declares a dependency on an extension that does not exist; an extension has the same name as a loaded one; what was passed is not an extension, for example because `.extension` was left off; `api.onDispose()` receives something that is not a function; the `label` of `ctx.tasks.register(label, cancel)` is not a non-empty string, or `cancel` is given but is not a function; `api.provide()` is given no value; a command has no handler | Fix the extension. Without `strict`, a load failure does not throw and is recorded in `registry.loadErrors`. The kernel also uses this code internally when a `tool_call` or `before_tool_execution` handler returns an invalid result, but it is not thrown to the caller: that tool call is blocked and the error goes to the host's error sink |
| `stale_extension` | An `api` or `ctx` that is no longer valid was used | An extension stored the `api` it received at setup, or the `ctx` from some handler call, and kept using it after it became invalid | See the note after the table |
| `invalid_state` | The operation is not possible in the current state | `agent.resume()` with nothing to answer (`Nothing to resume: the conversation is empty or already answered`); a request after a `scriptedTransport` script is used up; a `registry.handover()` callback that did not create exactly one Agent on this registry; writing a compaction result whose `firstKeptEntryId` is not on the current branch; a custom loop calling `enterLoop()` outside a prompt; the kernel finding that the request content disagrees with the session log | For the first few, fix the calling code or the test script. The last one is a kernel bug; please report it |

Background on `stale_extension`: `api` and `ctx` are bound to "the current Agent on this registry", and are not valid forever. Four situations invalidate a stored reference: the registry is closed or replaced by a new registry (for example when extensions are reloaded); the extension is unloaded; the extension failed during setup; the host hands the registry over to another Agent (`registry.handover()`, which the host does when it creates, restores or forks a session; the registry and extensions stay, only the Agent changes). `message` says which one happened. To avoid it, inside a handler use only the `ctx` that this call received; its `ctx.writer` is the entry point for writing to the session and always points to the current Agent. When background work writes later, use `ctx.writer.trySendMessage`: once the writer is no longer valid it does not throw `stale_extension` but returns `{ status: "stale" }`. See [Writing to the session](../extensions/session-writes.md) and [When a handler throws](../extensions/handler-errors.md).

## Error messages when a model request fails

A transport is a function: when called, it returns an event stream, and the kernel produces events as it reads. What happens depends on where the failure occurs:

- **An error is thrown while the stream is being read**, or the stream ends without a final message: the kernel catches it and turns it into a failed model reply, and `prompt()` does not throw. The table below describes this case.
- **The transport function throws as soon as it is called**, before returning a stream: the exception is thrown from `prompt()` as is, and the user message stays in the session; before that, extensions get `agent_end` and `agent_settled` with `error`. The four transports in `@yophon/tau-providers` never do this; `scriptedTransport` does when its script is used up or a function in the script throws.

| Where | What you get |
|---|---|
| The `assistant_message` event and that message in the session | `stopReason` is `"error"` (`"aborted"` when cancelled), and `errorMessage` is the error's `message` |
| The extension `turn_end` event | `event.failure` is the error thrown in the stream. If it was a `TauError`, it is that error itself; if something else was thrown, the kernel wraps it in a `TauError` with `code` `stream_error` and puts the original in `cause`. The field is absent when the server reports the error through a stream that ends normally (the final message itself is marked `stopReason: "error"`) |

From the event stream the host gets only the `errorMessage` string, not the error object. To count errors by code, install a tracer on the registry (`registry.setTracer()`); each turn's span has an `errorCode`. Common shapes of `errorMessage`:

| Shape of `errorMessage` | Comes from |
|---|---|
| `HTTP 401: {…response body, up to 2000 characters…}` | `HttpError`: the service returned a non-2xx status |
| `Network request failed: fetch failed (ECONNREFUSED …)` | `network_error`: the parentheses hold the innermost underlying cause |
| `Response stream timed out: no data for 120000ms` | `timeout`: stall detection |
| `Stream ended without finish_reason` and similar | `stream_error`: the stream ended early |
| `Failed to parse stream event: …`, `Failed to parse stream chunk: …` | `invalid_response` |

To read the error object from an extension, subscribe to `turn_end`. The sketch below prints the classification of each failure:

```ts
import type { Extension } from "@yophon/tau-kernel";
import { classifyFailure } from "@yophon/tau-providers";

const failureLog: Extension = (api) => {
	api.on("turn_end", (event) => {
		if (!event.failure) return undefined;
		const verdict = classifyFailure(event.failure, event.message);
		console.log(event.failure.code, verdict.retryable, verdict.overflow, verdict.reason);
		return undefined;
	});
};
```

The error object carries two layers of information. `code`, `message` and `cause` come with the kernel's `TauError`, and `HttpError` adds two more fields. `failureInfo` is a judgment that the transports in `@yophon/tau-providers` attach; the kernel does not know about it:

```ts
class HttpError extends TauError {
	readonly status: number;
	readonly bodyText: string;
}

interface FailureInfo {
	overflow?: boolean; // the request ran out of context
	retryable?: boolean; // a transient failure worth repeating
	reason?: "rate_limit" | "overloaded" | "network" | "auth" | "billing";
	retryAfterMs?: number; // what the server asked to wait
}
```

Any field of `failure.failureInfo` may be missing. `classifyFailure(failure, message)` fills in the missing ones by built-in rules (mostly by matching the error text), and the `overflow` and `retryable` it returns always have values. The retry and compaction extensions use it to decide whether to retry, compact or switch models. When you write your own transport, attach your judgment with `annotateFailure(error, info)`, and use `await httpFailure(response)` to get an `HttpError` that carries `Retry-After` (it reads the response body, so it is async).

To show the user an error message that includes the underlying cause, use the kernel's `describeError(error)`.

## Denial text in tool results

A blocked tool call does not throw. The model receives an error tool result, and the host sees `result.isError === true` in the `tool_result` event.

Calls blocked by the permission extension (`@yophon/tau-permissions`) start with `Denied by policy:`:

| Text | Situation |
|---|---|
| `Denied by policy: <reason>` | The policy denied the call outright: it matched a deny rule, or the current permission mode does not allow calls at this risk level |
| `Denied by policy: approval required (<reason>), but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare what the tool changes (effects), or use a more permissive mode.` | Approval is required, but the host provided no `ask` and there is no interface to ask through |
| `Denied by policy: approval required (<reason>), and <explanation>` | Approval is required, and the current permission mode does not allow asking (in `ci` mode the explanation is `ci mode never asks`) |
| `Denied by policy: approval declined (<reason>)` | The user was asked and declined |
| `Denied by policy: approval cancelled (<reason>)` | The run was cancelled while the approval prompt was still open, and nobody answered |
| `Denied by policy: approval failed (<error text>)` | `ask` itself threw |
| `Denied by policy: approval required (<reason>), but no approval handler is available` | A subagent's call needs approval under its parent's policy, and the subagent has no approval step of its own |

`<reason>` is the explanation from the policy, for example `Bash(rm *) (deny rule in settings.json)`. Without one, it is a description of risk level plus permission mode, such as `medium-risk tool call in supervised mode`. For the full approval flow, see [Approvals](../embed/approvals.md).

Denial text from the kernel and other extensions:

| Text | Situation |
|---|---|
| The handler's `reason` as is, with no prefix | An extension's `tool_call` or `before_tool_execution` handler returned `{ block: true, reason }`. The `Denied by policy:` texts above are what the permission extension returns from `before_tool_execution` |
| `Tool call blocked by extension` | Same as above, and the handler gave no `reason` |
| `Tool call blocked: a tool_call handler failed (<error text>)` | A `tool_call` handler threw or returned an invalid result, and the call is treated as blocked |
| `Tool call blocked: a before_tool_execution handler failed (<error text>)` | A `before_tool_execution` handler threw or returned an invalid result |
| `Operation aborted` | The run was cancelled before a tool call in the model's reply started |

## Other error classes

Failures related to files, sessions and the shell use their own error classes. They also carry a string `code`, and all are exported from `@yophon/tau-kernel`:

| Error class | Values of `code` | Thrown by |
|---|---|---|
| `FileError` | `not_found`, `permission_denied`, `is_directory`, `not_directory`, `invalid`, `unknown` | Implementations of the file system capability (`NodeFileSystem`, `OpfsFileSystem` and others). Has an extra `path` field |
| `SessionError` | `invalid_session`, `invalid_entry`, `invalid_fork_target`, `not_found` | Session storage and the session repository: a corrupted session file, an invalid entry, a fork target that is not a user message, an entry that cannot be found |
| `ShellError` | `spawn_error`, `timeout`, `aborted` | Implementations of the shell capability (`NodeShell`): the process fails to start, the command times out, or it is cancelled. |

The built-in file and command tools catch these errors and turn them into error tool results for the model. When the host calls these capabilities directly, it must catch them itself.

## Related

- [When things fail](../embed/errors.md)
- [Retries and compaction](../embed/reliability.md)
- [Approvals](../embed/approvals.md)
- [When a handler throws](../extensions/handler-errors.md)
- [Event reference](events.md)
