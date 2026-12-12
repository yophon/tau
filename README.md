# tau

**English** · [简体中文](README.zh-CN.md)　|　[Quick start](docs/quickstart.md) · [Kernel guide (中文)](docs/kernel.md) · [Architecture (中文)](docs/architecture.md)

**tau is a runtime-agnostic, embeddable coding agent kernel.** Pure ECMAScript, zero runtime dependencies. The same agent loop runs in Node.js, browsers and a bare QuickJS engine.

![The tau kernel coordinates turns, events, tools and sessions. The host supplies the model, platform, tools and extensions.](docs/images/kernel.svg)

## Inside the kernel

| Module | Responsibility |
| --- | --- |
| [Agent loop](packages/kernel/src/agent.ts) | Coordinate model turns and tool calls, handle steering, follow-ups and cancellation |
| [Extensions](packages/kernel/src/extensions.ts) | Dispatch events on input, requests, tool calls and turn boundaries |
| [Tool scheduling](packages/kernel/src/tool-batch.ts) | Check calls individually, run them in parallel when allowed and record results in call order |
| [Sessions and context](packages/kernel/src/projection.ts) | Rebuild the messages the model sees from the active branch of the session log |

Suppose the model requests package.json first and README.md second. Both reads can run at once. Even if the README arrives first, the next turn sees both results in the original order.

![Sequential checks, parallel reads and ordered commits. The second read finishes first but is recorded second.](docs/images/tool-order.svg)

## What the host chooses

| Capability | Options |
| --- | --- |
| [Model transport](packages/providers/) | OpenAI-compatible Chat Completions, OpenAI Responses, Anthropic Messages, Gemini or a [custom transport](packages/kernel/src/transport.ts) |
| [Tools](packages/tools/) | File access, search, shell commands, [MCP and language servers](docs/connectors.md) |
| [Session storage](packages/sessions/) | In-memory sessions, JSONL files, branching and resume |
| [Policies](packages/assembly/) | [Approvals](docs/permissions.md), [context compaction](packages/ext-compaction/), [retries and model fallback](packages/ext-retry/) |
| [Collaboration and memory](docs/subagents.md) | Parallel or background subagents, [isolated worktrees](docs/worktrees.md) and [long-term memory](docs/memory.md) |

## Embedding the kernel

The host supplies networking, decoding, random bytes and optional sleep through the [platform interface](packages/kernel/src/platform.ts). [Embed the kernel directly](docs/quickstart.md#embedding-the-kernel) or use the [assembly package](packages/assembly/) for standard extension ordering and parent/child agent setup. Configure an approval policy before exposing file writes or shell commands.

| Runtime | Implementations and examples |
| --- | --- |
| [Node.js](packages/host-node/) | [Terminal CLI](packages/cli/), [resident server](docs/protocol.md) and [editor integration](docs/rpc.md) |
| [Browser](examples/browser/) | Read and edit files in browser storage without a shell |
| [QuickJS](scripts/smoke-quickjs.mjs) | Run a full conversation in a bare engine and [call an MCP server](scripts/smoke-quickjs-mcp.mjs) through the host's network adapter |
| Mobile | Platform adapters for [WeChat mini-programs](packages/host-weapp/) and [React Native](packages/host-rn/) |

[Development](docs/development.md) · [Design decisions](docs/decisions.md) · [Roadmap](docs/roadmap.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)

The architecture and extension API draw on [pi](https://github.com/earendil-works/pi) (MIT).
