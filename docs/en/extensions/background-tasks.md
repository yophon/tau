# Background tasks

Some work should not keep the model waiting: a build, a long download, a periodic check. A tool can return "started" right away, let the work continue in the background, and write the result to the session when it is done. Register such work as a background task with `ctx.tasks.register`; only then can the host cancel it and wait for it to stop when it shuts down or unloads the extension. This page covers the whole path from registering to finishing, how the result gets back to the session, how the extension learns that it could not, and how to send it again later.

The code on this page comes from the `build-watch` extension in the example. The kernel types and functions in the snippets are all imported from the package entry point of `@yophon/tau-kernel`. The example file starts with:

<!-- excerpt: examples/extension/build-watch.ts -->
```ts
import {
	type CustomMessage,
	type CustomMessageInput,
	type Extension,
	type ExtensionContext,
	type ExtensionTaskHandle,
	errorResult,
	requireString,
	type SessionWriter,
	textResult,
} from "@yophon/tau-kernel";
// Types only: this import adds the optional `risk` field to Tool. The approval step reads it.
import type {} from "@yophon/tau-permissions";
```

`build-watch` registers the tool `start_build`. It registers a task, starts the build and returns without waiting for the build to end:

<!-- snippet: examples/extension/build-watch.ts#tool -->
```ts
api.registerTool({
	name: "start_build",
	description: "Start a build in the background. Returns at once; the result arrives later as a message.",
	// A JSON Schema object. The model's arguments are checked against it before execute runs.
	parameters: {
		type: "object",
		properties: { target: { type: "string", description: 'What to build, for example "app"' } },
		required: ["target"],
	},
	// For the approval step, when the host installed one: a build runs commands, so it asks first.
	risk: "medium",
	// The second argument is the run's abort signal. A background build must outlive the run that
	// started it, so it is not used here; the build has its own AbortController below.
	async execute(args, _signal, _onUpdate, ctx) {
		// ctx is the fourth argument. writer and tasks are there when the tool runs in an agent
		// that has an extension registry; a caller that runs the tool on its own passes no ctx.
		const writer = ctx?.writer;
		const tasks = ctx?.tasks;
		if (!writer || !tasks) return errorResult("start_build needs an agent with an extension registry");

		const target = requireString(args, "target");
		const id = ++lastId;
		const abort = new AbortController();
		// Register before the work starts. registry.close() asks every registered task to cancel
		// and waits until each one called finish(). Once the registry is closing, register()
		// throws, the tool call fails, and the build never starts.
		const task = tasks.register(`build #${id} (${target})`, () => abort.abort());
		const build: Build = { id, target, sessionId: sessionOf(ctx), task };
		builds.set(id, build);
		// Not awaited: the tool returns now, the build goes on.
		void runInBackground(build, abort.signal, writer);
		return textResult(`Started build #${id} (${target}). Its result will arrive as a message.`);
	},
});
```

The build runs in this function, which calls `finish()` once at the end:

<!-- snippet: examples/extension/build-watch.ts#background -->
```ts
async function runInBackground(build: Build, signal: AbortSignal, writer: SessionWriter): Promise<void> {
	let outcome: BuildOutcome;
	try {
		outcome = await runBuild(build.target, signal);
	} catch (error) {
		// runBuild rejects when it was cancelled, and when the build could not run at all.
		outcome = { ok: false, summary: error instanceof Error ? error.message : String(error) };
	}
	// The work has stopped: say so, exactly once. true means it ended on its own. false means the
	// task had been asked to cancel (registry.close() or task.cancel()): drop the result.
	if (!build.task.finish()) {
		builds.delete(build.id);
		return;
	}
	// Keep the result first, where this extension can find it again, then send it.
	build.result = `Build #${build.id} (${build.target}) ${outcome.ok ? "succeeded" : "failed"}: ${outcome.summary}`;
	deliver([build], writer);
}
```

The types these two snippets use are defined by the extension itself:

<!-- snippet: examples/extension/build-watch.ts#records -->
```ts
export interface BuildOutcome {
	ok: boolean;
	/** One line for the model, for example "0 errors" or the first compiler error. */
	summary: string;
}

/** A build this extension knows about: running, or finished and its result not yet in its session's log. */
interface Build {
	readonly id: number;
	readonly target: string;
	/** The session that started it. One registry serves several sessions, one after another. */
	readonly sessionId: string;
	/** What ctx.tasks.register() returned for it. */
	readonly task: ExtensionTaskHandle;
	/** Set once the build ended on its own. The record stays until the result is in the log. */
	result?: string;
	/** True while a message with the result is on its way: taken by the agent, not yet in the log. */
	sending?: boolean;
}
```

`runBuild(target, signal)` is the function that does the actual work: it returns a Promise that resolves to a `BuildOutcome` when the build ends and rejects once `signal` fires. `builds` is the `Map<number, Build>` in which the extension keeps track of builds, and `lastId` is the counter used for numbering; both are defined in the snippet under [When an extension is unloaded](#when-an-extension-is-unloaded). `deliver` is in [How the result gets back to the session](#how-the-result-gets-back-to-the-session). The complete file is [`examples/extension/build-watch.ts`](../../../examples/extension/build-watch.ts); run `node examples/extension/main.ts` to see the whole process.

## The life of a task

1. **Register.** Call `ctx.tasks.register(label, cancel)` before starting the work. `label` is the task's name, used to point out which task has not stopped when closing times out. `cancel` is the "please stop" callback.
2. **Work.** Start the background work without `await`ing it, so the tool or handler returns first.
3. **Cancel (may happen).** When the host closes the registry, or unloads the extension that registered the task, the kernel calls the `cancel` callback of each task that has not finished, then waits. The task can also call `cancel()` on its handle. Cancelling is only a request: the task counts as running until it calls `finish()`.
4. **Finish.** Once the work has really stopped, call `finish()` exactly once, whether the work completed, failed or was cancelled. The return value tells you whether to deliver the result.

The handle that `register` returns:

<!-- excerpt: packages/kernel/src/extension-tasks.ts -->
```ts
export interface ExtensionTaskHandle {
	/**
	 * The task has ended; call it once the work really stopped (in a finally). True: it ended on its
	 * own and its result may be delivered. False: it was asked to cancel (by cancel() or by close())
	 * and its result must be dropped, or it had finished before.
	 */
	finish(): boolean;
	/**
	 * Ask the task to stop: runs the cancel callback given to register(), at most once, and rethrows
	 * what it throws. The task stays registered until finish(). No effect once it finished.
	 */
	cancel(): void;
}
```

### Registering

| Item | Description |
| --- | --- |
| `label` | A non-empty string; otherwise `TauError("invalid_extension")` is thrown |
| `cancel` | An optional function. It should issue the stop request synchronously (for example `abort.abort()`) and return, without waiting for the work to end. It is called at most once. When the registry closes, the kernel calls it: an error it throws goes into the close report's `errors`; a Promise it returns is not awaited, and its rejection appears in the report only if it happens before the report is produced. When the extension itself calls `cancel()` on the handle, an error the callback throws is thrown to the caller |
| The registry is closing or closed | `register` throws `TauError("stale_extension")`, whose message starts with `This extension api/ctx is stale: its registry was disposed`. Do not start the work then. In a tool, leave it uncaught; the tool call then ends with an error result. It also throws `stale_extension` once the extension has been unloaded |
| Where `ctx.tasks` comes from | It is on both a handler's `ctx` and a tool's `ctx`. As with `ctx.writer`, use the one this call received |

A task does not belong to a session: the host switching sessions does not cancel it. It belongs to the extension that registered it: tasks registered through the `ctx.tasks` that this extension's handlers or tools received are cancelled when the extension is unloaded; see [When an extension is unloaded](#when-an-extension-is-unloaded).

### The return value of `finish()`

| Return value | Meaning | What to do |
| --- | --- | --- |
| `true` | The task ended on its own | You may deliver the result |
| `false` | The task had been asked to cancel (the registry is closing, the extension is being unloaded, or someone called `cancel()` on the handle), or `finish()` had already been called | Drop the result and do not write to the session |

Put `finish()` where it runs whether the work succeeds or fails. The example first turns every way the build can end into an `outcome` with `try` and `catch`, then calls `finish()`. If you forget to call it, the task counts as running forever, and closing the registry waits for it indefinitely.

## How the result gets back to the session

Call `trySendMessage` on the `ctx.writer` that the call starting the task received. The example takes `ctx.writer` in the tool and passes it all the way to the function that delivers the result:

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

`trySendMessage(message, options?)` takes the same arguments as `sendMessage`, but it never throws `stale_extension`. It returns at once with what became of the message:

| `status` | Meaning |
| --- | --- |
| `"queued"` | The Agent took the message. The result also carries a Promise, `recorded`: it resolves once the message is in the session log, and rejects when it can no longer get there; see [When the result cannot be delivered](#when-the-result-cannot-be-delivered) |
| `"switching"` | The host is handing the registry over to another Agent (`registry.handover`); nothing was taken |
| `"stale"` | The Agent this writer belongs to is no longer the registry's current Agent (the handover finished, or the registry was closed); nothing was taken |

When `recorded` resolves, the message is in the session log, and `ctx.messages` and `ctx.sessionManager.getEntries()` already show it. Leaving it un-awaited does not cause an unhandled Promise rejection.

The model sees a message that was taken in later requests:

- The Agent is idle when the task ends: the message is written to the session at once, and the model sees it the next time the user sends a prompt. To have the model respond right away, pass `{ triggerTurn: true }`, which needs the host to provide the "continue running" action; when the host does not, the message is still written, and a `TauError("no_host")` goes to the host's error sink.
- The Agent is running when the task ends: the message is queued and written after the current turn, and the model replies once more.

For all the options, see [Writing to the session](session-writes.md#when-messages-enter-the-session).

In the example, the build ends while the Agent is idle, and its result then appears at the end of the session:

```text
== 5. The build ends while the agent is idle; its result enters the session ==
  the build of app ends: 0 errors
session-a now ends with: custom(build_result): Build #1 (app) succeeded: 0 errors
```

`ctx.writer` also has `sendMessage`. It throws `stale_extension` once the writer is no longer valid and returns nothing; when a write made while idle fails, the error reaches the host only at its next `agent.prompt()` or `agent.flush()`, and the extension never sees it. Use `trySendMessage` to deliver background results.

## When the result cannot be delivered

`finish()` returning `true` only means the task was not cancelled. It does not guarantee that the result reaches the session. When it does not, the extension finds out:

| Situation | What the extension sees |
| --- | --- |
| The session has been switched | While the task ran, the user started a new session or switched to another one, and the host replaced the Agent on the same registry. The task's `writer` belongs to the replaced Agent, and `trySendMessage` returns `{ status: "stale" }`; during the handover itself it returns `{ status: "switching" }` |
| The write fails | The storage fails (for example, the disk is full). `recorded` rejects with the error the storage threw, and the same error goes to the host's error sink (event name `trySendMessage`). The host's next `prompt()` or `flush()` is not affected |
| A queued message is never written | The message was sent during a run and is still in the queue. The host cleared the queue (`agent.clearQueue()`) and started the next prompt without writing it back to the session: `recorded` rejects with `TauError("cancelled")`. If the Agent is replaced by a handover while the message is still queued, `recorded` rejects with `stale_extension` |

The kernel does not forward the result anywhere else for you: it does not write it to the new session (that is a different conversation), and no Agent is running on the old session at the moment. What to do with the result is up to the extension. A safe approach has three steps:

1. **Store the result where you can find it again first.** The example keeps it in `builds`, together with the id of the session that started it.
2. **Send it with `trySendMessage` and act on the result.** Not `"queued"`: keep the record. `recorded` resolves: the result is in the session, delete the record. `recorded` rejects: keep the record. The example marks a record as `sending` while its message has been taken but is not written yet, so that a resend does not send the same result twice.
3. **Resend on `session_start`.** The host fires `session_start` when it starts or returns to a session; send that session's undelivered results again then:

<!-- snippet: examples/extension/build-watch.ts#redeliver -->
```ts
// session_start: the host started or resumed a session, and ctx is that session's. Results that
// could not be written to it before are sent now, so the model sees them in the next run.
api.on("session_start", async (_event, ctx) => {
	if (!ctx.writer || !ctx.sessionManager) return;
	// ready(): the session's id once it is loaded. getSessionId() may still be "" here.
	const { id } = await ctx.sessionManager.ready();
	const waiting = [...builds.values()].filter(
		(build) => build.result !== undefined && !build.sending && build.sessionId === id,
	);
	if (waiting.length > 0) deliver(waiting, ctx.writer);
});
```

`session_start` may fire before the session is loaded, when `getSessionId()` is still an empty string. `ctx.sessionManager.ready()` resolves to `{ id }` once the session is loaded, and that `id` is never empty, so the handler reads the session id from it; see [Lifecycle](lifecycle.md#closure-state-across-sessions).

Resending depends on two things: the host fires `session_start` when it returns to the original session, and that session's id has not changed. When the host resumes a session it creates a new Agent for it, but with the same session storage, so the session id stays the same. A host that embeds the kernel directly may not fire `session_start`; see [Lifecycle](lifecycle.md#session-start-and-end). In such a host, the resend waits until the host fires it.

Steps 6 and 7 of the example show the "session has been switched" case: the build starts in `session-a`, the host switches to `session-b`, and when the build ends `trySendMessage` returns `"stale"` and the result stays in the extension; the result does not appear in `session-b`; after the host returns to `session-a` and fires `session_start`, the result is written to the session, and the model sees it at the user's next prompt.

```text
builds running in the whole registry: 1
  the build of docs ends: 0 errors, 2 warnings
build results in session-b: 0

== 7. Back in the first session, the result that could not be written is handed over ==
  [probe] session_start (resume) in session-a
user: Anything new?
  request 1: 18 messages, the last is custom(build_watch_status): [build-watch] 0 builds running
  model: Yes: build #2 (docs) succeeded with 2 warnings.
what the model received in that request:
    custom(build_result): Build #2 (docs) succeeded: 0 errors, 2 warnings
    user: Anything new?
    custom(build_watch_status): [build-watch] 0 builds running
```

The result of a task that ends during a run waits in the queue. When the user interrupts the run, the CLI clears the queue: the interactive mode (REPL) drops the user's queued steering messages, and the resident server hands them back to the client for the input box. Both write the messages extensions sent into the session as they are, so the model sees them in the next run, and `recorded` resolves. For how to clear the queues in your own host, see [Run control](../embed/control.md#the-queues-after-cancelling).

A result held in the extension's closure is gone once the process exits. When a result must survive a restart, store it in your own persistent location (a file, a database); the resend logic stays the same.

## What happens without registering

If you start background work without calling `ctx.tasks.register`, you see no difference most of the time. The trouble comes at shutdown and unloading:

- `registry.close()` and `registry.unload()` do not know the work exists, so they neither ask it to stop nor wait for it. The close report says everything is fine while the work keeps running in the background.
- Cleanup functions (`api.onDispose`) may run while the work is still using resources.
- If the work ends after the registry has closed, its call to `writer.sendMessage` throws `stale_extension`. Uncaught, that is an unhandled Promise rejection, which by default makes Node.js exit with an error. With `trySendMessage` you get `{ status: "stale" }` instead.

Registering the task but ignoring the return value of `finish()` and writing after the shutdown anyway has the same effect: the writer is no longer valid.

## What happens when the host shuts down

When the host finishes, it calls `registry.close()`:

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

1. The registry stops accepting new tasks immediately. The `api`, `ctx.writer` and `ctx.tasks` handed out earlier all stop working, and calls throw `stale_extension` (`trySendMessage` returns `{ status: "stale" }`).
2. The `cancel` callback of each unfinished task is called, the most recently registered first.
3. It waits for every task to call `finish()`.
4. The extensions' cleanup functions (`api.onDispose`) run.
5. A report is returned.

In step 8 of the example, a build is running when the host closes. It receives the cancel request and actually stops a moment later; `close()` waits until it has stopped before running the cleanup functions and returning:

```text
  [probe] session_shutdown (quit) in session-a
  the build of installer was asked to cancel
  the build of installer has stopped
  [probe] onDispose cleanup runs
close() returned: state=closed drain=completed dispose=completed
  still pending: 0, errors: 0
messages written after the cancel: 0
```

By default `close()` waits until every task has finished. The host can give a deadline: `registry.close({ drainDeadline })`. The kernel has no timers of its own, so the deadline is not a number of milliseconds but a Promise that the host resolves when the time is up. For example, to wait at most 5 seconds:

```ts
const report = await registry.close({ drainDeadline: new Promise((resolve) => setTimeout(resolve, 5000)) });
```

If some tasks have not finished by the deadline, `close()` stops waiting and **does not run the cleanup functions** (those tasks may still be using the resources). The report's `state` is `"degraded"`, and `pending` lists the `label` of each unfinished task. When the CLI shuts down it gives tasks 5 seconds, and the cleanup functions must complete within 10 seconds of the start of the shutdown. For every field of the report, see [Lifecycle](lifecycle.md#closing-the-registry).

So the `cancel` callback must really make the work stop soon, and the work must call `finish()` once it has stopped. A task that ignores cancellation turns the host's shutdown into a timeout.

## When an extension is unloaded

The host can unload a single extension with `registry.unload(name)`. The kernel then asks the tasks this extension registered to stop, waits until each one called `finish()`, and only then runs its cleanup functions. So the cleanup function no longer needs to cancel tasks; the example's only clears its records:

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

"The tasks this extension registered" are those registered through the `ctx.tasks` that its handlers or tools received, its child extensions' included. A `ctx` the host gets itself with `agent.extensionContext()` (for example, the one the host passes to a slash command it runs) belongs to no extension; tasks registered through it are cancelled only when the registry closes.

The wait can have a deadline too: `registry.unload(name, { drainDeadline })`, written as for `close()`. If some tasks have not finished by the deadline, `unload` stops waiting, does not run this extension's cleanup functions, and hands a `TauError("timeout")` to the host's error sink (event name `extension_unload`), whose message lists the unfinished tasks. `unload` itself returns as usual.

## Common pitfalls

- **Controlling background work with the tool's `signal`.** The tool's second argument is the abort signal of the current run, and it means nothing once the run is over. Give the background work its own `AbortController`, triggered by the `cancel` callback.
- **Starting the work before registering.** After the registry closes, `register` throws, and by then the work has started with nobody looking after it. Register first, and start the work only once registering succeeded.
- **Deleting the record as soon as `trySendMessage` returns `"queued"`.** Taken is not written: the write may fail, a queued message may be dropped, the Agent may be replaced. Delete it once `recorded` resolves; see [When the result cannot be delivered](#when-the-result-cannot-be-delivered).
- **Delivering results with an `api.sendMessage` kept from setup.** After the host switches sessions it throws `stale_extension`; see [Writing to the session](session-writes.md#why-you-use-the-writer-from-this-call).
- **Looking up results with `getSessionId()` in `session_start`.** The session may not be loaded yet, so it reads an empty string. Use `await ctx.sessionManager.ready()`.
- **Waiting for the work to end inside the `cancel` callback.** A Promise the callback returns is not awaited. Only issue the stop request; `finish()` reports the end.

## Related

- [Writing to the session: `ctx.writer`](session-writes.md)
- [Lifecycle](lifecycle.md)
- [Registering tools and commands](tools-and-commands.md)
- [When a handler throws](handler-errors.md)
- [Testing extensions](testing.md)
