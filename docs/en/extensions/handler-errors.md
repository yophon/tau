# When a handler throws

When an extension's handler throws, the kernel does one of three things depending on the kind of event: it isolates and reports the error, it blocks the tool call, or it makes `prompt()` throw. This page gives the behavior for each event, explains where the host gets these errors, and covers what extension load failures and `stale_extension` errors mean.

The extension below has three handlers that throw. They fall into the first two cases:

<!-- snippet: examples/extension/errors-sink.ts#faulty -->
```ts
/** Three handlers that throw: a notification, a guard and a result transform. */
const faulty: Extension = (api) => {
	api.on("agent_start", () => {
		throw new Error("metrics endpoint is down");
	});
	api.on("tool_call", (event) => {
		if (event.toolName === "risky") throw new Error("policy file is unreadable");
	});
	api.on("tool_result", (event) => {
		if (event.toolName === "lookup") throw new Error("formatter crashed");
	});
};
```

The host loads it, installs an error sink, and prompts as usual:

<!-- snippet: examples/extension/errors-sink.ts#sink -->
```ts
const registry = await ExtensionRegistry.load([{ name: "faulty", factory: faulty }]);
// The sink only chooses where isolated errors go. The run does the same with or without it.
registry.setErrorSink(({ event, error }) => {
	console.log(`sink <- ${event}: ${error.message}`);
});

const agent = newAgent(registry);
for await (const event of agent.prompt("Go.")) {
	if (event.type === "tool_result") console.log(`model reads <- ${toolResultText(event.result)}`);
	if (event.type === "agent_settled") console.log(`run settled, aborted: ${event.aborted}`);
}
console.log(
	`answer: ${agent.messages
		.filter((message) => message.role === "assistant")
		.map(messageText)
		.at(-1)}`,
);
console.log(`unhandledErrors: ${registry.unhandledErrors.length}`);
```

Output (the model's script calls the two tools `risky` and `lookup`):

```text
sink <- agent_start: metrics endpoint is down
sink <- tool_call: policy file is unreadable
sink <- tool_result: formatter crashed
model reads <- Tool call blocked: a tool_call handler failed (policy file is unreadable)
model reads <- Tool lookup already ran and completed, but processing its output failed, so the output is withheld. Do not call it again just to see the output: its effects, if any, already happened.
run settled, aborted: false
answer: All done.
unhandledErrors: 0
```

All three errors reached the sink, and the run finished normally. `risky` did not run; `lookup` ran, but the model cannot see its output. The full script is [`examples/extension/errors-sink.ts`](../../../examples/extension/errors-sink.ts). Run it from the repository root with `node examples/extension/errors-sink.ts`; no API key is needed.

## Behavior per event

"Reported" means: if the host installed an error sink, the error goes to the sink; otherwise it is recorded in `registry.unhandledErrors`. Whether a sink is installed only decides where the error goes. The run proceeds exactly the same either way.

| Event | What happens to the run after the handler throws | Where the error goes |
| --- | --- | --- |
| `agent_start`, `turn_start`, `message_start`, `message_update`, `agent_end`, `agent_settled` | The run completes as usual, and later handlers run as usual | Reported |
| `sendUserMessage` | A user message an extension sent during a run was still passing the `input` handlers when the run ended. The message was not queued |
| `session_write` | A background write to the session, by an extension or the Agent, failed while an earlier failure was still waiting to be thrown by `agent.flush()` or the next prompt. The first failure is thrown there; the others are reported here |
| `abort` | A listener on the cancel signal threw, or the signal the host passed in threw while the listener was being removed. Neither the cancellation nor how the run ends is affected |
| `agent_settled` | Besides handlers throwing: the reply a handler asked for did not start, because the host's `submitPrompt` or `resumeTurn` threw |
| `turn_end`, `agent_before_settle` | The run completes as usual. The throwing handler counts as returning no result; the results of the other handlers still apply | Reported |
| `tool_execution_start`, `tool_execution_update`, `tool_execution_end` | The tool runs as usual, and its result is unchanged | Reported |
| `session_start`, `session_shutdown`, `session_info_changed` | The call that sent the notification returns normally, and later handlers run as usual | Reported |
| `model_select` (after the switch) | The model has already switched, and `setModel()` returns normally | Reported |
| `tool_call`, `before_tool_execution` | The run continues. This tool call does not run, and later handlers do not run | Reported. The model gets the error result `Tool call blocked: a <event name> handler failed (<exception message>)` |
| `tool_result` | The tool has already run once and does not run again. The run continues, and later handlers do not run | Reported. The model gets an error result saying the tool ran and its output was withheld because processing failed, without the original output or the exception message |
| `input` (input from `agent.prompt()`), `before_agent_start` | `prompt()` throws the exception. Nothing from this prompt is written to the session, and the Agent is idle again | Thrown from `prompt()`, not reported |
| `input` (input queued during a run) | The run goes on as usual, and only this input is not queued. The Promise returned by the host's `agent.steer()` or `agent.followUp()` rejects; input an extension sends with `sendUserMessage()` has no return value, so there is only the report | Reported. For input the host sent, also thrown from the corresponding call |
| `context`, `context_with_system`, `prepare_request` | `prompt()` throws the exception. The user message is already in the session, with no reply. The Agent is idle again | Thrown from `prompt()`, not reported |
| `message_end` | `prompt()` throws the exception. The message being written does not enter the session. A message an extension sends while the Agent is idle does not enter it either, and is treated like a failed write | Thrown from `prompt()`, not reported. While idle: for `sendMessage()`, thrown at the host's next `prompt()` or `flush()`; for `trySendMessage()`, `recorded` rejects and the error is reported under the event name `trySendMessage` |
| `model_select` (before the switch) | `setModel()` throws the exception, and the model does not change | Thrown from `setModel()`, not reported |

"`prompt()` throws" in the table does not mean at the moment you call `prompt()`. `prompt()` returns an async iterator, and the exception is thrown while the host reads events with `for await`, so put the whole `for await` loop inside the `try`. When the run has already started (`agent_start` has fired), extensions still get `agent_end` and `agent_settled` before the exception is thrown, and `error` on both events is that exception, so cleanup handlers run all the same.

For custom events ([`api.defineEvent`](events.md#custom-events)), the channel methods `notify` and `guarded` behave like the first row: a throwing handler is reported, and `guarded` counts it as returning no result. When the event's owner calls the handlers from `handlers()` itself, the exception propagates straight to the owner.

Why it is split this way:

- Handlers of notification events only observe. Their failure should not change where the run goes.
- `tool_call` and `before_tool_execution` are gatekeepers. When the gatekeeping code breaks, the kernel treats it as "do not allow", not as "no opinion".
- A `tool_result` handler may be the very thing that hides sensitive content. When it fails, the kernel would rather not show the output to the model than let unprocessed output through.
- The return values of the remaining events decide what is sent or written next. Without that answer the run cannot go on, so the exception propagates unchanged to the host that called `prompt()`.

When a `tool_call` or `before_tool_execution` handler returns a value that fails the check, it counts as throwing: the call is blocked, and the reported message is `A <event name> handler returned an invalid result`. The check is: the return value must be `undefined`, `null`, or an object; in the object, `block` and `terminate` must be booleans and `reason` must be a string when present. Leaving fields out is not an error; for example, `{}` is the same as returning nothing.

## When an event that needs a return value throws

<!-- snippet: examples/extension/errors-sink.ts#thrown -->
```ts
const strictContext = await ExtensionRegistry.load([
	(api) => {
		api.on("context", () => {
			throw new Error("context builder failed");
		});
	},
]);
strictContext.setErrorSink(() => console.log("never called for this event"));
const stopped = newAgent(strictContext);
try {
	for await (const _event of stopped.prompt("Go.")) {
		// Not reached: the first request is never sent.
	}
} catch (error) {
	console.log(`prompt() rejected: ${(error as Error).message}`);
}
console.log(`idle: ${stopped.isIdle}, conversation: ${stopped.messages.map((message) => message.role).join(", ")}`);
```

Output:

```text
prompt() rejected: context builder failed
idle: true, conversation: system, user
```

These errors do not go through the error sink; the host has to catch them around `prompt()` itself. After the throw, the Agent is idle and you can prompt again. The session already has this prompt's user message, with no reply.

## How the host gets isolated errors

```ts
type ExtensionErrorSink = (failure: { event: string; error: Error }) => void;

registry.setErrorSink(sink);            // install; pass undefined to remove
registry.unhandledErrors;               // { event: string; error: Error }[]
```

- A registry has one sink. Calling `setErrorSink` again replaces the previous one.
- Without a sink, errors stay in `registry.unhandledErrors` in order, up to the 100 most recent.
- When the sink itself throws or its returned Promise rejects, the handler error it failed to take goes into `unhandledErrors`, so it is not lost. The sink's own exception is not kept.
- The kernel only hands errors over; it does not print them. If the host neither reads `unhandledErrors` nor installs a sink, nobody sees these errors.

<!-- snippet: examples/extension/errors-sink.ts#unhandled -->
```ts
const quiet = await ExtensionRegistry.load([{ name: "faulty", factory: faulty }]);
for await (const _event of newAgent(quiet).prompt("Go.")) {
	// Nothing to do: the run completes as before.
}
// Without a sink the last 100 failures are kept here, oldest first.
for (const failure of quiet.unhandledErrors) console.log(`unhandled: ${failure.event}: ${failure.error.message}`);
```

The `event` field is usually the name of the event the throwing handler subscribed to. The kernel also uses the following names to report problems that do not belong to an event handler:

| `event` | Meaning |
| --- | --- |
| `events:<channel>` | A subscriber on the `api.events` message bus threw |
| `extension_dispose` | A cleanup function an extension registered with `api.onDispose` threw; its resource was not released |
| `extension_unload` | While an extension was being unloaded, the cancel callback of one of its background tasks failed, or some tasks had not finished at the deadline |
| `extension_rollback` | When an extension fails to load or is unloaded, the kernel withdraws the tools, handlers, and so on it registered, one by one; withdrawing one of them failed |
| `tool_preflight` | An exception that nothing handled separately came up in the steps before a tool runs (`tool_call` handlers, argument validation, `before_tool_execution` handlers). The call does not run, and the model gets `Tool call failed before it ran: <exception message>` |
| `prepare_loadout` | A tool's `prepareLoadout` function (which the tool uses to adjust the tool declarations in a request) threw. The function is skipped, and the request is sent as usual |
| `tool_execution_update` | The callback that receives tool progress threw. The tool result is not affected |
| `setSessionName` | Writing the session name failed when an extension called `api.setSessionName()`. The Promise it returned also rejects. When called through `ctx.writer.setSessionName()`, only the Promise rejects, and nothing is reported |
| `sendMessage` | An extension sent a message that asks for a reply during session tree navigation, and by the time navigation finished, the Agent had been replaced, so the reply did not start |
| `turn_end`, `agent_before_settle` | Besides handlers throwing, this covers several cases: a handler asked to continue but the model has nothing new to respond to; a `turn_end` handler asked to run a failed turn again but the request would be exactly the one that failed; a `turn_end` handler asked to continue but the host's `finishTurn` ended the run, or three replies in a row were cut off by the output limit inside a tool call; the `entries` a handler returned contain an item of an unknown type |
| `context_with_system` | What a handler returned removed the leading system message. The request is still sent as returned. A handler of this event throwing is not in this category; that makes `prompt()` throw |

## Detecting extension load failures

When an extension's setup function throws, the default is **not to throw**: none of the tools, handlers, or events this extension registered take effect, the other extensions load as usual, and `ExtensionRegistry.load()` returns normally. The failure is recorded in `registry.loadErrors`. If you do not check it, you get an Agent that is missing an extension, with no sign of it.

<!-- snippet: examples/extension/errors-sink.ts#load-errors -->
```ts
const broken: Extension = () => {
	throw new Error("missing API token");
};
const entries = [
	{ name: "faulty", factory: faulty },
	{ name: "broken", factory: broken },
];

// Default: the others load, load() resolves, and the failure waits in loadErrors.
const lenient = await ExtensionRegistry.load(entries);
for (const failure of lenient.loadErrors) console.log(`loadErrors: ${failure.extension}: ${failure.error.message}`);
await lenient.close();

// strict: what did load is released and load() rejects.
try {
	await ExtensionRegistry.load(entries, { strict: true });
} catch (error) {
	console.log(`strict load rejected: ${describe(error)}`);
}
```

Output:

```text
loadErrors: broken: missing API token
strict load rejected: invalid_extension: 1 extension failed to load: broken: missing API token
```

| Call | Behavior |
| --- | --- |
| `ExtensionRegistry.load(exts)` | Failed extensions go into `registry.loadErrors` (each item is `{ extension, error }`); the others load as usual |
| `ExtensionRegistry.load(exts, { strict: true })` | After every extension has been tried, if any one failed, the extensions that did load are released and it throws `TauError("invalid_extension")`. The message lists each failed extension and its reason; `cause` is the first error |
| `registry.add(exts)` | Adds extensions to an existing registry. Does not throw; returns `{ errors, warnings }` and also adds them to `registry.loadErrors` and `registry.warnings`. Called while another `add()` or `unload()` has not finished, it immediately returns a `busy` error for each extension; these errors do not go into `loadErrors` |
| `assembly.load(exts, { strict: true })` | The option of the same name on [the standard assembly](built-in.md#yophontau-assembly); throws at the first failure, with the same error code. The message names that one extension, and `cause` is its error |

When you embed tau yourself and the extensions are part of your program, use `strict: true`. When you need to tolerate errors in extensions that users install themselves (as the CLI does), use the default and show `loadErrors` to the user.

Besides the setup function throwing, these also count as load failures:

- Calling `api.provide` for a [service](services.md) that someone already provides. The extension fails to load even if its setup function catches this exception.
- A child extension installed with `api.plugin` fails and is not marked `optional: true`.
- `requires` in `{ name, factory, requires }` points to an extension that has not been loaded yet.
- The name is the same as that of an extension already loaded. The one loaded first is not affected.
- What was passed is not an extension, for example because `.extension` was left off the return value of `createRetry()`. The error asks whether you meant to pass `.extension`.

Another common setup error is calling an action that writes to the session (`api.sendMessage` and so on) in the setup function. These actions are only available after the extension has loaded; calling one throws `api.sendMessage() is not available while "<extension name>" is being set up; call it from a handler`. If the setup function does not catch it, the extension fails to load.

`registry.warnings` records conflicts that do not count as failures: two extensions registering tools with the same name (the first one registered is kept), defining events with the same name, or registering [commands with the same name](tools-and-commands.md#commands) (the later one gets a numbered name).

## The cases of stale_extension

`api` and `ctx` both have a lifetime. After it ends, calling their methods that write to the session, register something, or change the run throws a `TauError` whose `code` is `"stale_extension"`. The message starts with `This extension api/ctx is stale:`, and the rest of it says which case applies:

| Case | Explanation in the message | What stops working | How to fix it |
| --- | --- | --- | --- |
| The registry switched Agents | `it is bound to an agent that is no longer the registry's current one (registry.handover: …)` | The Agent actions on the `api` kept from setup (`sendMessage`, `appendEntry`, `setModel`, and so on); on the previous Agent's `ctx`: `ctx.writer`, `ctx.tasks.register`, `ctx.abort`, `ctx.shutdown`, `ctx.nextRequest`, and several `append…` methods. The extension itself is still loaded, and `api.on` and `api.registerTool` work as usual | In handlers and tools, use the `ctx` that this call received (`ctx.writer` acts on the current Agent). Do not store `api` or `ctx` for later use |
| The registry is switching Agents | `its registry is being handed over to another agent (registry.handover)` | Same as the row above | It works again if the switch fails; if it succeeds, the row above applies |
| Switching Agents failed | `it is bound to an agent built during a handover that failed (registry.handover)` | The same set of methods on the `ctx` of the Agent that was not taken | The registry still belongs to the previous Agent; drop the one that was not taken |
| The extension was unloaded | `the extension was unloaded (registry.unload); what it registered is gone` | This extension's whole `api` | Stop background work that still holds this `api`. Register cleanup with `api.onDispose`; it is called on unload |
| The registry was closed or replaced | `its registry was disposed (the host loaded a replacement, e.g. on reload, or shut down)` | Every `api` this registry handed out, and the same set of methods on every `ctx` | After a reload, the extension's setup function receives a new `api`; do not keep using the old one. Register background work as a [background task](background-tasks.md) so that it is cancelled and awaited on close |
| The extension's setup failed | `the extension's setup failed, so it was never loaded (registry.loadErrors has the reason)` | This extension's whole `api`. Nothing it registered ever took effect | First fix the setup, using the reason in `registry.loadErrors` |

The first case is the most common: when the host starts a new session or resumes or forks one, it switches to another Agent on the same registry (`registry.handover`), and extensions are not set up again. The last part of the example script triggers four of these cases, all but the two about a switch that is under way or failed:

<!-- snippet: examples/extension/errors-sink.ts#stale -->
```ts
let captured!: ExtensionAPI;
const keeper: Extension = (api) => {
	captured = api;
};
const attempt = (label: string, use: () => unknown) => {
	try {
		use();
		console.log(`${label}: ok`);
	} catch (error) {
		console.log(`${label}: ${describe(error)}`);
	}
};
const note = { customType: "note", content: "hello" };

// (a) Another agent took over the registry (a new, resumed or forked session).
const shared = await ExtensionRegistry.load([{ name: "keeper", factory: keeper }]);
const first = newAgent(shared);
attempt("before handover", () => captured.sendMessage(note));
await shared.handover(() => newAgent(shared));
attempt("(a) after handover", () => captured.sendMessage(note));
attempt("(a) the first agent's ctx", () => first.extensionContext().writer?.sendMessage(note));

// (b) The extension was unloaded.
await shared.unload("keeper");
attempt("(b) after unload", () => captured.registerTool(tool("late")));

// (c) The registry was closed (or replaced on reload).
await shared.close();
attempt("(c) after close", () => captured.registerTool(tool("late")));

// (d) The extension's setup failed, so it was never loaded.
const failed = await ExtensionRegistry.load([
	{
		name: "half",
		factory: (api) => {
			captured = api;
			throw new Error("setup failed");
		},
	},
]);
attempt("(d) after a failed setup", () => captured.registerTool(tool("late")));
await failed.close();
```

Output (each message is shortened here; run the script for the full text):

```text
before handover: ok
(a) after handover: stale_extension: This extension api/ctx is stale: it is bound to an agent that is no longer the registry's current one …
(a) the first agent's ctx: stale_extension: This extension api/ctx is stale: it is bound to an agent that is no longer the registry's current one …
(b) after unload: stale_extension: This extension api/ctx is stale: the extension was unloaded (registry.unload); what it registered is gone. …
(c) after close: stale_extension: This extension api/ctx is stale: its registry was disposed …
(d) after a failed setup: stale_extension: This extension api/ctx is stale: the extension's setup failed, so it was never loaded …
```

The read-only members of `ctx` are not checked for staleness: `ctx.messages`, `ctx.model`, `ctx.isIdle()`, `ctx.sessionManager`, and `ctx.getSystemPrompt()` can still be read after expiry, and they return the state of the original Agent. So the absence of an error does not mean the `ctx` still points to the current session.

`ctx.tasks.register()` is also checked: calling it after the registry is closed gives the error of the third case in the table above. When you get `stale_extension`, do not start that background work.

When `stale_extension` happens in a handler, the behavior table above applies: in a notification handler it is isolated and reported, and in a `context` handler it makes `prompt()` throw. When it happens in background code (timers, Promises nobody awaits), the kernel cannot reach it and you have to catch it yourself; see [Background tasks](background-tasks.md).

## Advice for writing handlers

- **Notification handlers need no safety net of their own.** Their errors do not affect the run. But the errors are visible only when the host reads `unhandledErrors` or installs a sink, so during development make sure one of them is in place.
- **Handlers for `input`, `before_agent_start`, `context`, `context_with_system`, `prepare_request`, and `message_end` should catch foreseeable failures themselves.** Put operations that can fail, such as reading files or making network requests, inside a `try` and return `undefined` (no change) on failure; otherwise the user's prompt fails outright.
- **A failing gatekeeper handler means a denial.** Throwing in `tool_call` or `before_tool_execution` blocks the call. If your decision depends on an external resource, decide whether to deny or allow when that resource is unavailable. To allow, catch the error yourself and return `undefined`.
- **When a `tool_result` handler fails, the model cannot see the output.** Code that rewrites tool results must handle output shapes it has not seen before (non-text content, empty content).
- **Do not hold on to `api` and `ctx`.** Handlers and tools receive a currently valid `ctx` on every call.
- **Assert in tests that no errors were isolated.** Checking that `registry.unhandledErrors` is empty at the end of each test catches handlers that keep throwing while the run looks fine; see [Testing extensions](testing.md).

## Related

- [Events](events.md)
- [Testing extensions](testing.md)
- [Lifecycle](lifecycle.md)
- [Writing to the session: `ctx.writer`](session-writes.md)
- [Error codes](../reference/errors.md)
