# The standard assembly

Approval, context compaction and retries of failed requests are all extensions, and each has requirements on where it goes in the install order. `createAssembly()` from `@yophon/tau-assembly` installs them all at once in the right order and creates the `Agent` for you. The CLI that ships with tau uses this assembly. This page covers what it installs by default, how to configure and turn off each part, where your own extensions go, and the few things the host still has to do itself.

Here is the assembly part of the notes assistant example, taken from `examples/embed/assistant.ts`. The only parts of the snippet that belong to tau are `createAssembly` (from `@yophon/tau-assembly`) and the object it returns. All the other names belong to the notes assistant: `terminal` is its terminal UI, `createAsk(terminal)` returns the `ask` function that asks the user in the terminal, `retryDelayMs` and `onRetry` are the retry wait and callback, `openSession()` opens the session file (see [Saving and resuming sessions](sessions.md)), `notes` and `createNoteTools(notes)` are the notes data and the tools that work on it, and `platform`, `model`, `transport` and `dataDir` are the function's parameters.

<!-- snippet: examples/embed/assistant.ts#assembly -->
```ts
// One call wires the standard extensions in the order they need: compaction first, then your
// own extensions, then the approval step, with retries last.
const assembly = createAssembly({
	// The approval step. No policy given: the supervised default, where low-risk calls run and
	// everything else asks. Without `ask` nobody could answer, and such calls would be denied.
	permissions: { ask: createAsk(terminal) },
	// Retries of failed model requests. The defaults are these: up to 3 retries, the first after
	// 2 seconds and each later one after twice as long. `false` turns retries off, as it does for
	// `compaction` and `permissions`.
	retry: { retry: { maxRetries: 3, baseDelayMs: retryDelayMs }, onEvent: onRetry },
	// Compaction is on by default and needs no options. It summarizes old messages when the context
	// nears the model's window, which it reads from `model.contextWindow` below.
});
// The list is for your own extensions. `strict` makes a failing extension reject the load;
// without it the failure is only recorded in `registry.loadErrors` and the rest still load.
const registry = await assembly.load([], { strict: true });

const session = await openSession(dataDir, platform);
// The agent uses the registry load() returned; `extensions` is only for a registry built another way.
const agent = assembly.createAgent({
	platform,
	model: { id: model, contextWindow: 128_000 },
	transport,
	systemPrompt: "You manage the user's notes with the list_notes, search_notes and delete_note tools.",
	tools: createNoteTools(notes),
	// With a session every message is written to disk as it happens, and each request is built
	// from that log. `initialMessages` is what `agent.messages` holds until the agent has read the log.
	session: session.recorder,
	initialMessages: session.messages,
});
```

There are three steps: `createAssembly(options)` describes what to install, `assembly.load(extensions)` builds the registry (the object that holds everything the extensions register), and `assembly.createAgent(options)` creates an `Agent` that uses this registry. What you get is an ordinary `Agent`; you prompt it and read its events as usual.

## What is installed by default

With no options:

| Part | Default | What it does |
|---|---|---|
| Context compaction | On | Condenses older messages into a summary when the context nears the model's window. Triggers automatically only when the window size is set in `model.contextWindow` |
| Provider events | On | Lets extensions change request headers and body before a request goes out, and read the status code and response headers after the response arrives (they cannot replace the response). The host usually does not need to deal with them |
| Session navigation | On | Goes back to an earlier entry in the session tree; see [Saving and resuming sessions](sessions.md#branches-and-going-back-to-an-earlier-entry) |
| Approval | On, permission mode `supervised` | Low-risk tool calls run directly; everything else asks first. **If no `ask` is given and the host provides no UI object `ctx.ui`, every call that needs to ask is denied** |
| Retries | On | Backs off and retries on rate limits, server errors and network errors, up to 3 times |
| Image processing | Off | Shrinks images in tool results |
| Subagents | Off | Lets the model hand a task to another agent |

Compared with constructing `Agent` directly, the thing to watch most is approval: the standard assembly includes approval by default, so a custom tool that does not declare its effects (`effects`) is denied, not run, when there is nobody to ask. This is a deliberate safe default. "Nobody to ask" means no `ask` was given and the host did not provide `ctx.ui` through `hostContext`. For the three ways out, see [Approvals](approvals.md#when-there-is-nobody-to-ask).

## Options

| Option | Accepts | Notes |
|---|---|---|
| `compaction` | `false`, or compaction extension options | For the options, see [Retries and compaction](reliability.md#compaction-extension-options) |
| `retry` | `false`, or retry extension options | For the options, see [Retries and compaction](reliability.md#retry-extension-options). The backoff parameters sit one level down: `retry: { retry: { maxRetries: 5 } }` |
| `permissions` | `false`, or `{ policy?, ask?, allowVotesFrom? }` | `ask` is the function that asks the user. `policy` is a permission policy, or a function that returns one (called for each decision); without it, the default policy of the `supervised` mode is used. A policy of your own that implements only `assess` works too, see [Approvals](approvals.md#writing-your-own-policy). `false` means no approval step is installed, and every call runs directly |
| `providerEvents` | `false` | Turns off provider events |
| `navigation` | `false` | Turns off session navigation |
| `images` | An image processor | On Node.js, use `NodeImageProcessor` from `@yophon/tau-host-node` |
| `subagents` | Subagent extension options; can be `{}` | See [Subagents](#subagents) |

`compaction` and `retry` can also be functions, called each time the options are needed. This suits hosts whose settings change while running. `permissions` only takes an object. What you can change while running is its `policy`: give a function, and it is read again on every tool call.

Turning every part off looks like this. The result is no different from constructing `Agent` directly:

<!-- snippet: examples/embed/assembly-options.ts#off -->
```ts
const plain = createAssembly({
	compaction: false,
	retry: false,
	// No approval step: every call runs, as with a bare Agent.
	permissions: false,
	providerEvents: false,
	navigation: false,
});
// With nothing standard left there is no registry to need, and load() may be skipped.
const unguarded = plain.createAgent({ model, transport: script(), tools: [sendEmail] });
for await (const event of unguarded.prompt("Email Ada.")) {
	if (event.type === "tool_result") console.log(`  ${toolResultText(event.result)}`);
}
```

To switch permission modes while running, create the policy yourself and keep a reference to it:

```ts
const policy = createDefaultPolicy({ mode: "supervised" });
const assembly = createAssembly({ permissions: { policy, ask } });
// later, from the next tool call on:
policy.setMode("autonomous");
```

## `load()`: building the registry

```ts
const registry = await assembly.load(extensions, { strict: true });
```

`extensions` are your own extensions; pass an empty array if you have none. `load()` puts them in a fixed order together with the standard extensions:

1. Compaction, provider events, session navigation, subagents.
2. **Your extensions**, in array order.
3. Approval, image processing, the extensions in `tail`, and retries last.

This order governs two things: the extensions' setup functions run in this order, and afterwards, each time an event occurs, the handlers subscribed to it are called in this order. It does not decide the order in which tools run; that depends on the order in which the model issues the calls and on how tools are executed. See [Custom tools](tools.md#concurrency-and-order).

There are reasons for this order: compaction has to adjust the context before other extensions; approval has to decide on the final arguments after your extensions have rewritten or intercepted the tool call; and retries have to wait until every extension has handled a turn before deciding whether to redo it. The `tail` in the second argument is for the few extensions that must come after approval, such as an output log that needs to see the final tool results.

The items in the array are usually extensions themselves. An item can also be a plan item, `{ id, extension, requires?, needs?, before?, after?, optional? }`, which declares dependencies and ordering between extensions. With such declarations, your extensions are ordered by the declarations rather than necessarily by the array, but as a whole they still sit between group 1 and group 3.

**Load failures.** When the setup function of one of your extensions (an extension written directly in the array) throws:

| | Result |
|---|---|
| Without `strict` | That extension is skipped and the rest load as usual. The failure is recorded in `registry.loadErrors`, each item being `{ extension, error }`. `load()` does not throw, so you have to check this array yourself |
| `strict: true` | `load()` throws `TauError("invalid_extension")` with the text `Required extension <name> failed: <reason>`, and the extensions already loaded are released |

`strict` only covers extensions written directly in the array. The following are not affected by it:

- The standard extensions and the extensions in `tail` are always required; if their setup fails, `load()` always throws the error above.
- An extension written as a plan item follows its own `optional`: with `optional: true` it is skipped and recorded on failure, even with `strict`; without it, it is always required.

Unless your extension really is optional, pass `strict: true` so that no extension silently fails to install. An extension written as a bare function appears in errors as an index such as `extension #1`; write it as `{ name, factory }` and the name you gave it appears instead.

<!-- snippet: examples/embed/assembly-options.ts#own-extension -->
```ts
/** An extension of your own: here, a log of every tool call the model makes. */
const audit: Extension = (api) => {
	api.on("tool_call", (event) => {
		console.log(`  [audit] ${event.toolName}(${JSON.stringify(event.input)})`);
		return undefined;
	});
};
const broken: Extension = () => {
	throw new Error("could not read its config file");
};
```

<!-- snippet: examples/embed/assembly-options.ts#defaults -->
```ts
// Everything standard is on: compaction, provider events, navigation, the approval step, retries.
const assembly = createAssembly();
// Your extensions load after compaction, provider events and navigation, and before the approval
// step and the retries. One that fails is skipped and recorded, unless `strict` is set.
const registry = await assembly.load([audit, broken]);
for (const failure of registry.loadErrors) console.log(`  not loaded: ${failure.extension}: ${failure.error.message}`);

// No `extensions` given: the agent uses the registry load() just built.
const agent = assembly.createAgent({ model, transport: script(), tools: [sendEmail] });
for await (const event of agent.prompt("Email Ada.")) {
	// The approval step is installed, but this assembly was given no `ask`: the call is denied.
	if (event.type === "tool_result") console.log(`  ${toolResultText(event.result)}`);
}
await registry.close();
```

The second extension is not installed and leaves only a record in `loadErrors`. The first extension sees the tool call, and then approval denies the call because there is no `ask`:

```text
2. The defaults, with two extensions of the host's own
  not loaded: extension #2: could not read its config file
  [audit] send_email({"to":"ada@example.com"})
  Denied by policy: approval required (medium-risk tool call in supervised mode), but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare what the tool changes (effects), or use a more permissive mode.
```

## `createAgent()`: creating the agent

The options of `createAgent(options)` are `AgentOptions` (`model`, `transport`, `tools`, `session` and so on, the same as for `new Agent()`) plus three more:

| Option | Meaning |
|---|---|
| `pricing` | The model's prices. With it, the usage in replies includes cost |
| `policy` | A permission policy for this agent alone; it takes precedence over the one in `createAssembly()`. It is a policy object, and here too only `assess` is required |
| `childExtensions` | Extra extensions for this agent's subagents. It is a function `(request) => Extension[]`, called once for each subagent created; `request` holds that subagent's definition name (`label`), permission mode (`mode`) and more |

**Which registry it uses.** Without `extensions`, `createAgent()` uses the registry returned by this assembly's most recent `load()`. You can also pass `extensions: registry` explicitly; both have the same effect. Passing it explicitly is mainly for a registry built another way (with `first()` and `last()`, described below).

**Calling `createAgent()` with neither a prior `load()` nor `extensions` throws**, as long as any standard part is on:

<!-- snippet: examples/embed/assembly-options.ts#needs-load -->
```ts
try {
	createAssembly().createAgent({ model, transport: script(), tools: [sendEmail] });
} catch (error) {
	// The standard extensions live in a registry that load() builds. Without one the agent would
	// have no approval step and no retries, so createAgent() refuses.
	console.log(`  ${describeError(error)}`);
}
```

It throws `TauError("invalid_options")` with the text:

```text
1. createAgent() before load()
  createAgent() needs the registry of this assembly: await assembly.load([...]) first, or pass { extensions } built from first() and last()
```

This check guards against a silent mistake: an agent that gets built without a registry, and so has no approval step and no retries, letting high-risk calls run directly. When you pass `extensions` explicitly, `createAgent()` also checks that the registry has all the standard extensions of this assembly: a registry built some other way, or one that belongs to another assembly, throws `TauError("invalid_options")` too, and the text lists what is missing.

**A registry serves only one agent at a time.** Creating a second agent over the same registry throws `TauError("busy")`, whose text says that switching sessions takes `registry.handover(() => assembly.createAgent(…))`. Each of the two situations has its own approach:

- To run several agents at the same time (several sessions in parallel): give each agent its own registry. The simplest way is a separate `createAssembly()` and `load()` for each.
- To switch the same UI to another session (a new session, or a past one): hand the registry over to the new agent while the previous agent is idle.

<!-- snippet: examples/embed/assembly-options.ts#handover -->
```ts
// A registry serves one agent at a time: a second createAgent() over it is refused.
try {
	shared.createAgent({ model, transport: scriptedTransport([]) });
} catch (error) {
	console.log(`  ${describeError(error)}`);
}

// To move on to another session, hand the registry over while the current agent is idle.
// handover() waits for that agent's pending writes, then calls the function, which builds the
// next agent without awaiting anything. It resolves to the new agent, so await it.
const secondAgent = await sharedRegistry.handover(() =>
	shared.createAgent({ model, transport: scriptedTransport(["Second session."]) }),
);
// The extensions are told about the session the new agent works on.
await sharedRegistry.notifySessionStart("startup", secondAgent.extensionContext());
```

`registry.handover(build)` returns a Promise: it first waits for the old agent to finish its pending writes, then calls `build`. `build` must be a synchronous function that returns the new agent directly; if it returns a Promise, `handover()` rejects with `TauError("invalid_options")`. Finish anything you have to await, such as opening a session file, before you call `handover()`. After the handover the old agent can no longer be used; prompting it throws `TauError("stale_extension")`. Then send a `session_start` so that the extensions know the session changed (see the next section); the handover itself triggers no event, and `session_shutdown` is sent only before the program exits.

```text
5. A second agent on the same registry
  This registry already serves an agent. To move it on to another session, use registry.handover(() => assembly.createAgent(…)) while that agent is idle; for a second agent beside it, load() another assembly.
  second agent: Second session.
  first agent: This extension api/ctx is stale
```

## What the host still has to do

### Announcing session start and shutdown

Extensions can subscribe to the `session_start` and `session_shutdown` events to set up and clean up their own state; the compaction and retry extensions in the standard assembly also use `session_start` to reset their state. **The kernel does not send these two events automatically. The host has to send them**, and the standard assembly does not send them for you either:

<!-- snippet: examples/embed/assistant.ts#lifecycle -->
```ts
// Extensions learn about the session from the host: the kernel does not send these two events.
await registry.notifySessionStart(session.resumed ? "resume" : "startup", agent.extensionContext());
const close = async (): Promise<void> => {
	await registry.notifySessionShutdown("quit", agent.extensionContext());
	// Cancels and waits for the extensions' background tasks, then releases what they hold.
	await registry.close();
};
```

| Call | When |
|---|---|
| `registry.notifySessionStart(reason, agent.extensionContext())` | After the agent is created and before the first prompt; send it again after switching agents with `handover()`. `reason` is `"startup"` (a new session), `"resume"` (an existing session opened) or `"reload"` |
| `registry.notifySessionShutdown("quit", agent.extensionContext())` | Before the program exits, before `registry.close()` |

Not sending these two events raises no error, but extensions that depend on them will not work properly. The built-in subagent extension is one of them: in `session_start` it looks up subagent definitions, prepares the directory where subagent records are kept and picks up the numbering from before, and in `session_shutdown` it cancels subagents that are still running. Third-party extensions also commonly set up and clean up in these two events.

### Closing

`await registry.close()` closes the registry: it stops accepting new writes, cancels and waits for the background tasks extensions registered, then releases the resources each extension holds, in reverse load order. Call it before the program exits. It returns a report:

| Field | Meaning |
|---|---|
| `state` | `"closed"` means everything ended normally; `"degraded"` means a task timed out or cleanup failed |
| `drain` | The result of waiting for background tasks: `"completed"` or `"timeout"` |
| `pending` | The names of tasks still unfinished when the wait timed out |
| `dispose` | The result of releasing resources: `"completed"`, `"failed"`, `"timeout"`, or `"skipped"` (the wait for tasks timed out, so nothing was released) |
| `errors` | Errors that occurred along the way |

By default it waits until every task has finished. To set time limits, pass `close({ drainDeadline, disposeDeadline })`; each is a Promise whose settling time the host decides. For how background tasks are registered, see [Background tasks](../extensions/background-tasks.md).

**After closing, let the process end on its own.** In Node, after `close()`, close the input you opened yourself (a readline interface, for example), set `process.exitCode` if you need an exit code, and let the event loop run out. Do not call `process.exit()` right after. On Windows with Node 24, `process.exit(0)` immediately after `registry.close()` has crashed the process with `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` and exit code 3221226505; letting the event loop end on its own made it go away. The notes assistant example (`examples/embed/main.ts`) returns right after `close()`.

### Other

- **The model's window size.** Automatic compaction needs `model.contextWindow`.
- **Session storage.** The standard assembly does not care where sessions are stored; the host passes `session` to `createAgent()` as usual. See [Saving and resuming sessions](sessions.md).
- **Reading events and determining the outcome.** The same as when you use `Agent` directly. Retry events arrive through the `retry.onEvent` callback; see [Retries and compaction](reliability.md).

## Other members of the returned object

| Member | What it does |
|---|---|
| `compaction` | The compaction object, with methods such as `compact(agent)` and `usage(agent)`. `undefined` when compaction is off |
| `navigation` | The session navigation object, with `navigate(agent, entryId)`. `undefined` when navigation is off |
| `retry`, `providerEvents` | The corresponding extension objects; `undefined` when turned off |
| `codingTools(capabilities, options?)` | Creates the coding tools from `@yophon/tau-tools`, wired to this assembly's image processor and remaining context |
| `transport(base, context, pricing?)` | Wraps a transport with pricing and provider events. `createAgent()` already does this for you |
| `first()`, `last(tail?)` | The first and second halves of the standard extensions. Needed only when you call `ExtensionRegistry.load()` yourself to build a registry; the order must be `[...first(), ...your extensions, ...last()]` |
| `createChildAgent` | For hosts that register the subagent extension themselves |

## Subagents

A subagent is another agent the model sends off to do a task. It has its own context and hands back only the result when it is done. Give the `subagents` option and the tools for sending subagents are registered:

<!-- snippet: examples/embed/assembly-options.ts#subagents -->
```ts
// `subagents` registers the subagent tools; the children are built by this assembly, with its
// compaction, approval step and retries. An empty object takes every default.
const withChildren = createAssembly({ subagents: {} });
const childRegistry = await withChildren.load([]);
const parent = withChildren.createAgent({ model, transport: script(), tools: [sendEmail] });
console.log(`  tools: ${parent.getActiveTools().join(", ")}`);
await childRegistry.close();
```

The agent gains two tools:

```text
4. Subagents
  tools: send_email, subagent, send_message
```

The `subagent` tool sends a subagent, and `send_message` sends a message to a subagent already sent. Subagents are created by this assembly, each with its own compaction, approval and retries. A subagent's permission mode is never more permissive than its parent's, and its approval requests go to the same `ask`. The `subagent` field in such a request is the name of the definition this subagent uses (for example, `worker`). It is not the name given to the subagent when it was sent, the one `send_message` uses to address it.

The commonly used `subagents` options are `directories` and `maxTurnsPerPrompt` (the most turns a subagent takes for one task). `directories` says which directories to search for subagent definition files. Its shape is `{ user: string[], project: string[] }`, both arrays of directory paths; when two definitions have the same name, the one in `project` wins. Reading definition files needs the file system capability: if the `capabilities` given to `createAgent()` has no `fs`, only the few built-in definitions are available. For how to write subagent definition files and how the model can send subagents, see the [CLI subagents page](../cli/subagents.md).

## Related

- [Approvals](approvals.md)
- [Retries and compaction](reliability.md)
- [Saving and resuming sessions](sessions.md)
- [Built-in extension packages](../extensions/built-in.md)
- [Lifecycle](../extensions/lifecycle.md)
