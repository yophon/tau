# Lifecycle

From loading to release, an extension goes through setup, session start, the host switching sessions, session end, and close. This page covers what an extension can do at each stage, what it receives, and what it is responsible for, and why variables in the setup function outlive a session. When you wonder "where should this code go" or "when does this variable get cleared" while writing an extension, read this page.

The example includes an extension that only prints. It prints one line at each stage:

<!-- snippet: examples/extension/main.ts#lifecycle-probe -->
```ts
/** Prints when each stage of an extension's life happens. */
const lifecycleProbe: Extension = (api) => {
	print("  [probe] setup runs: once per registry, before any agent exists");
	api.on("session_start", (event, ctx) => {
		print(`  [probe] session_start (${event.reason}) in ${ctx.sessionManager?.getSessionId()}`);
	});
	api.on("session_shutdown", (event, ctx) => {
		print(`  [probe] session_shutdown (${event.reason}) in ${ctx.sessionManager?.getSessionId()}`);
	});
	api.onDispose(() => print("  [probe] onDispose cleanup runs"), "probe");
};
```

Run `node examples/extension/main.ts` and pick out the lines it prints (other output in between is left out):

```text
  [probe] setup runs: once per registry, before any agent exists
  [probe] session_start (startup) in session-a
  [probe] session_start (startup) in session-b
  [probe] session_start (resume) in session-a
  [probe] session_shutdown (quit) in session-a
  [probe] onDispose cleanup runs
```

Setup ran only once. After that the host switched sessions twice and finally closed.

## The stages at a glance

| Stage | Triggered by | What the extension sees |
| --- | --- | --- |
| Setup | The host calls `ExtensionRegistry.load`, or later adds extensions with `registry.add` | The setup function is called once and receives `api` |
| Agent creation | The host runs `new Agent({ extensions: registry })` | No event |
| Session start | The host calls `registry.notifySessionStart` | The `session_start` event |
| Run | The host calls `agent.prompt()` | The run events; see [Events](events.md) |
| Session switch | The host calls `registry.handover` | The kernel fires no event; the host usually sends `session_start` again afterwards |
| Session end | The host calls `registry.notifySessionShutdown` | The `session_shutdown` event |
| Close | The host calls `registry.close()` | Background tasks are asked to cancel, then cleanup functions run |
| Unloading one extension | The host calls `registry.unload(name)` | The background tasks this extension registered are asked to cancel, then its cleanup functions run |

## What the setup function can and cannot do

The setup function's job is to register things. While it runs, the extension is not in effect yet: what it registers is published all together after it returns, and until then the extension cannot do anything to the Agent. Usually the Agent has not even been created at this point. When the host uses `registry.add` to add an extension to a registry that already has an Agent, the Agent exists, but the same restrictions apply.

What it can do:

| Call | Notes |
| --- | --- |
| `api.on`, `api.registerTool`, `api.replaceTools` | Register handlers and tools. Also callable after setup |
| `api.provide`, `api.defineEvent`, `api.plugin` | Provide a [service](services.md), define a [custom event](events.md#custom-events), install a child extension. Callable **only** during setup |
| `api.onDispose` | Registers a cleanup function. Also callable after setup |
| `api.service`, `api.events` | Get another extension's service, use the message bus. Getting a service during setup may return `undefined`; see [services](services.md#consuming) |
| `await` async work | The setup function can be async, and the registry waits for it. Extensions are set up one at a time, so a slow setup delays every extension after it |

What it cannot do:

- **Call methods that act on the Agent.** `api.sendMessage`, `api.sendUserMessage`, `api.appendEntry`, `api.setSessionName`, `api.setLabel`, `api.setModel`, `api.setThinkingLevel`, `api.setActiveTools`, and the readers `api.getSessionName`, `api.getThinkingLevel`, `api.getActiveTools`, `api.getAllTools`. Calling them during setup throws `TauError("invalid_extension")`: `api.sendMessage() is not available while "<extension name>" is being set up; call it from a handler`. Put work that should happen when a session starts in `session_start` or another handler.
- **Rely on another extension having loaded.** Unless the load entry declares `requires`.

What is registered during setup is held back and takes effect all together after the setup function returns. When the setup function throws, nothing it registered takes effect, the cleanup functions it already registered run, and the error is recorded in `registry.loadErrors` (or thrown, with a `strict` load); see [Detecting extension load failures](handler-errors.md#detecting-extension-load-failures).

`api.plugin(child, { optional? })` installs a child extension inside an extension. The child has its own setup function; what it registers takes effect and is unloaded together with the parent, and its cleanup runs before the parent's. It returns a Promise that resolves once the child is installed.

- Without options, when the child fails, the Promise rejects and the parent fails to load too, even if the parent catches the rejection.
- With `optional: true`, a failed child is only recorded (in `registry.loadErrors`, under the name `parent/child`), the Promise resolves to `undefined`, and the parent's setup goes on.

## Session start and end

**The kernel does not fire** `session_start` and `session_shutdown` itself. The kernel does not know when the host considers a session "started", so the host fires them by calling two registry methods:

| Event | Host call | `event.reason` |
| --- | --- | --- |
| `session_start` | `registry.notifySessionStart(reason, agent.extensionContext())` | `"startup"` (a new session), `"resume"` (resuming an existing session), `"reload"` (extensions were reloaded) |
| `session_shutdown` | `registry.notifySessionShutdown("quit", agent.extensionContext())` | `"quit"` |

The CLI fires them at these moments:

| Moment | What the CLI fires |
| --- | --- |
| Startup | `session_start`: `"startup"` for a new session, `"resume"` when continuing an existing one |
| The user starts a new session, or resumes or forks one | `session_start` after the switch, `"startup"` or `"resume"`. **The old session does not get `session_shutdown`** |
| Reloading extensions | The CLI first loads the extensions again as a new batch (the new setup functions run at this point, while the old batch is still working). Once that succeeds, the old batch gets `session_shutdown`, then the new batch gets `session_start` with the reason `"reload"`. When loading the new batch fails, the old batch keeps working and does not get `session_shutdown` |
| Exit | `session_shutdown`, then the registry is closed |

When you embed the kernel directly and the host does not call these two methods, extensions never receive these two events. [The standard assembly](../embed/standard-assembly.md) (`@yophon/tau-assembly`) does not fire them for the host either. When you write your own host and load extensions that depend on these events, fire them like this:

<!-- snippet: examples/extension/main.ts#session-start -->
```ts
// The kernel does not fire session_start: the host does, once the agent of a session exists.
// flush() first, so that the session's id is loaded when the handlers read it.
await agent.flush();
await registry.notifySessionStart("startup", agent.extensionContext());
```

So **an extension cannot assume it will receive `session_start`**. Do required preparation in the setup function, or on first use. `session_start` suits things to do "while the session is available anyway", such as reading back state saved last time from the session log.

Both events are notifications: a handler that throws is only reported and does not affect the host.

## Cleanup: `api.onDispose`

When an extension holds things that need releasing (connections, child processes, timers, file handles), register a cleanup function with `api.onDispose(cleanup, label?)`.

| Aspect | Details |
| --- | --- |
| When it runs | When the extension is unloaded, when the registry closes, or when this extension's setup fails |
| Order | Within one extension, the last registered runs first; a child extension's run before its parent's; extensions loaded later run before those loaded earlier. Each cleanup function runs at most once |
| Can be async | When it returns a Promise, the registry waits for it before running the next |
| `label` | Appears in the report when cleanup fails, to say which resource it was |
| Cleanup function throws | Reported (event name `extension_dispose`), not retried; the other cleanup functions run as usual. The close report's `dispose` becomes `"failed"` |
| Return value | A function that cancels this registration (for when the resource was already released early) |
| Registering after setup | Allowed, for example when a connection is made later |
| Registering after the extension was unloaded | The cleanup function runs at once, and the call throws `TauError("stale_extension")` |

In the example, the cleanup function of `build-watch` clears the build records. It does not cancel builds that are still running: when the extension is unloaded or the registry closes, the kernel first asks them to stop and waits for them, and only then runs the cleanup function:

<!-- snippet: examples/extension/build-watch.ts#state -->
```ts
// This function runs once per registry, so its variables outlive any one session: the host may
// hand the registry on to another session (registry.handover). Whatever belongs to a session
// is therefore stored with that session's id.
const builds = new Map<number, Build>();
let lastId = 0;

const running = (sessionId?: string): number =>
	[...builds.values()].filter(
		(build) => build.result === undefined && (sessionId === undefined || build.sessionId === sessionId),
	).length;

// Runs when this extension is unloaded or its registry closes. Either one first asks the builds that
// still run to cancel (the tasks registered through ctx.tasks) and waits until they stopped.
api.onDispose(() => builds.clear(), "builds");
```

## Closing the registry

When the host finishes, it calls `registry.close()`. The Agent itself has no close method; what you close is the registry. The example does it like this:

<!-- snippet: examples/extension/main.ts#close -->
```ts
// Tell the extensions the session ends, then close the registry: every registered task is asked
// to cancel, close() waits until each one called finish(), then the onDispose cleanups run.
await registry.notifySessionShutdown("quit", agent.extensionContext());
const report = await registry.close();
print(`close() returned: state=${report.state} drain=${report.drain} dispose=${report.dispose}`);
print(`  still pending: ${report.pending.length}, errors: ${report.errors.length}`);
```

What `close()` does:

1. The registry becomes unusable at once: it accepts no new background tasks, and every `api` handed out earlier, along with the state-changing members of `ctx` (`ctx.writer`, `ctx.tasks`, `ctx.abort`, and so on), throws `stale_extension` when called. The read-only members of `ctx` (`ctx.messages`, `ctx.sessionManager`, `ctx.isIdle()`, and so on) can still be read.
2. Every [background task](background-tasks.md) that has not finished is asked to cancel, the most recently registered first.
3. It waits until all these tasks end. If the host gave a `drainDeadline`, it waits at most until that resolves.
4. Once all tasks have ended, the cleanup functions run. If the host gave a `disposeDeadline`, it waits at most until that resolves.
5. It returns the report. Failed task cancellation, wait timeouts, and failed cleanup never make `close()` throw; these problems are all in the report. The only case that throws is a wrong argument: when a deadline is not a Promise, `close()` throws `TauError("invalid_options")`, nothing has been closed, and the registry can still be used.

The options of `registry.close(options?)` are two deadlines, both Promises that the host resolves when time is up (the kernel has no timers of its own): `drainDeadline` limits the wait for tasks, and `disposeDeadline` limits the time for cleanup. Without them, it waits indefinitely.

The report's fields:

| Field | Values | Meaning |
| --- | --- | --- |
| `state` | `"closed"`, `"degraded"` | `"closed"` means there were no problems at all: every task ended and cleanup completed. Whenever `errors` is not empty, it is `"degraded"` |
| `drain` | `"completed"`, `"timeout"` | Whether all tasks ended before the deadline |
| `pending` | array of strings | Labels of tasks that had not ended when the deadline passed, in registration order |
| `dispose` | `"completed"`, `"failed"`, `"timeout"`, `"skipped"` | The result of cleanup. `"skipped"` means waiting for tasks timed out, so the cleanup functions did not run (those tasks may still be using the resources). `"timeout"` means cleanup had not finished by the deadline; it keeps running |
| `errors` | array of `Error` | Errors thrown by cancel callbacks, both kinds of timeout (`TauError("timeout")`), failed cleanup |

Calling `close()` again returns the first report. `registry.dispose()` does the same thing but returns no report.

In the example, a build is running at close time. The order is: `session_shutdown`, the task is asked to cancel, the task stops, the cleanup function runs, `close()` returns:

```text
  [probe] session_shutdown (quit) in session-a
  the build of installer was asked to cancel
  the build of installer has stopped
  [probe] onDispose cleanup runs
close() returned: state=closed drain=completed dispose=completed
  still pending: 0, errors: 0
```

## Unloading one extension

<!-- snippet: examples/extension/main.ts#unload -->
```ts
// Unload one extension: its tools, handlers and services leave at once, the tasks it registered
// are asked to cancel and awaited, then its onDispose cleanups run. The others stay loaded.
await registry.unload("build-watch");
print(`tools after the unload: ${[...registry.tools.keys()].join(", ")}`);
```

`registry.unload(name)` unloads the extension named `name`. Names are unique within a registry: an extension with the same name as a loaded one fails to load, and the name is free again after an unload. On unload:

- Its tools, handlers, services, and custom events disappear at once; from the next model request on, the model no longer sees its tools. An event being dispatched skips its handlers.
- The [background tasks](background-tasks.md#when-an-extension-is-unloaded) its handlers and tools registered are asked to cancel, and the kernel waits until they have all finished. You can give a deadline: `registry.unload(name, { drainDeadline })`, written as for `close()`; if some are still running at the deadline, the cleanup functions wait until the registry closes and a `TauError("timeout")` goes to the error sink. A cancel callback that throws, or returns a Promise that rejects, is reported there too.
- Its cleanup functions run, a child extension's first.
- Its `api` stops working, and calls throw `stale_extension`. So does `ctx.tasks.register` in its tools and handlers that have not finished.
- The other extensions and their tasks are not affected.

`unload` throws in these cases: there is no extension with that name (`TauError("invalid_options")`); another extension declared a dependency on it with `requires`; the registry is loading or unloading another extension (`TauError("busy")`); the registry is already closed.

## The host switching sessions

A registry serves one Agent at a time. When the user starts a new session, or resumes or forks an old one, the host switches to another Agent on the same registry with `registry.handover`:

<!-- snippet: examples/extension/main.ts#handover -->
```ts
// One registry serves one agent at a time. handover() waits for the old agent's pending writes,
// then calls the function, which must build the new agent on the same registry without awaiting.
const optionsB = await agentOn(sessionB, ["Hello. Nothing is building in this session."]);
agent = await registry.handover(() => new Agent(optionsB));
await agent.flush();
await registry.notifySessionStart("startup", agent.extensionContext());
```

The argument of `handover` must be a synchronous function that calls `new Agent(...)` and returns the result. The registry accepts the new Agent only while it calls this function, so finish any work you need to `await` (opening a recorder, reading the existing messages) before you call `handover`, as the snippet does with `optionsB`. If you pass an `async` function, it returns a Promise instead of an Agent, and `handover` throws `TauError("invalid_options")`: `The handover callback must build the agent synchronously: …`. The registry then still belongs to the old Agent.

**After the switch, `await agent.flush()` before you read the session id.** The new Agent loads the session store's content in the background and has not finished when `handover` returns. Until then, the host's `agent.sessionManager().getSessionId()` and an extension's `ctx.sessionManager.getSessionId()` both return an empty string. That is why the snippet calls `flush()`, and why it comes before `notifySessionStart`. An extension does not have to rely on the host doing this: `await ctx.sessionManager.ready()` resolves to `{ id }` once the session is loaded, and that `id` is never an empty string.

`agentOn` in the snippet is a helper in the example that prepares the Agent options for a session. A new session and a return to an old one use the same code:

<!-- snippet: examples/extension/main.ts#agent-on -->
```ts
/**
 * Options of an agent on `session`, a new one or one the host returns to, over this registry.
 * Resuming is the same three steps as starting: open a recorder on the session's store, read the
 * messages it holds, and give both to the agent. The session keeps its id.
 */
const agentOn = async (session: InMemorySessionStore, script: readonly ScriptedReply[]): Promise<AgentOptions> => {
	const { transport, model } = modelChannel(script);
	return {
		platform,
		model: { id: model },
		transport,
		extensions: registry,
		session: await SessionRecorder.open(session),
		initialMessages: (await restoreSession(session)).messages,
	};
};
```

`session` is a recorder on this session's store, and `initialMessages` are the messages already in the store. A new session's store is empty, so the two are a brand-new recorder and an empty array. A return to an old session passes the same store, so the session id stays the same and the earlier conversation is all there.

`InMemorySessionStore` is the kernel's in-memory session store. Import it from `@yophon/tau-kernel`. The example creates one like this:

<!-- snippet: examples/extension/main.ts#create-session -->
```ts
/** A session the host can come back to. The fixed id and timestamp keep the output the same on every run. */
const createSession = (id: string): InMemorySessionStore =>
	// Both arguments are required: the session's metadata, and the platform's random source for entry ids.
	new InMemorySessionStore({ id, cwd: "/", timestamp: "2026-01-01T00:00:00.000Z" }, platform.randomBytes);
```

The first argument needs all three fields, `id`, `cwd`, and `timestamp`; `id` is what `getSessionId()` returns later. The example uses fixed ids so that every run prints the same output; in practice you can generate one with the kernel's `uuidv7(platform.randomBytes)`. Without type checking, leaving the arguments out does not fail at construction. The error comes only when the Agent first loads the session (`agent.flush()` or the first `prompt()`): `TypeError: Cannot read properties of undefined (reading 'name')`. For session stores that save to disk, see [Saving, resuming, and branching sessions](../embed/sessions.md).

An Agent without a `session` option still has a session of its own: the kernel creates a private in-memory session for it, with a newly generated UUID as its id, different for every Agent. That session belongs to that Agent alone, and once the host switches away there is no way back to it. To be able to return to a session, the host holds the store, as above. For such an Agent, `getSessionId()` returns the id only after the first write to its session: before the first prompt writes the user message, it returns an empty string, and `await agent.flush()` does not change that. If you pass `initialMessages`, the id is readable once they are written (after `await agent.flush()`). `sessionManager.ready()` does not wait for a write: it resolves at once with this session's id, the same one `getSessionId()` reads later.

`handover` requires the old Agent to be idle; while it is running, it throws `TauError("busy")`.

What a session switch means for an extension:

| Aspect | What happens |
| --- | --- |
| Setup function | **Does not run again.** The extension is still the same instance |
| Variables in the closure | Kept as they are; see the next section |
| Registered tools, handlers, services | Kept as they are |
| Kernel events | No event fires. The host may send `session_start` afterwards (the CLI does) |
| The old Agent's `ctx` | State-changing members such as `ctx.writer`, `ctx.tasks.register`, and `ctx.abort` stop working, and calls throw `stale_extension`; `ctx.writer.trySendMessage` does not throw but returns `{ status: "stale" }` (`"switching"` while the handover is in progress). Read-only members (`ctx.messages`, `ctx.sessionManager`, `ctx.isIdle()`) still work and return the old Agent's state |
| Extension messages the old Agent has not written yet | Messages taken by `trySendMessage` that are still in the old Agent's queues are never written; their `recorded` rejects with `stale_extension` |
| Agent methods on the `api` kept from setup | Stop working, and calls throw `stale_extension`. `api.on`, `api.registerTool`, and `api.service` work as usual |
| Background tasks | Keep running. When one finishes, writing back to the old session with the old writer fails; see [Background tasks](background-tasks.md#when-the-result-cannot-be-delivered) |
| Later handler and tool calls | Receive the new Agent's `ctx` |

## Closure state across sessions

The setup function runs only once per registry, so the variables declared in it live as long as the registry: when the host switches sessions, the variables keep their values. A counter, a cache, or a list of "current tasks" that does not tell sessions apart carries the previous session's content into the next.

To keep state per session, store the session id together with the state. `ctx.sessionManager?.getSessionId()` gives the current session's id. In the example, every build record carries its `sessionId`, and counts filter by it. So after switching to `session-b`, the status line shows 0 even though 1 build is still running in the registry as a whole:

```text
user: Hello.
  request 1: 2 messages, the last is custom(build_watch_status): [build-watch] 0 builds running
  model: Hello. Nothing is building in this session.
builds running in the whole registry: 1
```

Three things to know when you use session ids:

- **`getSessionId()` returns an empty string before the session is loaded.** The Agent gets its id the first time it reads or writes the session log. In a tool's execute function, and in events during a run such as `context`, `turn_start`, and `turn_end`, the id is available. In `session_start`, and in `input` and `before_agent_start` for a brand-new Agent's first prompt, it may still be empty. For an id you can rely on, use `await ctx.sessionManager.ready()`: it resolves to `{ id }` once the session is loaded, and that `id` is never an empty string; it rejects when the session cannot be loaded (the store fails to read). `getSessionId()` suits synchronous reads during a run.
- **The id stays the same when a session is resumed.** When the user returns to an earlier session, the host creates a new Agent for it, and `getSessionId()` still returns the original id. So state stored by id matches up again when the session comes back.
- **When you only need to tell "this Agent" apart, you can use the `ctx.sessionManager` or `ctx.writer` object itself as the key.** The same Agent always gives the same object, so you can use it as a `WeakMap` key (a `WeakMap` is a table keyed by objects; when a key object is no longer used, its value is released automatically, with no cleanup on your part). Such state lives as long as the Agent: after a session is resumed there is a new Agent and a new object, and the state starts over. To keep using state after a session is resumed, store it by session id.

Do not keep state that must survive a process restart only in the closure. Write it to the session log with `ctx.writer.appendEntry`, and read it back from `ctx.sessionManager.getEntries()` on resume; see [Writing to the session](session-writes.md#storing-the-extensions-own-data).

Module-level variables have an even wider scope than closure variables: every registry in the process shares them, and they may survive an extension reload. Keep all extension state inside the setup function.

## Common pitfalls

- **Reading the session or sending messages in the setup function.** The extension is not in effect yet, so the call throws.
- **Doing required preparation only in `session_start`.** A host that embeds the kernel directly may never fire it.
- **Expecting `session_shutdown` on a session switch.** The CLI fires it only on exit and when reloading extensions.
- **Storing `ctx` or `ctx.writer` in the closure for long-term use.** It stops working after a session switch. Always use the `ctx` that this call received.
- **Not registering background work.** It is neither cancelled nor awaited on close or unload; see [Background tasks](background-tasks.md#what-happens-without-registering).
- **Doing slow work in cleanup functions.** The host may give a deadline on close, and going past it makes the report `"degraded"`.

## Related

- [Your first extension](first-extension.md)
- [Background tasks](background-tasks.md)
- [Writing to the session: `ctx.writer`](session-writes.md)
- [Services](services.md)
- [When a handler throws](handler-errors.md)
