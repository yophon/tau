# tau

**English** · [简体中文](README.zh-CN.md)　|　[Quick start](docs/quickstart.md) · [Kernel guide (中文)](docs/kernel.md) · [Architecture (中文)](docs/architecture.md)

**tau is a coding agent kernel built to be embedded.** It is pure ECMAScript with zero runtime dependencies, so the same agent loop runs in Node.js, a browser, a mobile app or a bare QuickJS engine.

The kernel manages the turn loop, tool scheduling, event dispatch and the session log. The host chooses a model and controls which resources the agent can access.

![The tau kernel coordinates turns, events, tools and sessions. The host supplies the model, platform, tools and extensions.](docs/images/kernel.svg)

## What the host passes in

Beyond the language's own built-ins, everything the kernel needs arrives through four interfaces.

| Interface | What the kernel asks for | Ready-made |
| --- | --- | --- |
| [Platform](packages/kernel/src/platform.ts) | HTTP fetch, UTF-8 decoding, random bytes and an optional sleep | A default for runtimes with standard web globals, such as Node.js and browsers. Adapters for [WeChat mini-programs](packages/host-weapp/) and [React Native](packages/host-rn/) |
| [Model transport](packages/kernel/src/transport.ts) | A function that turns a request into a stream of text, reasoning and tool-call events | [Providers](packages/providers/) for OpenAI-compatible Chat Completions, OpenAI Responses, Anthropic Messages and Gemini, used with your own API key |
| [Capabilities](packages/kernel/src/capabilities.ts) | A file system, a shell and an image processor, each optional | Implementations for [Node.js](packages/host-node/) and [browser storage](packages/host-browser/), plus [coding tools](packages/tools/) that register only what the host can back |
| [Session store](packages/kernel/src/session.ts) | Somewhere to append log entries, in memory by default | [JSONL files](packages/sessions/) with branching, fork and resume |

CI [checks the kernel](scripts/check-kernel-purity.mjs) for direct dependencies on host APIs. It also runs a two-turn conversation with a tool call [inside QuickJS](scripts/smoke-quickjs.mjs), without global fetch, timers or TextDecoder.

## Order you can rely on

Suppose the model asks to read package.json and then README.md in one reply. The kernel checks the two calls one at a time, so approval prompts never race each other. The reads then run together. If README.md finishes first, its result waits its turn, and the next request shows the model both results in the order it asked for them.

![Sequential checks, parallel reads and ordered commits. The second read finishes first but is recorded second.](docs/images/tool-order.svg)

The kernel rebuilds context from the active branch of the session log. Continue from an earlier point to create a branch without losing the original. Compaction adds a summary and keeps the original entries.

If the response stream fails or is cancelled, the kernel records the outcome in an assistant message. The session retains a record of the failed attempt.

## Behaviour you opt into

The kernel never retries a request, never compacts context and has no concept of permissions. Each of these is an extension: a plain function that registers tools and subscribes to kernel events such as incoming input, the moment before a request is sent, the moment before a tool runs and the end of a turn. The kernel loads no code itself. Extensions are passed in as values, so they also work in hosts that forbid dynamic code, such as mini-programs.

| Need | Extension |
| --- | --- |
| Approvals | [Permissions](docs/permissions.md) with modes and rules. A call that needs approval is refused when there is nobody to ask |
| Long sessions | [Compaction](packages/ext-compaction/) summarises older context and recovers when a request overflows the window |
| Unreliable providers | [Retry](packages/ext-retry/) with backoff and fallback models |
| Delegation | [Subagents](docs/subagents.md) in parallel or in the background, optionally in [isolated worktrees](docs/worktrees.md) |
| Outside tools and recall | [MCP and language servers](docs/connectors.md), and [long-term memory](docs/memory.md) |

## Embedding the kernel

The kernel package has three entries. A host that already stores its own messages can call the [lightweight loop](docs/kernel.md#如何选择接入方式) for a single answer or a run of tool calls, without the session log or extensions. To let the kernel manage the session, [construct an agent directly](docs/quickstart.md#embedding-the-kernel) with a platform, a model and a transport, add only the tools and extensions you want, and consume its events as an async stream. To replace the loop, the session log or the tool executor, use the [compose entries](docs/kernel.md#如何选择接入方式).

On top of the default agent, the [assembly package](packages/assembly/) is the standard combination: compaction, approvals and retries in the order the terminal CLI uses, plus the subagents you configure. It comes with an approval step and denies a call that needs confirmation when there is nobody to ask. An agent you construct directly has none, so install the [permissions extension](docs/permissions.md) yourself before exposing file writes or a shell.

| Host | What it demonstrates |
| --- | --- |
| [Terminal CLI](packages/cli/) | A complete host on Node.js with a terminal UI, a [resident server](docs/protocol.md) and [editor integration](docs/rpc.md) |
| [Browser demo](examples/browser/) | Reading and editing files in browser storage, with no shell |
| [QuickJS](scripts/smoke-quickjs.mjs) | A full conversation in a bare engine, and an [MCP call](scripts/smoke-quickjs-mcp.mjs) through the host's network bridge |

The [quick start](docs/quickstart.md) runs the QuickJS conversation locally without an API key, then shows how to start each host. Guides beyond the quick start are currently written in Chinese.

[Development](docs/development.md) · [Design decisions](docs/decisions.md) · [Roadmap](docs/roadmap.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)

The architecture and extension API draw on [pi](https://github.com/earendil-works/pi) (MIT).
