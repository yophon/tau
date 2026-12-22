# Choosing an entry point

The kernel package, `@yophon/tau-kernel`, offers three ways to integrate: the lightweight loop, the default `Agent`, and composing your own parts. All three run the same loop. They differ in who keeps the conversation, whether you can install extensions, and whether you can replace the kernel's own parts. This page helps you pick one and shows where the assembly package and the testing entry point fit.

If you are not sure, use the default `Agent`. It has the most features; the other two exist for specific needs.

The three code samples below ask the same fake model the same questions. They come from `examples/embed/guide-entry-points.ts`; run `node examples/embed/guide-entry-points.ts` to see the output:

```text
loop: Paris.
loop: About two million.
loop: the host stored user, assistant, user, assistant
agent: Paris.
agent: About two million.
agent: the agent holds user, assistant, user, assistant
compose: Paris.
```

All three samples use a helper function from the example file, `print()`. It is not part of tau's interface; it reads the events of one run to the end and prints the text on a single line. All three entry points produce the same kind of events, so they can share it:

<!-- snippet: examples/embed/guide-entry-points.ts#print -->
```ts
/** A helper of this example: read one run to its end and print its text on a line of its own. */
async function print(label: string, run: AsyncIterable<AgentEvent>): Promise<void> {
	process.stdout.write(`${label}: `);
	for await (const event of run) if (event.type === "text_delta") process.stdout.write(event.delta);
	console.log();
}
```

## Decision table

| Question | Lightweight loop | Default `Agent` | Composing your own parts |
|---|---|---|---|
| Import path | `@yophon/tau-kernel/loop` | `@yophon/tau-kernel` | `@yophon/tau-kernel/compose`, plus `@yophon/tau-kernel/standard` |
| Who keeps the conversation | The host. Each call passes in the message history, and new messages come back through a callback | The `Agent`'s session log. In memory by default, or in a store the host provides | Your choice: the standard session log, or a log you implement |
| Can you install extensions (approval, retries, compaction and so on) | No | Yes | Yes |
| Tools | A fixed set, with no approval | Yes, and you can add or remove them during a run | None by default; you get them only when you name a tool executor (the standard one or your own) |
| Steering messages during a run, queued follow-up messages | No | Yes | Depends on the loop you use |
| Can you replace the loop, the session log, the tool executor | No | No | Yes |
| Good for | You already have your own message storage and only want to run one question and answer or one stretch of the tool loop | Most embedding scenarios | You want to replace one of the kernel's parts, or strip unused parts from your bundle |

## The lightweight loop

The lightweight loop is a function, `runLoop()`, with no `Agent` object. You pass it your stored message history; it requests the model, runs tools, and hands each new message to you through the `append` callback to store.

<!-- snippet: examples/embed/guide-entry-points.ts#loop -->
```ts
// The lightweight loop is a function. The host keeps the messages: it receives each new one
// through `append` and passes what it stored back as `history` on the next call.
const history: AgentMessage[] = [];
const remember = (message: AgentMessage): void => {
	history.push(message);
};
const model = scriptedTransport(["Paris.", "About two million."]);

await print(
	"loop",
	runLoop({ model: "scripted", transport: model, input: "What is the capital of France?", history, append: remember }),
);
await print(
	"loop",
	runLoop({ model: "scripted", transport: model, input: "How many people live there?", history, append: remember }),
);
```

What it does not have:

- No session log. Branching, compaction and resuming all have to be implemented by the host in its storage layer.
- No extensions, so no approval, retries or context compaction. You give it a fixed set of tools with `fixedTools()` from `@yophon/tau-kernel/loop/tools`, and the calls the model makes run directly once their arguments pass validation.
- No steering messages during a run and no follow-up message queue.

For full usage, see [The lightweight loop](../embed/loop.md).

## The default `Agent`

`Agent` is an object that keeps the conversation itself, so multiple prompts on the same object share context. You pass tools and extensions when you construct it.

<!-- snippet: examples/embed/guide-entry-points.ts#agent -->
```ts
// The default Agent is an object. It keeps the conversation in its session log (in memory unless
// you give it a session), and it is where tools and extensions go.
const agent = new Agent({
	model: { id: "scripted" },
	transport: scriptedTransport(["Paris.", "About two million."]),
});

await print("agent", agent.prompt("What is the capital of France?"));
await print("agent", agent.prompt("How many people live there?"));
```

It includes the standard loop, the session log and tool scheduling. Approval, retries and compaction are not part of it; you install them as extensions, as described in [Embedding](../embed/index.md). If you only construct an `Agent` and install no extensions, there is no approval step: any call to an existing tool with valid arguments runs without asking.

## Composing your own parts

Inside, `Agent` consists of three parts: the loop, the session log and the tool executor. The compose entry point exports `AgentCore` with no parts, and you name the parts to use when you construct it. Only the loop is required.

<!-- snippet: examples/embed/guide-entry-points.ts#compose -->
```ts
// Chosen parts: the body of the default Agent, built from the parts you name. Only the loop is
// required. Here it is the standard one; the session log defaults to the standard log, and with no
// tool execution named the agent declares no tools and the bundle carries no tool scheduler.
const core = new AgentCore(
	{ model: { id: "scripted" }, transport: scriptedTransport(["Paris."]) },
	{ loop: createTurnLoop },
);

await print("compose", core.prompt("What is the capital of France?"));
```

The `AgentCore` constructor takes two arguments. The first is the same options `Agent` takes (`model`, `transport`, `tools`, `session` and so on); it says which model this agent uses and which tools it has. The second is the parts; it says which code does that work. Both have a field named `tools`, with different meanings: `tools` in the options is the list of tools for the model, while `tools` in the parts is the code that schedules and runs tools.

This example uses the standard loop and names no tool executor, so the agent declares no tools to the model and the bundle contains no tool scheduling code. If you pass a tool list in the options in this case, the constructor throws `TauError("unsupported")` instead of letting the tools silently do nothing.

| Part | When omitted | Where to import the standard implementation |
|---|---|---|
| `loop` (required) | No default | `createTurnLoop`, from `@yophon/tau-kernel/standard` |
| `session` | The standard session log | `createSessionLog`, from `@yophon/tau-kernel/compose` |
| `tools` | Tools do not run | `batchToolExecution`, from `@yophon/tau-kernel/standard` |

When all three parts use the standard implementations, you get the default `Agent`. To implement your own loop, session log and tool executor, see [Composing your own parts](../embed/compose.md).

If you only want to store messages somewhere else, you do not need this entry point: pass the `session` option to the default `Agent` to replace the storage. See [Saving and resuming sessions](../embed/sessions.md).

## Where the assembly package fits

`@yophon/tau-assembly` is not a fourth entry point. It builds on the default `Agent` and installs the common extensions in the right order: context compaction, approval and retries, plus optional subagents and image processing. What it creates is still an `Agent`, used the same way as above.

```ts
const assembly = createAssembly({ permissions: { ask } });
await assembly.load([]);
const agent = assembly.createAgent({ model, transport, tools });
```

Use it when you want approval, retries and compaction without arranging the extension order yourself; see [The standard assembly](../embed/standard-assembly.md). One important difference from constructing an `Agent` directly: the standard assembly includes approval by default, and a tool call that needs confirmation is denied when there is nobody to ask. An `Agent` you construct directly has no approval.

## The testing entry point

`@yophon/tau-kernel/testing` exports `scriptedTransport`, a transport that replies from a script. It is not a way to integrate; it stands in for a real model. All three entry points can use it to run and be tested without an API key, and every example in this documentation runs this way. See [Testing your host without an API key](../embed/testing.md).

## Bundle size of each entry point

The table below shows the size in bytes after importing only the given entry point and bundling and minifying it with esbuild (ES module, target ES2020). The third column is the size after gzip as well. The numbers change with the code; run `node scripts/review/kernel-size.mjs` from the repository root to get the current values.

| What is imported | Minified (bytes) | Gzipped (bytes) |
|---|---|---|
| `runLoop` (the lightweight loop, without tools) | 23,227 | 8,204 |
| `runLoop` plus `fixedTools` | 36,056 | 12,201 |
| `AgentCore` plus the standard loop and session log, without tools | 63,831 | 19,960 |
| `Agent` (the default entry point) | 80,033 | 25,241 |
| `Agent` plus `ExtensionRegistry` (when you install extensions) | 110,813 | 34,354 |

The kernel has no runtime dependencies, so these numbers are the whole cost. Model protocols, extension packages and host adapters each add their own.

## Related

- [Quick start](quickstart.md)
- [The lightweight loop](../embed/loop.md)
- [Composing your own parts](../embed/compose.md)
- [The standard assembly](../embed/standard-assembly.md)
- [Package index](../reference/packages.md)
