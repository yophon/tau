# Registering tools and commands

Extensions register tools the model can call with `api.registerTool`. This page covers each part of a tool: parameters, return value, progress, cancellation, risk marker, execution mode, and how a tool calls other tools. It ends with commands. Commands are an extension point of the host, not of the kernel, so write them in a way that still lets the extension load in a host without commands.

Here is a complete tool, taken from the `build-watch` extension in the example. It starts a background build and returns right away:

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

`builds`, `lastId` and `runInBackground` in the snippet are the extension's own state and functions; see [Background tasks](background-tasks.md). Run `node examples/extension/main.ts` to watch the model call this tool.

## Parts of a tool

| Field | Required | Details |
| --- | --- | --- |
| `name` | Yes | The name the model calls the tool by |
| `description` | Yes | A description for the model, which uses it to decide when to call the tool |
| `parameters` | Yes | The JSON Schema for the arguments; it must be an object. The usual form is `{ type: "object", properties: { … }, required: [ … ] }`: `properties` describes each argument (its type and a description for the model), and `required` lists the names of the required ones. A tool with no arguments uses `{ type: "object", properties: {} }`. When `parameters` is not an object, `registerTool` throws `TauError("invalid_tool")` and the extension fails to load |
| `execute` | Yes | The function that runs the tool; see the next section |
| `risk` | No | Risk marker used by the approval step; see [Risk markers](#risk-markers) |
| `executionMode` | No | `"sequential"` means the tool cannot run at the same time as other tools; see [Execution mode](#execution-mode) |
| `exposure` | No | How the model reaches the tool. The default `"direct"` declares the tool to the model, which calls it directly. The other values (`"model-only"`, `"codemode"`, `"deferred"`, `"hidden"`) are for cases such as tool search and calls from scripts; see the description of `ToolExposure` in [`tools.ts`](../../../packages/kernel/src/tools.ts) |
| `outputSchema` | No | The JSON Schema for `structuredContent` in the result |
| `promptSnippet`, `promptGuidelines` | No | A one-line summary and a list of usage tips that the host can use when building the system prompt. The kernel does not read them. The CLI's default system prompt lists, for the tools currently declared to the model, each `promptSnippet` on a line of its own (a tool without one is only named) and then the `promptGuidelines`. A system prompt the user replaced gets neither |

## The execute function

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

### Arguments

`args` holds the arguments the model gave. Before calling `execute`, the kernel checks them against `parameters`: type (`type`), required fields (`required`), enumerations (`enum`), object properties (`properties`) and array items (`items`). `enum` compares with `===`, so it only works for strings, numbers and booleans; listed objects or arrays never match. Other JSON Schema keywords are not checked, and properties not listed in `properties` are let through. When the check fails, `execute` is not called and the model receives an error result such as `Invalid arguments for start_build: arguments: missing required property "target"`. The model usually fixes the arguments and tries again.

`args` has the type `Record<string, unknown>`, so you narrow types yourself when reading values. The kernel exports two small helpers. `requireString(args, "target")` reads a non-empty string and throws when it is missing, empty or not a string. `optionalNumber(args, "limit")` reads an optional number: it returns `undefined` when the value is absent (`undefined` or `null`) and throws when the value is present but not a finite number (including `NaN` and infinity). `execute` receives a copy of the arguments, so changing it does not affect what other handlers see.

### Return value

`execute` returns a `ToolResult`:

| Field | Details |
| --- | --- |
| `content` | The result for the model: an array of text and image blocks |
| `isError` | `true` means the call failed. The model treats `content` as an error message |
| `details` | Structured data for the host. It is stored on the tool result message in the session and not sent to the model |
| `structuredContent` | A machine-readable result from a tool that declares `outputSchema`. It is not sent to the model |
| `terminate` | `true` suggests ending the run after this batch of tool calls. It takes effect only when every result in the batch is marked this way |
| `usage` | Usage of model requests the tool made itself. It counts toward the session's total usage |

You rarely build this object by hand. `textResult(text, details?)` builds a successful text result, and `errorResult(message)` builds a failed one.

An exception thrown by `execute` does not fail the run: the kernel hands the exception's `message` to the model as an error result. So a tool can throw, or return `errorResult(…)`; to the model the two are the same.

### Progress and cancellation

The tool below starts several builds one after another. It shows progress, cancellation, execution mode and calling another tool:

<!-- snippet: examples/extension/build-status.ts#nested -->
```ts
api.registerTool({
	name: "build_all",
	description: "Start a background build for each of several targets.",
	parameters: {
		type: "object",
		properties: { targets: { type: "array", items: { type: "string" }, description: "The targets to build" } },
		required: ["targets"],
	},
	// Low on its own: every start_build call it makes is assessed separately.
	risk: "low",
	// When the model calls several tools in one reply they normally run in parallel. A reply that
	// contains a "sequential" tool runs all of its calls one at a time instead.
	executionMode: "sequential",
	async execute(args, signal, onUpdate, ctx) {
		if (!ctx?.executeTool) return errorResult("build_all needs an agent");
		const targets = args.targets as string[];
		const started: string[] = [];
		for (const target of targets) {
			// Cancellation: the signal fires when the host aborts the run. Stop before the next step.
			if (signal?.aborted) return errorResult(`Cancelled after starting ${started.length} of ${targets.length}`);
			// Another tool, by name. The call passes the same handlers and checks as a call the model
			// makes (argument validation, approval). A failure comes back as isError, never as a throw.
			const outcome = await ctx.executeTool("start_build", { target });
			if (outcome.isError) return errorResult(`Could not start ${target}: ${toolResultText(outcome.result)}`);
			started.push(target);
			// Progress: the host can show it while the tool runs. The model only gets the final result.
			onUpdate?.(`started ${target}\n`);
		}
		// The text goes to the model; `details` stays on the result message for the host.
		return textResult(`Started ${plural(started.length)}: ${started.join(", ")}`, { started });
	},
});
```

- **Progress.** `onUpdate(partialOutput, stream?)` reports a piece of intermediate output. When the model called the tool directly, the host receives a `tool_update` event in its own event loop. When another tool called it through `ctx.executeTool`, the intermediate output goes only to the `options.onUpdate` the caller passed, and the host gets no `tool_update`. In both cases, extensions' `tool_execution_update` handlers receive it. The model never sees intermediate output, only the final result. `stream` can be `"stdout"` or `"stderr"`, for tools that forward command output. Calling `onUpdate` after `execute` has returned has no effect.
- **Cancellation.** `signal` is the run's abort signal. It fires when the host calls `agent.abort()`; if the host configured a tool timeout, the timeout is signalled through it too. Its type, `TauAbortSignal`, is a subset of `AbortSignal`: `aborted`, `reason`, `addEventListener("abort", …)` and `removeEventListener`. A long-running tool should check it at suitable points and return as soon as it can. The kernel does not forcibly interrupt a tool that ignores the signal.

To keep work going after the run ends, do not tie it to `signal`; register it as a [background task](background-tasks.md) instead. That is what `start_build` at the top of this page does.

## Risk markers

`risk` is `"low"`, `"medium"` or `"high"`; when absent it is treated as `"medium"`. The kernel itself does not read this field. The approval step reads it (`@yophon/tau-permissions`, installed by both [the standard assembly](../embed/standard-assembly.md) and the CLI). In an Agent without an approval step, every tool call runs directly.

The default approval policy reads `risk` only for tools it does not recognise, which usually includes tools registered by extensions. For a handful of built-in tool names, the policy assesses risk itself and ignores the tool's `risk`: `read`, `listDir`, `grep`, `find` and `ls` are always low risk; `write`, `edit`, `apply_patch`, `bash` and `powershell` are assessed as medium or high risk by name and arguments. So writing `risk: "low"` on a tool called `bash` has no effect.

For tools whose `risk` it reads, the approval step handles calls like this in the default `supervised` permission mode:

| The tool's `risk` | Handling |
| --- | --- |
| `"low"` | Runs directly |
| `"medium"` (or absent), `"high"` | Asks the host first. When there is nobody to ask, the call is denied and the model receives `Denied by policy: approval required (medium-risk tool call in supervised mode), but no approval handler is available. …` |

So a read-only tool with no side effects should declare `risk: "low"`; otherwise it can never run in a host without an approval interface. For the other permission modes and rules, see [Approvals](../embed/approvals.md).

The kernel's `Tool` type has no `risk`. `@yophon/tau-permissions` adds the field to `Tool` through TypeScript declaration merging (`declare module "@yophon/tau-kernel" { interface Tool { risk?: RiskLevel } }`), but the addition only takes effect when the type checker reads that package. So a file that uses `risk` needs an import line. The line below imports nothing; it only makes TypeScript read the package and produces no code at run time. Without it, type checking reports `'risk' does not exist in type 'Tool'`:

```ts
import type {} from "@yophon/tau-permissions";
```

## Execution mode

When the model calls several tools in one reply, the kernel runs them in parallel by default. When a tool is marked `executionMode: "sequential"`, any batch that contains it runs all of its calls one at a time. Use this marker for tools that modify shared state and must not interleave with other calls.

## The tool context

The fourth argument of `execute`, `ctx`, is the context of this call. It has every member of the context handlers receive, plus two more:

| Member | Details |
| --- | --- |
| `ctx.writer` | Writes to the session; see [Writing to the session](session-writes.md) |
| `ctx.tasks` | Registers background tasks; see [Background tasks](background-tasks.md) |
| `ctx.sessionManager` | A read-only view of the session log. `getSessionId()` gives the current session's id (an empty string before the session is loaded; `await ctx.sessionManager.ready()` gives `{ id }` once it is loaded) |
| `ctx.messages`, `ctx.model`, `ctx.cwd`, `ctx.capabilities` | The current conversation, the model id, the working directory, and the file system and command execution capabilities the host provides (possibly absent) |
| `ctx.executeTool` | Calls another tool; see the next section. Only the tool context has it |
| `ctx.tools` | The list of tools `executeTool` can call, without their execute functions. Only the tool context has it |

`ctx` is optional in the type: a host or a test can bypass the Agent and call `tool.execute(args)` directly, and then there is no `ctx`. Wherever a tool uses `ctx`, check for it first and return an error result when it is missing, as the two examples above do.

## Tools that call other tools

`ctx.executeTool(name, args, options?)` calls another tool by name. It returns a Promise, so `await` it; you get `{ toolCall, result, isError, durationMs? }`. `build_all` above uses it to call `start_build`, which another extension registered.

Two kinds of tool can be called this way: currently active tools whose `exposure` is `"direct"` (the default), and all `"codemode"` and `"deferred"` tools. `"model-only"` and `"hidden"` tools cannot be reached, and neither can inactive `"direct"` tools; the result is `Unknown tool: …`. `ctx.tools` lists exactly the tools you can call right now.

- The call takes the same path as a call from the model: it goes through `tool_call` handlers, argument checks, approval and `tool_result` handlers. It is not a back door around the checks. In the example, `build_all` is itself low risk, but each `start_build` it makes is still asked about separately:

  ```text
  model calls build_all({"targets":["app","docs"]})
  approval asked: start_build (medium risk, called by another tool) -> allowed
  approval asked: start_build (medium risk, called by another tool) -> allowed
  ```

- It does not throw when the tool fails. A missing tool (`Unknown tool: …`), invalid arguments, a blocked or denied call, and an exception during execution all come back as a result with `isError: true`.
- The called tool does not appear in the conversation. The model sees only the outer tool's result. The inner calls are recorded in the `nestedCalls` field of the outer tool result message, and their usage counts toward the outer result.
- `options.signal` defaults to the outer tool's abort signal. `options.onUpdate` receives the inner tool's progress; without it, the inner tool's progress does not turn into progress of the outer tool, and the host never sees it.
- The `ctx` that event handlers receive has no `executeTool`, so a `tool_call` handler cannot call tools in turn.

## Adding and removing tools after setup

You can also call `api.registerTool` after setup, for example to register an external service's tools once it is connected. A new tool is available from the next model request. When the same extension registers the same name again, the new tool replaces the old one. When different extensions register tools with the same name, the one registered first wins: tools registered during setup count in load order, and tools registered after setup come after the existing ones. Once the first extension is unloaded or withdraws the tool, the later one takes effect. `api.replaceTools(tools)` replaces all of the extension's tools at once: tools not in the new list are removed. When an extension is unloaded, its tools go with it.

`ctx.writer.setActiveTools(names)` controls which registered tools are active (only active tools are declared to the model), and `getActiveTools()` and `getAllTools()` query them; see [Writing to the session](session-writes.md#all-methods).

## Commands

A command is an action the user triggers by typing `/name`. Commands are not part of the kernel: the kernel's `api` has no `registerCommand`. The CLI adds this method to every extension's `api` through `@yophon/tau-host-ext`; other hosts may not have it.

For an extension to load in both kinds of host, first view `api` as a type that "may have command methods":

<!-- snippet: examples/extension/build-status.ts#command-host -->
```ts
/**
 * Commands are an extension point of the host, not of the kernel: the CLI adds registerCommand to
 * `api`, another host may not. This view of `api` makes the command members optional.
 */
const commandsOf = (api: ExtensionAPI): Partial<CommandHostApi> => api as ExtensionAPI & Partial<CommandHostApi>;
```

Then register the command with an optional call:

<!-- snippet: examples/extension/build-status.ts#command -->
```ts
// Optional call: on a host without commands this line does nothing and the extension still loads.
commandsOf(api).registerCommand?.("builds", {
	description: "Show how many background builds are running",
	// The returned text is shown to the user; it does not enter the conversation.
	handler: (_args, ctx) => {
		const watch = api.service(buildWatchKey);
		return watch
			? `${plural(watch.running(ctx.sessionManager?.getSessionId()))} running`
			: "build-watch is not loaded";
	},
});
```

`CommandHostApi` is imported as a type only (`import type { CommandHostApi } from "@yophon/tau-host-ext/commands"`), so the extension does not depend on that package at run time.

Options of `registerCommand(name, options)`:

| Option | Details |
| --- | --- |
| `description` | The description shown in the command list |
| `handler(args, ctx)` | `args` is the text the user typed after the command name. It can be async. When it returns a string, the host shows it to the user, and it does not enter the conversation. Returning `{ action: "prompt", text, images? }` asks the host to send `text` to the model as a user message (the CLI does this). Returning `undefined` means nothing is shown |
| `hidden` | When `true`, the command does not appear in the command list but still runs when typed |
| `getArgumentCompletions(prefix)` | Provides completions for the arguments |

When two extensions register commands with the same name, both commands get a numbered name: the first one registered becomes `name:1` and the later one `name:2`. When the same extension registers the same name again, the new command replaces the old one.

### Supporting commands in your own host

To support commands registered by extensions in your own host, create a set of extension points with `createUiHost()`, pass it to the registry through the `host` option when loading extensions, and then run commands with `ui.runCommand`. `createUiHost` comes from `@yophon/tau-host-ext`; `Agent` and `ExtensionRegistry` come from `@yophon/tau-kernel`:

<!-- excerpt: examples/extension/main.ts -->
```ts
import { createUiHost } from "@yophon/tau-host-ext";
```

The extension side imports only types from this package, but the host side calls its `createUiHost()` at run time, so the host's project must install it (`npm install ../tau/packages/host-ext`; for how to install, see [Minimal setup for your own project](first-extension.md#minimal-setup-for-your-own-project)).

<!-- snippet: examples/extension/main.ts#commands -->
```ts
// createUiHost() is the set of extension points the CLI gives its extensions, commands among
// them. Loaded with `host`, every extension's api has registerCommand.
const ui = createUiHost();
const registry = await ExtensionRegistry.load(
	[
		{ name: "build-watch", factory: createBuildWatch({ runBuild: builds.runBuild }) },
		{ name: "build-status", factory: buildStatus },
	],
	{ host: ui.points, strict: true },
);
const agent = new Agent({ platform, model: { id: model }, transport, extensions: registry });

/** Run a command as the host does when the user types "/name". */
const runCommand = async (name: string): Promise<void> => {
	const outcome = await ui.runCommand(name, "", agent.extensionContext());
	print(`/${name} -> ${outcome.kind === "output" ? outcome.text : outcome.kind}`);
};
```

`runCommand` only runs the command's handler and returns the result; the host carries out what follows. Handle it by `outcome.kind`:

| `outcome.kind` | What the host should do |
| --- | --- |
| `"output"` | Show `outcome.text` to the user |
| `"prompt"` | Pass `outcome.content` to `agent.prompt()` and treat it like user input. `runCommand` does not send it itself |
| `"blocked"` | A `command_prompt` handler cancelled the prompt the command expanded to; `outcome.reason` gives the reason (possibly absent). These handlers run only when the call passes `{ typed: true }`, which says the user typed the command themselves |
| `"done"` | The handler returned nothing; nothing else to do |
| `"unknown"` | There is no such command |

The example only prints the `"output"` case. The last part of its output:

```text
/builds -> 1 build running
```

An extension written only for the CLI can be typed as `Extension<UiHostApi>` (`UiHostApi` comes from `@yophon/tau-host-ext`). Then `api.registerCommand` is typed directly and needs no optional call. The cost is that the extension can only load into a registry that has this set of extension points.

## Common pitfalls

- **`ctx` is the fourth argument.** Even when you do not use `signal` and `onUpdate`, keep their places: `execute(args, _signal, _onUpdate, ctx)`.
- **A tool without a `risk` declaration is treated as medium risk.** In a host with approval it is asked about, and when there is nobody to ask it is denied.
- **Do not use `signal` to control background work in a tool like `start_build`.** Once the run ends or is cancelled, `signal` has done its job. Background work needs its own way to cancel and should be registered as a background task.
- **When two extensions register tools with the same name, the first one registered wins.** The conflict is recorded in `registry.warnings`; no error is raised.
- **An extension that depends directly on `api.registerCommand` fails to load in a host without commands**, because it calls a method that does not exist. Use the optional call shown above.

## Related

- [Your first extension](first-extension.md)
- [Background tasks](background-tasks.md)
- [Writing to the session: `ctx.writer`](session-writes.md)
- [Events](events.md)
- [Custom tools (for embedders)](../embed/tools.md)
