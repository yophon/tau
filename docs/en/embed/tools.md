# Custom tools

Tools are how the model gets things done: looking up data, changing files, calling your business APIs. This page explains how to write a tool and give it to an agent: its shape, how to declare and validate arguments, how to build return values, how to report progress and respond to cancellation, how a batch of calls runs concurrently, and how to use the ready-made file and command tools.

A tool is a plain object of type `Tool`, which the kernel exports. The tool below lists all notes; it comes from the notes assistant example, `examples/embed/notes.ts`. Its imports are:

```ts
import { errorResult, type Tool, textResult } from "@yophon/tau-kernel";
```

The `store` and `format()` in the snippet belong to the example: `store` is the object that holds the notes, and `format()` lays the notes out as text, one per line.

<!-- snippet: examples/embed/notes.ts#tool-basic -->
```ts
const listNotes: Tool = {
	name: "list_notes",
	description: "List every note with its id.",
	// `parameters` is a JSON Schema object. A tool without arguments still declares an empty one.
	parameters: { type: "object", properties: {} },
	// It only looks, so the default policy runs it without asking.
	effects: { changes: "nothing" },
	async execute() {
		const notes = store.all();
		// textResult() builds the result the model reads.
		return textResult(notes.length > 0 ? format(notes) : "There are no notes.");
	},
};
```

Put it in `AgentOptions.tools` and the model can call it:

```ts
const agent = new Agent({ platform, model, transport, tools: [listNotes] });
```

For a minimal example you can run directly, see [Quick start](../guide/quickstart.md).

## The shape of a tool

| Field | Required | Meaning |
|---|---|---|
| `name` | Yes | The tool name; the model calls the tool by this name. If `tools` contains duplicate names, the later one replaces the earlier one, and a tool registered by an extension replaces a tool of the same name in `tools` |
| `description` | Yes | A description for the model, which uses it to decide when to use the tool |
| `parameters` | Yes | The JSON Schema for the arguments. It must be an object. For a tool without arguments, write `{ type: "object", properties: {} }` |
| `execute` | Yes | The function that runs the tool; see below |
| `effects` | No | Declares what this tool changes and whether it may run at the same time as other calls; see [Declaring effects](#declaring-effects) |

The signature of `execute`:

<!-- excerpt: packages/kernel/src/tools.ts -->
```ts
execute(
	args: Record<string, unknown>,
	signal?: TauAbortSignal,
	onUpdate?: (partialOutput: string, stream?: ToolUpdateStream) => void,
	ctx?: ExtensionToolContext,
): Promise<ToolResult>;
```

| Parameter | Meaning |
|---|---|
| `args` | The arguments from the model, already validated against `parameters`. It is a copy, so changing it affects nothing else |
| `signal` | The abort signal. It fires when the run is cancelled or this call times out |
| `onUpdate` | A callback for reporting progress |
| `ctx` | The context of this call: the current messages (`ctx.messages`), the abort signal (`ctx.signal`, the same one as the second argument), and a function for calling other tools (`ctx.executeTool`). When the agent has an extension registry, it also has a way to write to the session (`ctx.writer`) and a way to register background tasks (`ctx.tasks`); on an agent without a registry these two are `undefined`, and both are optional in the type too, so check before using them. Ordinary tools rarely need `ctx`; it mainly serves tools registered by extensions. See [Writing to the session](../extensions/session-writes.md) and [Background tasks](../extensions/background-tasks.md) |

`Tool` also has fields that control how the tool is presented to the model (`exposure`, `namespace`, `promptSnippet` and others); see [Registering tools and commands](../extensions/tools-and-commands.md).

When you construct an agent, a tool whose `parameters` is not an object makes the constructor throw `TauError("invalid_tool")`.

## Arguments

`parameters` describes the arguments with JSON Schema. The tool below has one required string argument:

<!-- snippet: examples/embed/notes.ts#tool-risk -->
```ts
const deleteNote: Tool = {
	name: "delete_note",
	description: "Delete one note by its id.",
	parameters: {
		type: "object",
		properties: { id: { type: "string", description: "The note id, e.g. n2" } },
		required: ["id"],
	},
	// Destructive, so "high": in the default (supervised) mode the user is asked before it runs.
	// A tool that declares nothing counts as "medium", which is also asked about.
	effects: { risk: "high" },
	async execute(args) {
		// The arguments were already checked against `parameters`, so `id` is a string here.
		const id = String(args.id);
		// errorResult() reports a failure without throwing: the model reads the text and can try again.
		if (!store.delete(id)) return errorResult(`There is no note with id ${id}.`);
		return textResult(`Deleted ${id}.`);
	},
};
```

**The kernel validates arguments before `execute`.** When the model's arguments do not match `parameters`, `execute` is not called. Instead, the model receives an error result that says what is wrong, and can correct it and call again. The kernel implements only a subset of JSON Schema:

| Checked | Not checked |
|---|---|
| `type` (including type arrays), `properties`, `required`, `enum`, `items` | All other keywords, such as `minimum`, `pattern`, `format` and `additionalProperties`. You can write them and the model sees them, but the kernel does not reject calls based on them |

Two keywords are checked more simply than the standard requires: `enum` compares with strict equality (`===`), so it only suits primitive values such as strings, numbers and booleans; `items` only supports a single schema (every element of the array is checked against it), not a list of schemas by position. Extra properties not listed in `properties` are allowed. If you need stricter checks, do them yourself in `execute`.

When the model's arguments are not even valid JSON (for example, because its output was cut off), the call does not run either, and the error text is `Invalid arguments for tool "<tool name>": <parse error>`.

`args` has the type `Record<string, unknown>`, so you convert values yourself when you read them. The kernel exports two small helpers: `requireString(args, key)` returns a string and throws when the value is missing or an empty string; `optionalNumber(args, key)` returns `undefined` when the argument is missing (`undefined` or `null`) and throws when it is present but not a finite number.

## Return values

`execute` returns a `ToolResult`. In most cases you build it with one of two helpers:

| Function | Result |
|---|---|
| `textResult(text, details?)` | A successful result containing a piece of text |
| `errorResult(message)` | An error result containing a piece of text (`isError: true`) |
| `toolResultText(result)` | The reverse direction: turns a result's `content` into text, for hosts that print results |

All fields of `ToolResult`:

| Field | Meaning |
|---|---|
| `content` | What the model sees: a list of text blocks `{ type: "text", text }` and image blocks `{ type: "image", data, mimeType }` (`data` is base64) |
| `details` | Structured data for the host. It appears in the host's `tool_result` event and is saved with the result in the session, for logs and UI. It is not sent to the model. It must be serializable to JSON |
| `isError` | `true` means this result is a failure. The host's `tool_result` event and the session record both carry this flag. When the result is sent to the model, the Anthropic and Gemini protocols include the failure flag; the two OpenAI protocols have no such field, so tau puts `Error: ` before the text (unless it already begins with "error") |
| `terminate` | When `true`, no further request is sent after this batch of calls to hand the tool results to the model, and the run ends here. It takes effect only if every result in the batch sets it. If there are queued steering or follow-up messages at that point, or an extension asks to continue, the run still goes on |
| `usage` | Usage produced by the tool's own model calls (for example, when the tool runs another agent internally). It counts toward the session's total usage |
| `structuredContent` | A result for programs to read, used together with `outputSchema` on the tool (a JSON Schema that describes it). It is read by other tools that call this tool through `ctx.executeTool()`, and by extensions' `tool_result` handlers. It is not sent to the model, and most tools do not need it |

One way to remember the three fields that can hold data: `content` is for the model, `details` is for the host's UI and logs, and `structuredContent` is for other code that calls this tool.

The three tools below demonstrate a fully written-out result, throwing an error, and `terminate`. They come from `examples/embed/tools-results.ts`:

<!-- snippet: examples/embed/tools-results.ts#results -->
```ts
const lookupOrder: Tool = {
	name: "lookup_order",
	description: "Look up an order by its number.",
	parameters: {
		type: "object",
		properties: {
			number: { type: "integer", description: "The order number" },
			format: { type: "string", enum: ["short", "full"] },
		},
		required: ["number"],
	},
	async execute(args): Promise<ToolResult> {
		const order = ORDERS.get(Number(args.number));
		// A failure the model can act on: an error result. The run goes on and the model reads the text.
		if (!order) return errorResult(`There is no order ${args.number}.`);
		// The result written out. `content` is what the model reads; `details` stays with the result
		// for the host's logs and UI and is never sent to the model.
		return {
			content: [{ type: "text", text: `Order ${args.number}: ${order.item}, ${order.status}.` }],
			details: { carrier: order.carrier },
		};
	},
};

const checkStock: Tool = {
	name: "check_stock",
	description: "Check how many of an item are in stock.",
	parameters: { type: "object", properties: { item: { type: "string" } }, required: ["item"] },
	async execute(args) {
		// requireString() throws when the argument is missing or empty. Whatever execute throws
		// becomes an error result carrying the error's message: the run does not fail.
		const item = requireString(args, "item");
		throw new Error(`The warehouse service did not answer for "${item}".`);
	},
};

const handOff: Tool = {
	name: "hand_off",
	description: "Hand the conversation to a human agent.",
	parameters: { type: "object", properties: {} },
	// `terminate` asks the run to end after this batch of calls, without another model request.
	// It takes effect only when every result of the batch sets it.
	execute: async () => ({ ...textResult("A human agent takes over from here."), terminate: true }),
};
```

When the model sends five calls in one reply (one with invalid arguments and one to a tool that does not exist) and then calls `hand_off`, you get:

```text
[lookup_order ok] Order 12: desk lamp, shipped.  details: {"carrier":"DHL"}
[lookup_order error] There is no order 99.
[lookup_order error] Invalid arguments for lookup_order: number: expected integer, got string; format: must be one of "short", "full"
[check_stock error] The warehouse service did not answer for "desk lamp".
[refund_order error] Unknown tool: refund_order
[hand_off ok] A human agent takes over from here.
model requests: 2, last message: toolResult
```

The output shows several rules:

- **There are two ways to report a failure, and they have the same effect.** Return `errorResult()`, or throw an error: any error thrown by `execute` becomes an error result whose text is the error's `message`. In both cases the run continues, and after reading the text the model can try a different approach. A tool failure does not make `agent.prompt()` throw.
- **The kernel answers invalid arguments and unknown tools.** When the arguments do not match `parameters`, the text is `Invalid arguments for <tool name>: <list of problems>`; when the tool does not exist, it is `Unknown tool: <tool name>`.
- **`terminate` ended the run.** The model was requested only twice, and the last message in the conversation is a tool result.
- When the returned object has no `content` array, the model receives `Tool <tool name> returned an invalid result (expected { content })`. If what was returned looks like `{ output: "…" }`, the text is different: it starts with `Tool <tool name> returned { output }` and then gives the correct shape.

When a result is recorded in the session, it is copied as JSON and frozen. If the tool changes the object it holds after returning, the recorded content does not change.

## Reporting progress and responding to cancellation

A tool that takes a while should do two things: report progress through `onUpdate`, and return as soon as possible after `signal` fires.

<!-- snippet: examples/embed/notes.ts#tool-progress -->
```ts
const searchNotes: Tool = {
	name: "search_notes",
	description: "Find the notes whose text contains a word.",
	parameters: {
		type: "object",
		properties: { query: { type: "string", description: "Word to look for, case-insensitive" } },
		required: ["query"],
	},
	effects: { changes: "nothing" },
	// The second argument fires when the run is cancelled; the third reports progress to the host.
	async execute(args, signal, onUpdate) {
		const query = String(args.query).toLowerCase();
		const notes = store.all();
		const matches: Note[] = [];
		for (const [index, note] of notes.entries()) {
			await pause(10);
			// Check the signal wherever the work can stop. What the tool returns is still recorded as
			// its result, so say that it was cancelled.
			if (signal?.aborted) return errorResult(`Search cancelled after ${index} of ${notes.length} notes.`);
			if (note.text.toLowerCase().includes(query)) matches.push(note);
			// The host receives this as a tool_update event. It is display only: the model never sees it.
			onUpdate?.(`searched ${index + 1} of ${notes.length} notes`);
		}
		if (matches.length === 0) return textResult(`No note mentions "${query}".`);
		// The optional second argument is `details`: structured data kept with the result for logs
		// and UIs, not sent to the model.
		return textResult(format(matches), { matches: matches.map((note) => note.id) });
	},
};
```

**Progress.** Each call to `onUpdate(text)` gives the host a `tool_update` event whose `partialOutput` is the text you passed. Progress is for display only: the model does not see it, and it is not written to the session. The second argument can be `"stdout"` or `"stderr"`, so tools that run commands can tell the two output streams apart.

**Cancellation.** When the user cancels the run (the host calls `agent.abort()`), `signal` fires. The kernel cannot forcibly stop JavaScript that is running, so:

- The tool has to check `signal.aborted` itself, or listen with `signal.addEventListener("abort", …)`, and then return as soon as possible.
- Whatever the tool returns after cancellation is still recorded in the session as its result, so it is best to return an error result that says how far it got before it was cancelled.
- The run ends only after every running tool has returned. A tool that ignores cancellation delays the cancellation.
- Calls in the same batch that have not started yet do not run. Their result is usually `Operation aborted`; the call that was waiting for approval at the moment of cancellation gets `Denied by policy: approval cancelled (…)`; calls that were already denied before the cancellation keep their original error results.

`signal` has the type `TauAbortSignal`. It has the same shape as the standard `AbortSignal` (`aborted`, `reason`, `addEventListener`, `removeEventListener`), but it is not guaranteed to be an instance of `AbortSignal`, so do not pass it directly to APIs that require a real `AbortSignal`, such as Node.js `fetch` or `readline`. In Node.js and browsers, you can create your own `AbortController` and call its `abort()` when `signal` fires.

## Concurrency and order

The model can send several tool calls in one reply. Each call goes through three steps: a check (argument validation and letting extensions decide whether to allow it; approval happens here), execution, and recording the result. In the default parallel mode, when a batch has two or more calls, these three steps are done for the whole batch in phases:

1. **Check**, one call at a time in the order the model gave. Checking one at a time means only one approval prompt appears at a time.
2. **Execute**: the calls that passed the check start at the same time.
3. **Record**, in the order the model gave: even if a later call finishes first, the results are written to the session and passed to the host in the original order.

In sequential mode (the table below shows how to turn it on), the kernel checks, runs and records one call before moving on to the next. In both modes only one approval prompt appears at a time, and the results follow the order the model gave.

So by default your tool may run at the same time as other calls in the same batch, including another call to the same tool. The tool below saves files with different durations; it comes from `examples/embed/tools-scheduling.ts`:

<!-- snippet: examples/embed/tools-scheduling.ts#tool -->
```ts
const saveFile: Tool = {
	name: "save_file",
	description: "Save a file. Takes a while.",
	parameters: {
		type: "object",
		properties: { file: { type: "string" }, ms: { type: "number", description: "How long the save takes" } },
		required: ["file", "ms"],
	},
	async execute(args, signal) {
		console.log(`  start ${args.file} (${args.ms} ms)`);
		await pause(Number(args.ms), signal);
		console.log(`  end   ${args.file} (${args.ms} ms)`);
		// A timeout fires the call's own signal. Whatever the tool returns after that, the recorded
		// result is the timeout error.
		if (signal?.aborted) return errorResult("stopped");
		return textResult(`saved ${args.file}`);
	},
};
```

The model sends three calls at once (`a.txt` taking 90 ms, `b.txt` taking 10 ms, `a.txt` taking 40 ms), and the example runs them once under each of several settings:

<!-- snippet: examples/embed/tools-scheduling.ts#scheduling -->
```ts
// Default: the calls of one reply start together. The results are still recorded in call order.
await run("parallel (default)", {});

// At most this many calls of a batch run at once; the rest wait in call order.
await run("maxConcurrency: 1", { toolScheduling: { maxConcurrency: 1 } });

// Calls that return the same key run one at a time, in call order. Others stay parallel.
await run("resourceKey: one save per file", {
	toolScheduling: { resourceKey: (_toolName, args) => String(args.file) },
});

// Each execution gets this long. Then its signal fires, and once the tool has returned its result
// is replaced by a timeout error. Needs Platform.sleep, which the default platform has.
await run("timeoutMs: 60", { toolScheduling: { timeoutMs: 60 } });

// The whole agent runs tools one at a time.
await run('toolExecution: "sequential"', { toolExecution: "sequential" });

// One tool asks for it: a batch that contains a call to such a tool runs one call at a time.
await run("effects: { exclusive: true } on the tool", {}, { ...saveFile, effects: { exclusive: true } });
```

`run()` is a helper in the example: it creates an agent with the given options and has the model send the three calls above. The start and end order and the final results under the six settings:

```text
parallel (default)
  start a.txt (90 ms)
  start b.txt (10 ms)
  start a.txt (40 ms)
  end   b.txt (10 ms)
  end   a.txt (40 ms)
  end   a.txt (90 ms)
  results: saved a.txt | saved b.txt | saved a.txt
maxConcurrency: 1
  start a.txt (90 ms)
  end   a.txt (90 ms)
  start b.txt (10 ms)
  end   b.txt (10 ms)
  start a.txt (40 ms)
  end   a.txt (40 ms)
  results: saved a.txt | saved b.txt | saved a.txt
resourceKey: one save per file
  start a.txt (90 ms)
  start b.txt (10 ms)
  end   b.txt (10 ms)
  end   a.txt (90 ms)
  start a.txt (40 ms)
  end   a.txt (40 ms)
  results: saved a.txt | saved b.txt | saved a.txt
timeoutMs: 60
  start a.txt (90 ms)
  start b.txt (10 ms)
  start a.txt (40 ms)
  end   b.txt (10 ms)
  end   a.txt (40 ms)
  end   a.txt (90 ms)
  results: Tool save_file timed out after 60 ms | saved b.txt | saved a.txt
toolExecution: "sequential"
  start a.txt (90 ms)
  end   a.txt (90 ms)
  start b.txt (10 ms)
  end   b.txt (10 ms)
  start a.txt (40 ms)
  end   a.txt (40 ms)
  results: saved a.txt | saved b.txt | saved a.txt
effects: { exclusive: true } on the tool
  start a.txt (90 ms)
  end   a.txt (90 ms)
  start b.txt (10 ms)
  end   b.txt (10 ms)
  start a.txt (40 ms)
  end   a.txt (40 ms)
  results: saved a.txt | saved b.txt | saved a.txt
```

There are three levels of control over concurrency:

| Mechanism | Where it goes | Effect |
|---|---|---|
| `toolExecution: "sequential"` | `AgentOptions` | All tool calls of this agent run one at a time. The default is `"parallel"` |
| `effects: { exclusive: true }` | On the tool | If any call in a batch is to such a tool, the whole batch runs one call at a time |
| `toolScheduling` | `AgentOptions` | Adds limits on top of parallel execution; see the table below |

`toolScheduling` has four fields, all optional:

| Field | Purpose |
|---|---|
| `maxConcurrency` | The maximum number of calls in a batch that run at the same time (a positive integer). The rest wait in order |
| `resourceKey(toolName, args)` | Returns a string to use as the resource key of this call. Calls in the same batch with the same key run one at a time in order; calls with different keys, or that return `undefined`, run in parallel as usual. This suits constraints such as "do not write the same file twice at once" |
| `timeoutMs` | A time limit for each execution, in milliseconds. When it runs out, this call's `signal` fires; once the tool returns, its result is replaced with `Tool <tool name> timed out after <N> ms`, and only the usage it reported (`usage`) is kept. Other calls in the same batch are not affected. It needs `sleep` from the platform, which `defaultPlatform()` has |
| `maxPendingUpdates` | The maximum number of `tool_update` events kept while the host has not read them yet (a positive integer). Beyond that, the oldest progress updates are dropped; tool results are never dropped |

Timeouts are cooperative, like cancellation: a tool that ignores `signal` keeps its concurrency slot and resource key until it returns. When a field has an invalid value (for example `maxConcurrency: 0`, or `timeoutMs` set when the platform has no `sleep`), constructing the agent throws `TauError("invalid_options")`.

## Declaring effects

`effects` on a tool says what a call does. The approval extension uses it to decide whether a call runs directly, asks the user first or is denied; the checkpoint and language server extensions use it to know which files changed; the kernel uses it to decide what may run in parallel. Every field is optional:

| Field | Purpose |
|---|---|
| `changes` | What a call changes: `"nothing"`; `"agent"`, only the agent's own state (todos, memory, scheduled tasks); `"files"`, only the files given by `paths`; `"anything"`, no telling. Leaving it out means `"anything"` |
| `paths(args)` | With `"files"`: returns the paths of the files this call changes; relative paths are relative to the working directory |
| `command(args)` | For a tool that runs a shell command: returns that command, which the approval extension checks for danger |
| `risk` | `"low"`, `"medium"` or `"high"`. Only for when `changes` does not tell the risk, such as a tool that sends email |
| `exclusive` | `true` means the tool must not run at the same time as other calls; see [Concurrency and order](#concurrency-and-order) |

For example, a read-only tool declares `effects: { changes: "nothing" }`, and a tool that edits a file declares `effects: { changes: "files", paths: (args) => [String(args.path)] }`.

- **Only `exclusive` works without extensions.** The kernel just passes the other fields on. When you construct an `Agent` without approval, calls run without asking no matter what is declared.
- **Leaving it out means being asked.** A tool that declares nothing counts as medium risk, so in the default permission mode every call triggers approval. For the risk each declaration gives, see [Approvals](approvals.md#where-risk-comes-from).
- **Declare the truth.** It is the tool author's statement; the kernel does not check what the tool really does.

## Ready-made tools

`@yophon/tau-tools` provides a set of ready-made coding tools. They do not access the file system and processes directly; they work through **capabilities** the host provides. On Node.js, the capabilities are implemented by `@yophon/tau-host-node`. The snippets below come from `examples/embed/tools-coding.ts`, where `workspace` is the absolute path of a directory: relative paths from the model (such as `notes.txt`) resolve against this directory, and commands run in it too.

<!-- snippet: examples/embed/tools-coding.ts#coding-tools -->
```ts
// The tools work through capabilities the host provides. On Node they come from host-node: a
// FileSystem rooted at a directory (relative paths resolve against it) and a Shell.
const fs = new NodeFileSystem(workspace);
const shell = new NodeShell(workspace);

// Which tools you get follows from what you pass. A file system gives read, grep, find, ls, write,
// edit and apply_patch; a shell adds bash. `readOnly` leaves out everything that changes something.
const everything = createCodingTools({ fs, shell });
const readOnly = createCodingTools({ fs, shell }, { readOnly: true });
```

<!-- snippet: examples/embed/tools-coding.ts#use -->
```ts
const agent = new Agent({
	model: { id: "scripted" },
	transport: scriptedTransport([
		{ toolCalls: [{ name: "read", arguments: { path: "notes.txt" } }] },
		"The note says to ship the release on Friday.",
	]),
	// A bare Agent has no approval step: every call runs. Give it only the tools it may use
	// unasked, or install the approval step before adding write, edit or bash.
	tools: readOnly,
});
```

The example first prints the names of the two tool sets, then has the model read a file:

```text
fs + shell: read, grep, find, ls, write, edit, apply_patch, bash
read only:  read, grep, find, ls
[tool] read({"path":"notes.txt"})
[tool result] 1	Ship the release on Friday.
The note says to ship the release on Friday.
```

The tools you get follow from the capabilities you pass:

| Capabilities passed | Tools you get |
|---|---|
| `fs` (file system) | `read`, `grep`, `find`, `ls`, plus `write`, `edit` and `apply_patch` |
| `shell` | `bash` |
| `shell` plus `background` | Also `task_stop`, and `bash` can run commands in the background |
| `shell` plus `powershell` | Also `powershell` |
| `images` (image processing) | No extra tools; `read` uses it to shrink images it reads |

`background` and `powershell` go together with `shell`; passing either without it throws `TauError("invalid_options")`.

`readOnly: true` in the second argument leaves out every tool that changes something, keeping only `read`, `grep`, `find` and `ls`. If you only want some of the tools, use their individual factory functions, such as `createReadTool(fs)` and `createBashTool(shell)`.

These tools can read and write files and run any command. **Install [approval](approvals.md) before you give an agent `write`, `edit`, `apply_patch` or `bash`.** They all declare what they change, and the default permission policy goes by that: read tools are low risk, writing files and running commands are medium risk, and writing to protected paths such as `.git` or `.env` and dangerous commands such as `rm -rf` are high risk. For the full list, see the [CLI permissions page](../cli/permissions.md#protected-paths-and-dangerous-commands).

In a browser, the file system capability comes from `@yophon/tau-host-browser`, and there is no shell; see [Browser](../platforms/browser.md).

## Related

- [Approvals](approvals.md)
- [Run control](control.md)
- [Registering tools and commands](../extensions/tools-and-commands.md)
- [Event reference](../reference/events.md)
- [Error codes](../reference/errors.md)
