# Package index

tau is split into 28 packages, all under the `@yophon` scope. This page lists them one per row: what each does, which environments it runs in, which other tau packages it depends on, and which subpath entry points it has. Look here when you are not sure which package a feature lives in, or when you need to decide which packages to install.

How to read the "Runs in" column:

- **Pure ES**: uses only the ECMAScript language itself and the kernel's `Platform` interface, and touches no host API. Runs in Node, browsers, React Native, WeChat mini-programs and bare QuickJS. The few packages with exceptions say so in the table.
- **Needs capabilities such as a file system**: the code itself is pure ES, but it is only useful once the host passes in a capability implementation (such as `FileSystem` or `Shell`). The implementations come from host adapter packages, or you write your own.
- **Node**: uses `node:` modules and runs only in Node.

For how far each environment has been verified, see [Platform support](../platforms/support.md).

## Kernel

| Package | Purpose | Runs in | tau dependencies | Subpath entry points |
|---|---|---|---|---|
| `@yophon/tau-kernel` | The Agent loop, session log, extension registry, tool scheduling and the `Platform` interface. Knows no model protocol and ships no tools | Pure ES | none | `.`, `./loop`, `./loop/tools`, `./testing`, `./compose`, `./standard` |

The "Subpath entry points" column lists the import paths a package exposes, not file paths: `.` means the package name itself, and `./loop` means the package name followed by `/loop`. For example, `import { Agent } from "@yophon/tau-kernel"` and `import { runLoop } from "@yophon/tau-kernel/loop"`. Separate entry points let a bundle include only the parts you use.

The kernel's six entry points:

| Entry point | Contents |
|---|---|
| `@yophon/tau-kernel` | `Agent`, message and event types, `ExtensionRegistry`, the session storage interface and its in-memory implementation, `defaultPlatform()`, error classes |
| `@yophon/tau-kernel/loop` | The lightweight loop `runLoop()` and `inspectHistory()`: the host keeps the messages itself, with no Agent object, session log or extensions |
| `@yophon/tau-kernel/loop/tools` | `fixedTools()`: gives the lightweight loop a fixed set of tools |
| `@yophon/tau-kernel/testing` | `scriptedTransport()`: a transport that answers from a script, so you can test hosts and extensions without a key |
| `@yophon/tau-kernel/compose` | `AgentCore` and the interfaces of each part: assemble an Agent with your own loop, session log or tool executor |
| `@yophon/tau-kernel/standard` | The standard loop and the standard tool executor, for the previous entry point to pick up as needed |

## Model protocols

| Package | Purpose | Runs in | tau dependencies | Subpath entry points |
|---|---|---|---|---|
| `@yophon/tau-providers` | Transports for four model protocols: OpenAI-compatible Chat Completions, Anthropic Messages, OpenAI Responses and Gemini. Also failure classification (whether a failure is retryable, whether the context overflowed, the cause), pricing-based cost tracking, and one-off requests outside the conversation | Pure ES | `tau-kernel` | `.` |

## Tools

| Package | Purpose | Runs in | tau dependencies | Subpath entry points |
|---|---|---|---|---|
| `@yophon/tau-tools` | Coding tools: `read`, `write`, `edit`, `apply_patch`, `grep`, `find`, `ls`, `bash`, `powershell`, `task_stop`. `createCodingTools()` decides which tools exist from the capabilities the host provides: file tools only with `fs`, `bash` only with `shell`; `powershell` and `task_stop` also need `shell`, and providing the background command capability or PowerShell without it throws `invalid_options`; with `readOnly`, only the read and search tools remain | Pure ES; needs capabilities such as `FileSystem` and `Shell` | `tau-kernel` | `.` |

## Sessions

| Package | Purpose | Runs in | tau dependencies | Subpath entry points |
|---|---|---|---|---|
| `@yophon/tau-sessions` | The session repository: stores sessions as JSONL files, and lists, creates, opens, deletes and forks sessions; navigation in the session tree | Pure ES; needs the `FileSystem` capability | `tau-kernel` | `.` |

## Permissions and assembly

| Package | Purpose | Runs in | tau dependencies | Subpath entry points |
|---|---|---|---|---|
| `@yophon/tau-permissions` | Approval: permission modes, the default policy, allow/ask/deny rules, shell command parsing, and the approval step itself | Pure ES | `tau-kernel`, `tau-tools`, `tau-host-ext` | `.` |
| `@yophon/tau-assembly` | The standard assembly: installs the commonly used parts outside the kernel into one extension registry, in the right order. By default it installs compaction, model request events, session tree navigation, approval and retry; subagents need the `subagents` option, image handling for tool results needs the `images` option, and cost tracking needs `pricing` when you create the Agent | Pure ES | `tau-kernel`, `tau-providers`, `tau-tools`, `tau-sessions`, `tau-permissions`, `tau-ext-compaction`, `tau-ext-retry`, `tau-ext-subagents` | `.` |

The kernel does no approval of its own. Installing the `tau-permissions` package does not give you approval by itself; you need three steps: get the approval extension from `createToolPermissions({ policy, ask })`, load it into the registry, and give the registry to the `Agent`. Without these steps, tool calls from the model run without asking (other extensions can still block them with `tool_call` handlers). `createAssembly()` does these three steps by default, with the `supervised` permission mode as the policy: low-risk calls run directly and the rest require asking; when no `ask` is given and there is no interface to ask through, calls that require asking are denied. See [Approvals](../embed/approvals.md).

## Extension packages

| Package | Purpose | Runs in | tau dependencies | Subpath entry points |
|---|---|---|---|---|
| `@yophon/tau-ext-retry` | After a retryable request failure, waits and runs the turn again. With fallback models configured, a run that retries could not recover and that has produced no output yet can switch to the next model, also when retry is turned off (`createFallbackChain()` is in this package too) | Pure ES; needs `Platform.sleep` | `tau-kernel`, `tau-providers` | `.` |
| `@yophon/tau-ext-compaction` | Context compaction: automatic compaction near the limit, compaction and retry after an overflow, manual compaction, branch summaries | Pure ES | `tau-kernel`, `tau-providers`, `tau-sessions`, `tau-tools` | `.` |
| `@yophon/tau-ext-subagents` | Subagents: the `subagent` and `send_message` tools, which hand a task to a subagent with its own context. Used on its own, it needs the `createAgent` option to tell it how to create a subagent; otherwise tool calls get `Subagents are not available in this host.`. The standard assembly provides this for you | Pure ES, but background runs and continuing with `send_message` use the global `AbortController`, so these two fail in a bare engine without it | `tau-kernel`, `tau-permissions`, `tau-host-ext` | `.` |
| `@yophon/tau-ext-mcp-http` | The MCP client and extension core, over the Streamable HTTP transport | Pure ES | `tau-kernel`, `tau-host-ext` | `.` |
| `@yophon/tau-ext-mcp` | Adds the stdio transport (starting local MCP server processes) and OAuth login on top of the previous package | Node | `tau-kernel`, `tau-ext-mcp-http` | `.` |
| `@yophon/tau-ext-resources` | Skills (`SKILL.md`) and prompt templates: discovers and validates both, lists the skills the model may invoke in the system prompt, and registers skills and templates as slash commands (templates can only be used through commands) | Pure ES; needs the `FileSystem` capability | `tau-kernel`, `tau-host-ext` | `.` |
| `@yophon/tau-ext-memory` | Long-term memory: the `memory_write`, `memory_edit` and `memory_read` tools and the `/remember` and `/memory` commands | Pure ES; needs storage from the host | `tau-kernel`, `tau-host-ext` | `.` |
| `@yophon/tau-ext-web` | `web_fetch` (reads a web page as Markdown) and `web_search` (uses your own search service: Brave, Tavily and Exa need a key, SearXNG needs an instance URL). Without a search service configured, only `web_fetch` is available | Pure ES; subject to cross-origin restrictions in browsers | `tau-kernel` | `.` |
| `@yophon/tau-ext-checkpoint` | Checkpoints: opens one checkpoint per prompt, and records a file's original content before `write`, `edit` or `apply_patch` first changes it, so you can restore everything later. Changes made through other routes, such as `bash`, are not recorded. Needs a session, and the host's `backendFor` option must provide a storage backend for that session | Pure ES; needs the `FileSystem` capability | `tau-kernel`, `tau-tools` | `.` |
| `@yophon/tau-ext-tool-search` | The `tool_search` tool: searches by keyword among tools that are not active yet and whose `exposure` is `codemode` or `deferred`, and activates the matches. The tool itself is active once registered | Pure ES | `tau-kernel` | `.` |
| `@yophon/tau-ext-codemode` | The `codemode` tool: the model writes a piece of JavaScript that calls other tools, and the script runs in a QuickJS sandbox. The tool itself is active once registered | `.` is pure ES (the host passes in the sandbox); `./node` needs Node | `tau-kernel`, `tau-ext-tool-search` | `.`, `./node` |
| `@yophon/tau-ext-output` | Structured output: makes a prompt return a value that matches a JSON Schema and has the model answer again when it does not. Includes `outputTool()` for the lightweight loop and the checker by itself, `compileSchema()` | Pure ES | `tau-kernel` | `.` |
| `@yophon/tau-ext-loop-detection` | Loop detection: when the model keeps issuing the same tool call, it reminds the model once on the 3rd time, and on the 5th time blocks the call and ends the run (both counts are defaults; repeated calls within the same reply count once) | Pure ES | `tau-kernel`, `tau-host-ext` | `.` |
| `@yophon/tau-ext-lsp` | Language servers: brings diagnostics to the model after a successful `edit` or `write`, plus the `lsp` navigation tool | `.` is pure ES; `./node` starts the language server processes and needs Node | `tau-kernel`, `tau-tools`, `tau-host-ext` | `.`, `./node` |

About "active": registering a tool only makes the kernel aware of it. Each request declares only the **active** tools to the model, and the model can call directly only the tools declared to it. A tool's `exposure` decides whether it becomes active automatically when registered: when omitted it is `direct` and active automatically; `codemode` and `deferred` are not activated automatically, and wait to be called by a `codemode` script or to be found and activated by `tool_search`. The `tool_search` and `codemode` tools themselves are active automatically. The CLI is the exception: it has both built in and leaves them off until you enable them (`--tools +tool_search`) or an MCP server needs them. See [Registering tools and commands](../extensions/tools-and-commands.md).

## Host adapters

| Package | Purpose | Runs in | tau dependencies | Subpath entry points |
|---|---|---|---|---|
| `@yophon/tau-host-node` | Capability implementations for Node: file system, shell, background commands, image processing, loading extensions from a directory | Node | `tau-kernel` | `.` |
| `@yophon/tau-host-browser` | Capability implementations for browsers: an OPFS-based file system, an in-memory file system, a session repository | Browsers. The in-memory file system does not use OPFS, but reading binary data and computing file sizes use the global `TextEncoder`, so it is not pure ES either | `tau-kernel`, `tau-sessions` | `.` |
| `@yophon/tau-host-rn` | `Platform` adapter for React Native | React Native (Expo) | `tau-kernel` | `.` |
| `@yophon/tau-host-weapp` | `Platform` adapter for WeChat mini-programs, based on `wx.request` | WeChat mini-programs | `tau-kernel` | `.` |
| `@yophon/tau-host-ext` | The integration points a host with an interface offers to extensions: dialogs (`ctx.ui`), slash commands, keyboard shortcuts, renderers, status bar items and so on, plus the matching events | Pure ES | `tau-kernel` | `.`, `./ui`, `./commands` |

`tau-host-ext` differs from the other four: it does not adapt a runtime, but defines the contract between "a host with an interface" and extensions. Packages that only read `ctx.ui` import types from `./ui`, and packages that only register commands import from `./commands`, so they do not have to depend on the full set of integration points.

## CLI and interfaces

| Package | Purpose | Runs in | tau dependencies | Subpath entry points |
|---|---|---|---|---|
| `@yophon/tau-cli` | A coding Agent in the terminal, run as `tau`. Includes the terminal interface, a headless mode, the resident server and editor integration | Node 22.19 or later (the same requirement as the repository as a whole) | 22 of the other 26 packages: all except the three non-Node adapters (`tau-host-browser`, `tau-host-rn`, `tau-host-weapp`); `tau-ext-mcp-http` is an indirect dependency through `tau-ext-mcp` | `.` |
| `@yophon/tau-web` | The web client: phones and other devices connect to a resident tau. It is published as prebuilt static files, served by the CLI | Browsers | none (uses `tau-protocol` at build time) | no code entry point |

## Protocol

| Package | Purpose | Runs in | tau dependencies | Subpath entry points |
|---|---|---|---|---|
| `@yophon/tau-protocol` | The tau client protocol (`tau/1`): type definitions, JSON-RPC messaging, the transport layer and a typed client, `TauClient` | Pure ES | none | `.` |

## Which packages do I need

The kernel ships no model protocol, so to send requests to a real model service you need at least the two packages `tau-kernel` and `tau-providers` (or a transport you write yourself). Two cases are exceptions: for testing, use the kernel's built-in `scriptedTransport()` as the model, and `tau-kernel` alone is enough; if you only write a client that connects to a resident tau, `tau-protocol` alone is enough.

| Use | Packages needed | Notes |
|---|---|---|
| A single question and answer | `tau-kernel`, `tau-providers` | Use `runLoop()` or `new Agent()`. In Node and browsers, `defaultPlatform()` is enough and you need no adapter package |
| An Agent with tools | The two above, plus `tau-permissions` (approval), `tau-sessions` and `tau-host-node` (storing sessions as files), `tau-ext-retry` (retrying failures) | Custom tools need no extra package. Take the last three as needed |
| Custom tools with the standard assembly | `tau-kernel`, `tau-providers`, `tau-assembly`; to store sessions as files, add `tau-sessions` and `tau-host-node` | Custom tools need only `tau-kernel`. `tau-assembly` depends on the approval, retry, compaction and other packages, so they are installed along with it; but it does not re-export them. If your code imports from one of these packages directly, for example `ApprovalHandler` or `createToolPermissions` from `tau-permissions`, or `RetryEvent` from `tau-ext-retry`, add that package to your own `dependencies` too |
| A full coding Agent | `tau-kernel`, `tau-providers`, `tau-tools`, `tau-host-node`, `tau-sessions`, `tau-assembly` | `tau-assembly` includes approval, compaction and retry by default; subagents need the `subagents` option. Add `tau-ext-mcp`, `tau-ext-resources`, `tau-ext-web`, `tau-ext-memory` and others as needed. If you do not want to assemble it yourself, use `tau-cli` directly |
| In a browser | `tau-kernel`, `tau-providers`; add `tau-host-browser` for a file system or stored sessions, `tau-tools` on top of that for file tools, and `tau-ext-mcp-http` to connect to MCP servers | For question and answer alone, `defaultPlatform()` is enough. See [Browser](../platforms/browser.md); you need to solve cross-origin access first |
| In a WeChat mini-program | `tau-kernel`, `tau-providers`, `tau-host-weapp`; only pure ES extension packages work | Extensions must be imported statically. See [WeChat mini-program](../platforms/weapp.md) |
| In an engine such as bare QuickJS | `tau-kernel`, `tau-providers`, and a `Platform` you write yourself | See [Bare QuickJS](../platforms/quickjs.md) |

### Where to install from

All 28 packages in the repository share one version number and depend on each other by compatible range (`^0.2.0`). The `0.2.0` already on npm has the same version number as the repository, but its code is older than what this documentation describes: only 10 of the packages were published, `tau-providers` is not among them, and `tau-kernel` has only its main entry point. To use the interfaces described in this documentation, use the packages from the repository source (requires Node 22.19 or later):

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
```

The repository is an npm workspace, so code inside it can import these packages by package name. The `loop`, `embed` and `extension` example groups under `examples/` are Node scripts and tests: run them with `node` (test files with `node --test`), and no key is needed. `examples/browser` is a web page: `npm run demo:browser` bundles it and starts a local server, which you then open in a browser. See [Quick start](../guide/quickstart.md).

## Related

- [Choosing an entry point](../guide/entry-points.md)
- [The standard assembly](../embed/standard-assembly.md)
- [Built-in extension packages](../extensions/built-in.md)
- [Platform support](../platforms/support.md)
- [Protocol support](protocols.md)
