# Built-in extension packages

tau's kernel only runs the loop. Retries, compaction, approval, subagents, MCP, and web fetching are all extensions, each in its own package. This page lists the extension packages in the repository: what each one does, which factory function it exports, its main options, which environments it runs in, and what it needs from load order. Before you write a new extension, check here whether one already exists.

You use built-in extensions the same way as your own: call the factory function to get the extension, and put it in the array you pass to `ExtensionRegistry.load()`. The array order is the load order, and also the order in which handlers run.

```ts
import { createLoopDetectionExtension } from "@yophon/tau-ext-loop-detection";
import { createRetry } from "@yophon/tau-ext-retry";
import { createWebExtension } from "@yophon/tau-ext-web";
import { Agent, ExtensionRegistry } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A scripted stand-in for the model; a real host passes its provider's transport here.
const transport = scriptedTransport(["Hello."]);
const registry = await ExtensionRegistry.load(
	// Retries go last, so they see the final outcome of every other extension.
	[createWebExtension(), createLoopDetectionExtension(), createRetry().extension],
	{ strict: true },
);
const agent = new Agent({ model: { id: "your-model" }, transport, extensions: registry });
```

Some factory functions return the extension directly (`createWebExtension()`); others return an object with an `extension` field (`createRetry().extension`), whose other members are for the host to call. The "Factory function" column in the table below says which.

The `transport` in the example is the transport (the function that sends a request to the model) the Agent uses. Here `scriptedTransport` from the testing package stands in for it. A real transport is created by `@yophon/tau-providers` for the service you use; see [Quick start](../guide/quickstart.md).

If you do not want to arrange the order yourself, use [`@yophon/tau-assembly`](#yophontau-assembly): it installs compaction, approval, and retries in the right order, and adds subagents when you pass one more option.

## Overview

"Pure ES" means the package uses only standard ECMAScript features and does not touch Node or browser APIs directly, so it works in every environment tau supports (see the [support table](../platforms/support.md)). The host capabilities these packages need are handed in by you when you create the Agent: network requests and timing through the `platform` option (when omitted, `defaultPlatform()` is used, which takes standard globals such as `fetch`), and the file system and shell through the `capabilities` option (`{ fs, shell, paths }`). Extensions read them from `ctx.capabilities`. When the host does not provide a capability, the extension features that depend on it are unavailable; the sections below say what each package needs. "Node" means the package itself depends on Node modules (child processes, the file system).

| Package | Factory function | What it does | Environment |
| --- | --- | --- | --- |
| [`@yophon/tau-assembly`](#yophontau-assembly) | `createAssembly()`, returns an assembly object | The standard assembly: installs compaction, approval, retries, and more in the right order, with optional subagents | Pure ES |
| [`@yophon/tau-permissions`](#yophontau-permissions) | `createToolPermissions()` | Approval before tool calls: policy, permission modes, rules, asking the user | Pure ES |
| [`@yophon/tau-ext-retry`](#yophontau-ext-retry) | `createRetry().extension` | Waits and retries after a retryable request failure; with fallback models configured, it can switch models once retries run out | Pure ES |
| [`@yophon/tau-ext-compaction`](#yophontau-ext-compaction) | `createCompaction().extension` | Compacts the conversation when the context is nearly full, and recovers after an overflow | Pure ES |
| [`@yophon/tau-ext-subagents`](#yophontau-ext-subagents) | `createSubagentsExtension()` | The `subagent` tool: hands tasks to subagents | Pure ES |
| [`@yophon/tau-ext-output`](#yophontau-ext-output) | `createStructuredOutput().extension` | Makes a prompt return a value that matches a JSON Schema | Pure ES |
| [`@yophon/tau-ext-loop-detection`](#yophontau-ext-loop-detection) | `createLoopDetectionExtension()` | Blocks a tool call the model keeps repeating and asks for the run to end | Pure ES |
| [`@yophon/tau-ext-checkpoint`](#yophontau-ext-checkpoint) | `createCheckpointExtension()` | Saves files before they change, so you can restore everything to how it was before a prompt | Pure ES |
| [`@yophon/tau-ext-memory`](#yophontau-ext-memory) | `createMemoryExtension()` | Long-term memory across sessions | Pure ES |
| [`@yophon/tau-ext-resources`](#yophontau-ext-resources) | `createResourcesExtension()` | Skills and prompt templates | Pure ES |
| [`@yophon/tau-ext-web`](#yophontau-ext-web) | `createWebExtension()` | The `web_fetch` and `web_search` tools | Pure ES |
| [`@yophon/tau-ext-tool-search`](#yophontau-ext-tool-search) | `createToolSearchExtension()` | The `tool_search` tool: loads tools not declared to the model on demand | Pure ES |
| [`@yophon/tau-ext-codemode`](#yophontau-ext-codemode) | `createCodemodeExtension()`; `createNodeCodemodeExtension()` from the `/node` entry point | The `codemode` tool: the model writes JavaScript that calls other tools | Main entry point pure ES; sandbox implementation in `/node` |
| [`@yophon/tau-ext-mcp-http`](#yophontau-ext-mcp-http) | `createHttpMcpExtension()`, returns `{ extension, connect }` | Connects to MCP servers over HTTP | Pure ES |
| [`@yophon/tau-ext-mcp`](#yophontau-ext-mcp) | `createMcpExtension()` | Connects to MCP servers, including as local child processes (stdio) | Node |
| [`@yophon/tau-ext-lsp`](#yophontau-ext-lsp) | `createLspExtension()`, returns `{ extension, … }` | Language servers: diagnostics after edits, and the `lsp` navigation tool | Main entry point pure ES; starting server processes in `/node` |
| [`@yophon/tau-host-ext`](#yophontau-host-ext) | `createUiHost()`, returns host extension points | For hosts with a UI: slash commands, `ctx.ui`, UI registrations | Pure ES |

## Load order

Most built-in extensions do not care about order. These are the rules that matter:

1. **Retries go last.** The retry extension decides in `turn_end` whether to rerun a failed turn. Placed last, it can see from `event.continue` whether an earlier handler (such as compaction's overflow recovery) has already asked for a rerun, so it does not handle the failure twice; the retry events it emits also come after the output of other handlers.
2. **Compaction goes before retries.** For the same reason. The standard assembly puts compaction before every other extension.
3. **Approval goes after your own extensions.** The approval step subscribes to `before_tool_execution`, where the first handler that blocks wins. When your own gatekeeping handler on `before_tool_execution` comes first, the calls it blocks never reach the user for confirmation.
4. **Compaction and editable context exclude each other.** `createCompaction()` and `createEditableContext()` from the same package both take over the context, so they cannot be in the same registry.

`createAssembly()` already follows these rules: `assembly.first()` holds the extensions that must come first, such as compaction; `assembly.last()` holds approval, image handling, and retries, in that order; your own extensions go in between.

## @yophon/tau-assembly

The standard assembly. One call installs compaction, model request events, session tree navigation, approval, and retries, with the order between them fixed. Subagents and tool result image handling are installed only when you pass the matching options. Start here if you do not want to configure each package yourself.

- **Factory function**: `createAssembly(options?)`, returns an assembly object. The two common methods: `assembly.load(extensions)` gives you a registry (in the order: the first half of the standard extensions, your extensions, the second half of the standard extensions), and `assembly.createAgent(options)` creates an Agent on that registry.
- **Main options**: `compaction`, `retry` (the options of each package; pass `false` to turn it off); `permissions` (`{ policy?, ask?, allowVotesFrom? }`; pass `false` to turn it off); `subagents` (subagents are installed only when given); `images` (a handler that shrinks images in tool results); `providerEvents`, `navigation` (on by default; pass `false` to turn off).
- **Approval on by default**: without `permissions`, the default policy is installed in the `supervised` permission mode. When a call needs confirmation and there is neither `ask` nor a `ctx.ui` to ask through, the call is denied.
- **Error tolerance of `load()`**: the plain extensions you pass are optional by default, and a failed setup is only recorded in `registry.loadErrors`. `assembly.load(extensions, { strict: true })` throws at the first failure instead.
- **Details**: [The standard assembly](../embed/standard-assembly.md).

## @yophon/tau-permissions

The approval step before tool calls. The kernel itself has no notion of permissions; without this package (and without the standard assembly), every tool call runs directly.

- **Factory function**: `createToolPermissions({ policy, ask?, allowVotesFrom?, marks? })`, returns the extension. `policy` is usually the return value of `createDefaultPolicy({ mode })`.
- **Main options**: `policy` decides whether each call is allowed, asked about, or denied. `ask(request, signal)` is the host's prompt UI and returns `true` for approval. Without `ask`, `ctx.ui.confirm` is used; when neither exists, every call that needs confirmation is denied.
- **Permission modes**: the `mode` of `createDefaultPolicy` can be `"read-only"`, `"supervised"` (the default), `"ci"`, `"accept-edits"`, `"autonomous"`, or `"bypass"`. A tool can declare its own risk with the field `risk: "low" | "medium" | "high"` for the policy to consider. The field is part of the kernel's `Tool` type, but this package is what reads it, so without the package it has no effect.
- **Events it subscribes to**: `before_tool_execution` (decides and asks), `context_with_system` (removes tools that are disabled outright from the tool declarations in the request).
- **Order**: after your own extensions; see above.
- **Details**: [Approvals](../embed/approvals.md); for writing rules in the CLI, see [Permissions](../cli/permissions.md).

## @yophon/tau-ext-retry

Retries automatically after a retryable request failure. The kernel itself retries no requests: a failed turn ends with an error reply, and this extension, in `turn_end`, removes that reply from the context, waits a while, and asks for a rerun.

- **Factory function**: `createRetry(options?)`, returns `{ extension }`. `options` can also be a function, read each time it is needed.
- **Main options**: `retry: { enabled, maxRetries, baseDelayMs, maxAgentDelayMs }`, which by default is on, retries at most 3 times, waits 2000 ms the first time and doubles each time, and caps a single wait at 60 seconds; `fallback: { routes, on?, onSwitch? }` is the list of fallback models; `onEvent` receives notifications when a retry starts and ends.
- **Which failures are retried**: errors thrown by the transport (the `turn_end` event carries `failure`) that are judged temporary (overload, rate limiting, network interruption, and so on). When the transport does not throw but finishes normally and returns an error reply, there is no retry. There is also no retry when the server asks for a wait longer than `maxAgentDelayMs`.
- **When it switches to a fallback model**: after retrying stops, it switches to the next model in `routes` only when all of these hold: the failure reason is within the ones listed in `on` (without `on`, every switchable reason), it is not a context overflow, there is another fallback model left, and this run has not yet received any output from any model. A failure after some output has been produced does not switch.
- **Events it defines**: `auto_retry_start`, `auto_retry_end`.
- **Capabilities it needs**: the platform's `sleep` (the default platform has it), and a session that supports context edits (the kernel's built-in session log does). Without either one, it does not retry.
- **For the host**: the failed attempt still reaches the host first as an `assistant_message` with an error, and the result of the retry comes after it, so you cannot treat an error reply as a failed prompt. To decide whether a prompt finally succeeded, record the last `assistant_message` event in your event loop and check its `stopReason` after the event stream ends; check whether it was cancelled separately, with `aborted` on the `agent_settled` event.
- **Order**: last.
- **Details**: [Retries, compaction, and the final result](../embed/reliability.md).

## @yophon/tau-ext-compaction

Context management. The main entry point, `createCompaction()`, compacts the earlier part of the conversation into a summary when it nears the model's context window, and when a request fails because the context overflowed, it compacts and reruns once.

- **Factory function**: `createCompaction(options?)`, returns `{ extension, compact, request, usage, summarizer }`. `extension` goes into the registry; the rest are for the host to call: `compact(agent, options?)` compacts right away, and `options.onEvent` receives the progress of that one compaction; `request(customInstructions?)` asks for compaction before the next request; `usage(source)` reads context usage, where `source` is an Agent or the `ctx` a handler received; `summarizer(agent, options?)` returns a function that writes branch summaries for session tree navigation, or `undefined` when the strategy writes no summaries.
- **Main options**: `settings: { enabled, reserveTokens, keepRecentTokens }`, by default `true`, 16384, and 20000; the last two are capped at a quarter of the context window when they take effect. `auto` (default `true`) set to `false` stops automatic compaction by threshold before each turn; manual compaction and recovery after an overflow still work. `summaryModel` sends summary requests to another model. `onEvent` receives the progress of automatic compactions. Automatic compaction by threshold needs to know the model's context window size (`model.contextWindow` when you create the Agent).
- **Events it defines**: `session_before_compact`, `session_compact`, `session_compact_failed`.
- **Two more extensions in the same package**: `createContextTools().extension` gives the model four tools (`context_inspect`, `context_prune`, `context_compact`, `context_recall`) to inspect and trim its own tool output. `createEditableContext().extension` lets the model treat the history in the request as an editable copy. The latter cannot be installed together with `createCompaction()`.
- **Order**: first.
- **Details**: [Retries, compaction, and the final result](../embed/reliability.md).

## @yophon/tau-ext-subagents

Registers the `subagent` tool, which the model uses to hand tasks to subagents with their own context: single, parallel, chained, or in the background. It also registers the `send_message` tool, to continue a subagent that has finished or to steer one that is running.

- **Factory function**: `createSubagentsExtension(options?)`, returns the extension.
- **Main options**: `createAgent` is a host-provided function for "how to create a child Agent"; **without it, subagents are unavailable**. With the standard assembly, `createAssembly({ subagents: {} })` provides it automatically. Other options: `toolName` (default `"subagent"`), `sendMessage` (default `true`), `persist` (default `true`: stores subagent messages next to the session file so they can be continued after the session is resumed. Actually saving needs three more conditions: the host fired `session_start`, a file system was provided, and the session itself is stored as a file; in-memory sessions are not saved), `isolate` (prepares a separate working directory for subagents that ask for isolation), `directories` (where to look for subagent definition files).
- **Events it defines**: `subagent_start`, `subagent_stop`.
- **Environment**: pure ES. Subagent definition files are read through `ctx.capabilities.fs`.
- **Details**: for the definition file format and the four ways to dispatch, see [Subagents in the CLI](../cli/subagents.md).

## @yophon/tau-ext-output

Structured output: the host gives a JSON Schema and gets a checked value when the prompt ends.

- **Factory**: `createStructuredOutput()`, no options, returns `{ extension, request }`. `extension` goes into the registry; the host calls `request(agent, input, { schema, … })` instead of `agent.prompt()`, with a different schema each time if it likes.
- **Tool it registers**: `final_output`, present only during `request()`. The model hands in its answer with it.
- **Two more exports of the same package**: `outputTool()` for the lightweight loop, which has no extensions, and `compileSchema()`, the checker by itself.
- **Order**: no requirement.
- **Details**: [Structured output](../embed/structured-output.md).

## @yophon/tau-ext-loop-detection

A loop is detected when the same tool call (same name and same arguments) appears 5 times in a row, or a group of 2 to 5 calls repeats 5 times. The call that reaches the count, and every later call in this run, is blocked with a request to end the run. After 3 in a row, the model first gets a warning.

Counting details: identical calls repeated within one reply count once (that is the model calling in parallel); nested calls started by another tool are not counted. "End the run" takes effect only when every tool result in the batch asks for it; when another tool in the same batch returned normally, the model is called once more and sees why the call was blocked.

- **Factory function**: `createLoopDetectionExtension(options?)`, returns the extension.
- **Main options**: `repetitions` (how many repetitions count as a loop, default 5), `warnAfter` (consecutive repetitions before the warning, default 3; 0 turns the warning off), `disabled` (start turned off; a function is read at each call).
- **Events it subscribes to**: `tool_call`. When the host provides slash commands, it also registers `/loop-detection on|off|status`.

## @yophon/tau-ext-checkpoint

File checkpoints. Each run started by a user message creates a checkpoint (only when `backendFor` returned a backend). Before the three file tools `write`, `edit`, and `apply_patch` first change a file, the original is saved. Restoring a checkpoint reverts every file changed after it. Changes made through `bash` or outside tau are not recorded.

- **Factory function**: `createCheckpointExtension({ backendFor })`, returns the extension. `backendFor(sessionId, workspace)` returns the storage backend for the session; returning `undefined` means no checkpoints.
- **Ready-made backend**: `createFileBackupBackend({ workspace, store })`. Both arguments are tau file system interfaces: `workspace` holds the project files, and `store` is where backups go. The backend's `list()` lists checkpoints and `restore(id)` restores one; the host calls them.
- **Events it subscribes to**: `agent_start`, `tool_call`.

## @yophon/tau-ext-memory

Long-term memory. Gives the model three tools (`memory_write`, `memory_edit`, `memory_read`) and puts the beginning of the memory files (the first 200 lines or 25 KB, whichever comes first) into the system prompt. Memory has two layers: about the user, and about the current project.

- **Factory function**: `createMemoryExtension({ store, getScope })`, returns the extension.
- **Main options**: `store` is async storage provided by the host (three methods: `read`, `write`, `list`); you can get one from a file system interface with `fileSystemMemoryStore(fs)`. `getScope()` returns which memory files this conversation uses; returning `undefined` means there is no memory here.
- **Events it subscribes to**: `session_start`, `before_agent_start`. When the host provides slash commands, it also registers `/remember` and `/memory`.
- **Details**: [Memory in the CLI](../cli/memory.md).

## @yophon/tau-ext-resources

Skills and prompt templates. Reads skills (`SKILL.md`) and prompt templates from conventional directories and configured paths, and adds the list of skills to the system prompt.

- **Factory function**: `createResourcesExtension(options?)`, returns the extension.
- **Main options**: `skillPaths`, `promptPaths` (extra paths, as an array or a function that returns an array); `includeDefaults: false` skips the conventional directories; with `noSkills` or `noPrompts` set to `true` (a boolean, or a function that returns one), only explicitly given paths are loaded.
- **The project directory must be trusted first**: skills and templates under the project directory are read only when `ctx.isProjectTrusted?.()` returns `true`. The host provides this method (the CLI returns `true` after the user confirms they trust the project). When the host does not provide it, content under the project directory is not loaded; the user directory and explicitly given paths are not affected.
- **Events it defines**: `resources_discover`, which other extensions subscribe to in order to contribute their own skill and template directories.
- **Environment**: pure ES. Files are read through `ctx.capabilities.fs`; when the host provides no file system, nothing is loaded. When the host provides slash commands, each skill and template registers one command.
- **Note**: when two copies are installed in the same registry, the second does nothing.
- **Details**: [Skills and instruction files](../cli/skills.md).

## @yophon/tau-ext-web

Two networking tools. `web_fetch` fetches a web page and converts it to Markdown, and is always registered. `web_search` calls a search service, and is registered only when a search service is configured.

- **Factory function**: `createWebExtension(options?)`, returns the extension.
- **Main options**: `search: { provider, apiKey?, baseUrl? }`, where `provider` is `"brave"`, `"tavily"`, `"exa"`, or `"searxng"` and you bring your own key; `timeoutMs` (the timeout for each request, default 30 seconds); `userAgent`.
- **Environment**: pure ES; network requests go through the platform's `fetch`. In a browser, cross-origin restrictions apply.
- **Risk levels**: `web_fetch` is `medium` (a URL can carry data out), and `web_search` is `low`. With approval installed, the former needs confirmation by default.

## @yophon/tau-ext-tool-search

When there are many tools (for example, from several connected MCP servers), you do not have to declare them all to the model. This relies on two concepts, the `exposure` field on tools and "activation":

- The tools declared to the model in a request are the **active** ones. `api.setActiveTools(names)` sets this set.
- Without `exposure`, it is `"direct"`: the tool is active as soon as it is registered, and the model can call it directly.
- Tools whose `exposure` is `"deferred"` or `"codemode"` are not active after registration. The model does not see them in requests, so it cannot call them directly; but other tools can call them with `ctx.executeTool()` (this is how `codemode` scripts call them).

`tool_search` lets the model search these inactive tools by keyword and activates the ones it finds, so from the next request on, the model can call them directly.

- **Factory function**: `createToolSearchExtension()`, returns the extension; it has no options.
- **Note**: `tool_search` itself is active once registered; the deferred tools it searches are not. If the host sets the active tools with `setActiveTools()`, include `tool_search` in the list to keep it.

## @yophon/tau-ext-codemode

The `codemode` tool: the model writes some JavaScript, the script runs in a sandbox and calls other tools, and only the script's output goes back to the model. Every tool call the script makes goes through validation, handlers, and approval as usual.

- **Factory function**: `createCodemodeExtension({ sandbox, … })` from the main entry point needs a sandbox implementation from you; `createNodeCodemodeExtension(options?)` from `@yophon/tau-ext-codemode/node` comes with a QuickJS-based sandbox.
- **Main options**: `getMode()` returns `"on"` (the default) or `"only"`; `getInlineBudget()` is the budget for declaring other tools inline in the tool description.
- **Environment**: the main entry point is pure ES; the `/node` entry point needs Node.
- **Note**: like `tool_search`, it is active once registered.

## @yophon/tau-ext-mcp-http

Connects to MCP servers over Streamable HTTP and registers the servers' tools as tau tools. The basic form of the name is `mcp__<server>__<tool>`. Characters other than letters, digits, and underscores are replaced with underscores; when a name is longer than 64 characters, or clashes with another tool after the replacement, it is shortened and given a hash suffix. It does not depend on Node.

- **Factory function**: `createHttpMcpExtension({ servers, platform, onStatus?, serverNotifications?, protocolNegotiation? })`, returns `{ extension, connect }`.
- **Main options**: each item of `servers` is `{ name, url, headers?, timeoutMs?, exposure?, toolExposure?, riskFromAnnotations?, description? }`; `platform` must be passed explicitly, and every network request goes through it; `serverNotifications` (off by default) keeps a long-lived connection to each server for receiving notifications; `protocolNegotiation: "auto"` probes for MCP `2026-07-28` first, while the default `"legacy"` only shakes hands and cannot connect to a server that speaks nothing but the new version.
- **When it connects**: automatically on `session_start`. When the host does not fire `session_start`, call `connect()` once after the registry loads. Servers that cannot be reached are reported through `onStatus`; nothing throws.

## @yophon/tau-ext-mcp

Adds local child processes (stdio) on top of the package above. Node hosts use this one. Servers whose configuration has `command` start as child processes; those with `url` go over HTTP.

- **Factory function**: `createMcpExtension({ servers, … })`, returns the extension.
- **Main options**: besides the HTTP fields, each item of `servers` can have `command`, `args`, `cwd`, `env`, `inheritEnv`, `toolRisk`, and `auth`; `startupWaitMs` (the longest the first prompt waits, default 10000 ms; it waits only for servers whose tools are declared directly to the model and that are still connecting); `cwd` (the working directory reported to servers); `elicit` (answers requests from a server to ask the user something); `protocolNegotiation` (default `"auto"`: tries the newer protocol first, then falls back to the initialization handshake; `"legacy"` uses only the handshake).
- **When it connects**: in the background and in parallel on `session_start`, so the host must fire `session_start`; see [Lifecycle](lifecycle.md).
- **Environment**: Node.
- **Details**: for the configuration file format, sign-in, and troubleshooting, see [Connecting external services](../cli/connectors.md).

## @yophon/tau-ext-lsp

Language server support: after the `edit` and `write` tools successfully change a file, it collects diagnostics and, at the end of that turn, appends them to the session as a message for the model; it also registers the `lsp` navigation tool. Changes made through `apply_patch` or `bash` do not trigger diagnostics.

- **Factory function**: `createLspExtension({ servers, spawn, … })`, returns `{ extension, addServers, status, handles, hasPendingDiagnostics, shutdown, moveTo }`.
- **Main options**: `servers` maps server names to configurations, each with at least `command` and `extensionToLanguage` (file extension to language identifier); `spawn` is the function that starts a server process, which on Node is `nodeLspSpawn()` from `@yophon/tau-ext-lsp/node`; `cwd`; `diagnosticsDebounceMs`, `diagnosticsTimeoutMs` (default 150 and 5000 ms).
- **Capabilities it needs**: `ctx.capabilities.fs` (`capabilities.fs` when you create the Agent). When the host provides no file system, no language server starts.
- **Events it subscribes to**: `session_start`, `tool_result`, `turn_end`, `before_agent_start`, `session_shutdown`. A turn with no tool results does not deliver diagnostics; they wait until the next prompt starts.
- **Shutdown**: servers shut down on `session_shutdown`, and also when the extension is unloaded or the registry closes (`registry.close()`). When neither happens, call `shutdown()` on the returned object.
- **Environment**: the main entry point is pure ES; starting processes needs the `/node` entry point.

## @yophon/tau-host-ext

This package is not an extension; it provides extension points for **hosts with a UI**. Once it is installed, every extension's `api` gains methods to register slash commands, shortcuts, renderers, status bar items, and so on, and handlers' `ctx` gains `ctx.ui` (confirmation dialogs, input boxes, notifications). The slash commands registered by the built-in extensions above all depend on it. When the host does not install it, those extensions work as usual, just without commands.

- **Factory function**: `createUiHost()`, returns a `UiHost`. Pass `uiHost.points` to `ExtensionRegistry.load(extensions, { host: uiHost.points })`; when you create the Agent, hand your UI implementation to the extensions with `hostContext: hostUiContext(ui, uiHost)`.
- **What the host gets back**: read-only tables such as `uiHost.commands` hold what extensions registered; `uiHost.runCommand(name, args, ctx)` runs a slash command.
- **Events it defines**: `user_bash`, `ui_prompt_start`, `ui_prompt_end`, `project_trust`, `command_prompt`, `thinking_level_select`.
- **For extension authors**: an extension that uses `api.registerCommand` or `ctx.ui` works fully only in hosts that install this package. To make your extension load in any host, write it so that both may be missing.
- **Details**: [Registering tools and commands](tools-and-commands.md).

## Related

- [Your first extension](first-extension.md)
- [Events](events.md)
- [The standard assembly](../embed/standard-assembly.md)
- [Package index](../reference/packages.md)
- [Support table](../platforms/support.md)
