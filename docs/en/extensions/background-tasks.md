# Background tasks

Some work should not keep the model waiting: a build, a long download, a periodic check. A tool can return "started" right away, let the work continue in the background, and write the result to the session when it is done. Register such work as a background task with `ctx.tasks.register`; only then can the host cancel it and wait for it to stop when shutting down. This page covers the whole path from registering to finishing, how the result gets back to the session, and what to do when it cannot.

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
		const build: Build = { id, target, sessionId: sessionOf(ctx), task, receipt: crypto.randomUUID() };
		builds.set(id, build);
		// Not awaited: the tool returns now, the build goes on.
		void runInBackground(build, abort.signal, writer);
		return textResult(`Started build #${id} (${target}). Its result will arrive as a message.`);
	},
});
```

The build runs in this function, which calls `finish()` once when it ends:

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
	deliver(build, outcome, writer);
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

/** A build this extension knows about: running, or finished and not yet seen in its session's log. */
interface Build {
	readonly id: number;
	readonly target: string;
	/** The session that started it. One registry serves several sessions, one after another. */
	readonly sessionId: string;
	/** What ctx.tasks.register() returned for it. */
	readonly task: ExtensionTaskHandle;
	/** Goes into the result message's `details`: how the message is recognized in the log later. */
	readonly receipt: string;
	/** Set once the build ended on its own. The record stays until the result is in the log. */
	result?: string;
}
```

`runBuild(target, signal)` is the function that does the actual work: it returns a Promise that resolves to a `BuildOutcome` when the build ends and rejects once `signal` fires. `builds` is the `Map<number, Build>` in which the extension keeps track of builds, and `lastId` is the counter used for numbering; both are defined in the snippet under [When an extension is unloaded](#when-an-extension-is-unloaded). `deliver` is in [How the result gets back to the session](#how-the-result-gets-back-to-the-session). The complete file is [`examples/extension/build-watch.ts`](../../../examples/extension/build-watch.ts); run `node examples/extension/main.ts` to see the whole process.

## The life of a task

1. **Register.** Call `ctx.tasks.register(label, cancel)` before starting the work. `label` is the task's name, used to point out which task has not stopped when closing times out. `cancel` is the "please stop" callback.
2. **Work.** Start the background work without `await`ing it, so the tool or handler returns first.
3. **Cancel (possibly).** When the host closes the registry, the kernel calls the `cancel` callback of every task that has not finished, then waits. The task can also call `cancel()` on its handle itself. Cancelling is only a request: the task counts as running until it calls `finish()`.
4. **Finish.** Once the work has really stopped, call `finish()` once, whether the work completed, failed or was cancelled. Its return value decides whether the result should be delivered.

The handle `register` returns:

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

| Topic | Details |
| --- | --- |
| `label` | A non-empty string; otherwise `TauError("invalid_extension")` is thrown |
| `cancel` | An optional function. It should issue the stop request synchronously (for example `abort.abort()`) and return, not wait for the work to end. It is called at most once. When the registry closes and calls it, an error it throws is recorded in the close report's `errors`; a Promise it returns is not awaited, and a rejection of that Promise appears in the report only if it happens before the report is produced. When the extension calls `cancel()` on the handle itself, an error the callback throws is thrown straight to the caller |
| The registry is closing or closed | `register` throws `TauError("stale_extension")`, with a message starting `This extension api/ctx is stale: its registry was disposed`. Do not start the work in that case. In a tool, leave it uncaught and the tool call ends with an error result |
| Where `ctx.tasks` comes from | Both a handler's `ctx` and a tool's `ctx` have it. As with `ctx.writer`, use the one this call received |

Tasks are registered on the registry; they belong to neither a session nor an extension. Switching sessions in the host does not cancel them, and neither does unloading one extension; see [When an extension is unloaded](#when-an-extension-is-unloaded).

### The return value of `finish()`

| Return value | Meaning | What to do |
| --- | --- | --- |
| `true` | The task ended on its own | You can deliver the result |
| `false` | The task was asked to cancel earlier (the registry is closing, or someone called `cancel()` on the handle), or `finish()` was already called | Drop the result and do not write to the session again |

Put `finish()` where both success and failure pass through. The example first uses `try` and `catch` to turn every way the build can end into one `outcome`, then calls `finish()`. If you forget to call it, the task counts as running forever, and closing the registry waits for it indefinitely.

## How the result gets back to the session

Use the `ctx.writer` received by the call that started the task. The example takes `ctx.writer` in the tool and passes it all the way to the function that delivers the result:

<!-- snippet: examples/extension/build-watch.ts#deliver -->
```ts
function deliver(build: Build, outcome: BuildOutcome, writer: SessionWriter): void {
	// Keep the result first, where this extension can find it again...
	build.result = `Build #${build.id} (${build.target}) ${outcome.ok ? "succeeded" : "failed"}: ${outcome.summary}`;
	try {
		// ...then send it to the session that started the build. `writer` is the one the tool call
		// received, so it can only ever write to that session.
		writer.sendMessage(resultMessage([build]));
	} catch {
		// Expected cause: TauError("stale_extension"). The host moved the registry on to another
		// session (registry.handover) while the build ran.
	}
	// The record is not deleted here, even when sendMessage returned. Returning only means the
	// message was accepted: it is written in the background, or waits in a queue while a run is in
	// flight, and the write can still fail or the queue be cleared. The before_agent_start
	// handler below deletes the record once the message is in the session's log.
}
```

The model can see a message sent with `sendMessage` in later requests:

- If the Agent is idle when the task ends, the message is written to the session right away, and the model sees it at the user's next prompt. To make the model respond at once, pass `{ triggerTurn: true }`; this needs support from the host.
- If the Agent is running when the task ends, the message is queued and written after the current turn, and the model then replies once more.

For all the options, see [Writing to the session](session-writes.md#when-messages-enter-the-session).

After `sendMessage` returns, `deliver` **does not delete the record**. `sendMessage` only queues the write, and returning normally does not mean the message is in the session: writes while idle complete in the background, and the caller does not receive storage errors; a message queued during a run may never be written if the run is cancelled and the host clears the queue. The record has to stay until it is confirmed that the message is in the session log. The next section shows how to confirm it.

In the example, the build ends while the Agent is idle, and its result then appears at the end of the session:

```text
== 5. The build ends while the agent is idle; its result enters the session ==
  the build of app ends: 0 errors
session-a now ends with: custom(build_result): Build #1 (app) succeeded: 0 errors
```

## When the result cannot be delivered

`finish()` returning `true` only says the task was not cancelled; it **does not guarantee the result can get into the session**. Three situations keep the result out:

| Situation | What happens |
| --- | --- |
| The session has been switched | While the task ran, the user started a new session or switched to another one. The host put a different Agent on the same registry (`registry.handover`); the `writer` the task holds belongs to the Agent that was switched out, and calling it throws `TauError("stale_extension")` |
| The write fails in the background | `sendMessage` returns normally, and storage fails afterwards. The error is thrown to the host at its next `agent.prompt()` or `agent.flush()`; the extension never receives it |
| A queued message is never written | The message was sent during a run, the run was then cancelled, and the host cleared the waiting queue. No error is raised |

The kernel does not forward the result elsewhere for you: it does not write it into the new session (that is a different conversation), and no Agent is currently running the old session. What to do with the result is up to the extension. A reliable approach has three steps:

1. **First store the result somewhere you can find it again.** The example stores it in `builds`, together with the id of the session that started it and a randomly generated `receipt`.
2. **Then try to send it, and catch failures.** Nobody catches exceptions in background code for you; uncaught, it becomes an unhandled Promise rejection. When sending, put the receipt in the message's `details`: `details` is stored with the message in the session log and not sent to the model.
3. **Delete the record only after the message shows up in the log; if it does not, resend it.** The example subscribes to `before_agent_start`. It runs at the start of every prompt, when all earlier writes to the current session have completed, so whether the message is in the log is settled:

<!-- snippet: examples/extension/build-watch.ts#redeliver -->
```ts
/** The receipts of the build results that are in this session's log. */
function receiptsInLog(ctx: ExtensionContext): Set<unknown> {
	const receipts = new Set<unknown>();
	for (const entry of ctx.sessionManager?.getEntries() ?? []) {
		if (entry.type !== "custom_message" || entry.customType !== "build_result") continue;
		const listed = (entry.details as { receipts?: unknown } | undefined)?.receipts;
		if (Array.isArray(listed)) for (const receipt of listed) receipts.add(receipt);
	}
	return receipts;
}

// before_agent_start runs at the start of every prompt(), with the ctx of the session that is
// current now, after every earlier write to that session's log has finished.
api.on("before_agent_start", (_event, ctx) => {
	const sessionId = sessionOf(ctx);
	const finished = [...builds.values()].filter(
		(build) => build.result !== undefined && build.sessionId === sessionId,
	);
	if (finished.length === 0) return undefined;
	const logged = receiptsInLog(ctx);
	const missing: Build[] = [];
	for (const build of finished) {
		// In the log: delivered for good, the record can go.
		if (logged.has(build.receipt)) builds.delete(build.id);
		else missing.push(build);
	}
	// A message sent while a run was in flight may still wait in the queue (the run was aborted
	// before it got there). This run takes it from the queue, so do not send it twice.
	if (missing.length === 0 || ctx.hasPendingMessages?.()) return undefined;
	// Not in the log: the session was not current when the build ended, or the write was lost.
	// The returned message enters the conversation before the model's first request of this run.
	// The records stay until a later prompt finds the message in the log.
	return { message: resultMessage(missing) };
});
```

For each finished build in the current session, the handler decides:

- The receipt is in the log: the result was delivered, so delete the record.
- The receipt is not in the log, but there are still messages in the waiting queue (`ctx.hasPendingMessages()`): the message sent earlier may still be in the queue, and this run will handle it, so do not resend this time; decide again at the next prompt. Otherwise the same result could enter the session twice.
- The receipt is not in the log and the queue is empty: the result did not arrive, so resend it through the return value. The kernel writes the `message` returned by a `before_agent_start` handler to the session, before this prompt's user message. The record still stays until a later prompt finds it in the log.

Resending depends on two things: the host returns to the original session, and that session's id has not changed. When the host resumes a session it creates a new Agent for it, but with the same session storage, so `ctx.sessionManager.getSessionId()` still returns the original id; see [Lifecycle](lifecycle.md#closure-state-across-sessions).

Steps 6 and 7 of the example show the "session has been switched" case: the build starts in `session-a`, the host switches to `session-b`, sending fails when the build ends and the result stays in the extension; the result does not appear in `session-b`; after the host returns to `session-a`, the user's next prompt carries it.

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

A result held in the extension's closure is gone once the process exits. When a result must survive a restart, store it in your own persistent location (a file, a database); the resend logic stays the same.

## What happens without registering

If you start background work without calling `ctx.tasks.register`, you see no difference most of the time. The trouble comes at shutdown:

- `registry.close()` does not know the work exists, so it neither asks it to stop nor waits for it. The close report says everything is fine while the work is still running in the background.
- Cleanup functions (`api.onDispose`) may run while the work is still using resources.
- If the work ends only after the registry has closed, its call to `writer.sendMessage` throws `stale_extension`. Uncaught, this is an unhandled Promise rejection, which by default makes a Node.js process exit with an error.

Registering a task but ignoring the return value of `finish()` and writing after close has the same result: the write throws `stale_extension`.

## What happens when the host shuts down

When the host is done, it calls `registry.close()`:

<!-- snippet: examples/extension/main.ts#close -->
```ts
// Tell the extensions the session ends, then close the registry: every registered task is asked
// to cancel, close() waits until each one called finish(), then the onDispose cleanups run.
await registry.notifySessionShutdown("quit", agent.extensionContext());
const report = await registry.close();
print(`close() returned: state=${report.state} drain=${report.drain} dispose=${report.dispose}`);
print(`  still pending: ${report.pending.length}, errors: ${report.errors.length}`);
```

The steps of `close()`:

1. The registry immediately stops accepting new tasks. Every `api`, `ctx.writer` and `ctx.tasks` handed out earlier becomes invalid, and calling it throws `stale_extension`.
2. The `cancel` callback of every task that has not finished is called, the most recently registered first.
3. It waits for every task to call `finish()`.
4. It runs each extension's cleanup functions (`api.onDispose`).
5. It returns a report.

In step 8 of the example, a build is running at close. It receives the cancel request and stops only a little later; `close()` waits until it has stopped, then runs the cleanup functions and returns:

```text
  [probe] session_shutdown (quit) in session-a
  the build of installer was asked to cancel
  the build of installer has stopped
  [probe] onDispose cleanup runs
close() returned: state=closed drain=completed dispose=completed
  still pending: 0, errors: 0
messages written after the cancel: 0
```

By default, `close()` waits until every task has finished. The host can set a deadline: `registry.close({ drainDeadline })`. The kernel has no timers of its own, so the deadline is not a number of milliseconds but a Promise the host resolves when time is up. For example, to wait at most 5 seconds:

```ts
const report = await registry.close({ drainDeadline: new Promise((resolve) => setTimeout(resolve, 5000)) });
```

If some task has not finished by the deadline, `close()` stops waiting and **does not run the cleanup functions** (those tasks may still be using resources); the report's `state` is `"degraded"`, and `pending` lists the `label` of each unfinished task. When the CLI closes, it gives tasks 5 seconds, and cleanup functions must complete within 10 seconds of the start of closing. For every field of the report, see [Lifecycle](lifecycle.md#closing-the-registry).

So the `cancel` callback has to actually make the work stop soon, and the work has to call `finish()` once it has stopped. A task that ignores cancellation turns the host's shutdown into a timeout.

## When an extension is unloaded

The host can unload a single extension with `registry.unload(name)`. This does not cancel the tasks that extension registered, because tasks are registered on the registry. The extension has to ask them to stop in its own cleanup function:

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

// Runs when this extension is unloaded or its registry closes. Unloading one extension does not
// cancel the tasks it registered, so the builds that still run are asked to stop here.
api.onDispose(() => {
	for (const build of builds.values()) build.task.cancel();
	builds.clear();
}, "builds");
```

This cleanup function also runs when the registry closes, but by then every task has finished, and `cancel()` has no effect on a finished task.

## Common pitfalls

- **Using the tool's `signal` to control background work.** A tool's second argument is the abort signal of this one run, and it means nothing once the run ends. Give background work its own `AbortController`, triggered by the `cancel` callback.
- **Starting work before registering.** Once the registry is closed, `register` throws, and the work that has already started is left unmanaged. Register first, and start the work only after registering succeeds.
- **Assuming the result arrived because `finish()` returned `true` and `sendMessage` did not throw.** The session may have been switched, the write may have failed in the background, or the queued message may have been cleared; see [When the result cannot be delivered](#when-the-result-cannot-be-delivered).
- **Delivering results with the `api.sendMessage` kept from setup.** After the host switches sessions it throws `stale_extension`; see [Writing to the session](session-writes.md#why-you-use-the-writer-from-this-call).
- **Waiting for the work to end inside the `cancel` callback.** A Promise the callback returns is not awaited. Only issue the stop request, and report the end with `finish()`.

## Related

- [Writing to the session: `ctx.writer`](session-writes.md)
- [Lifecycle](lifecycle.md)
- [Registering tools and commands](tools-and-commands.md)
- [When a handler throws](handler-errors.md)
- [Testing extensions](testing.md)
