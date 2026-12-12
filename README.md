# tau

**English** · [简体中文](README.zh-CN.md) · [Kernel guide (中文)](docs/kernel.md) · [Architecture (中文)](docs/architecture.md) · [Changelog](CHANGELOG.md)

**tau is a runtime-agnostic, embeddable coding agent kernel.** The kernel uses pure ECMAScript with zero runtime dependencies. The host chooses the model, exposes tools and decides how to store sessions.

The same agent loop runs in Node.js, browsers and a bare QuickJS engine. Platform adapters support WeChat mini-programs and React Native.

## Inside the kernel

| Module | Responsibility |
| --- | --- |
| [Agent loop](packages/kernel/src/agent.ts) | Coordinate model requests and tool calls, handle steering, follow-ups and cancellation |
| [Extensions](packages/kernel/src/extensions.ts) | Run handlers on input, model requests, tool calls and turn boundaries |
| [Tool execution](packages/kernel/src/tool-batch.ts) | Check calls one at a time, run them in parallel when allowed and record results in call order |
| [Sessions and context](packages/kernel/src/projection.ts) | Rebuild the messages the model sees from the active branch of the session log |
| [Platform and capabilities](packages/kernel/src/platform.ts) | Define how the host supplies networking, filesystem and shell access |
| [Utilities](packages/kernel/src/index.ts) | Provide error types, UTF-8 decoding, stream parsing and token estimates |

Ask the agent to check the startup instructions in `README.md` against `package.json`. On the first turn, the model requests both files. Even if the README arrives first, the kernel records both results in the order requested. On the second turn, the model sees both files and reports any discrepancy.

The [kernel guide (中文)](docs/kernel.md) traces this request from input to reply, including what happens when you steer the agent, switch branches or cancel.

## What the host controls

- **Models** plug in through [`ChatTransport`](packages/kernel/src/transport.ts). Use [tau-providers](packages/providers/) for OpenAI-compatible Chat Completions, OpenAI Responses, Anthropic Messages or Gemini, or bring your own transport.
- **Runtime APIs** come from [`Platform`](packages/kernel/src/platform.ts). It supplies networking, decoding, random bytes and optional sleep. See the [WeChat](packages/host-weapp/) and [React Native](packages/host-rn/) adapters.
- **Tools** depend on the capabilities the host provides. The [browser example](examples/browser/src/app.ts) reads and edits files in browser storage without a shell.
- **Policies** live in extensions. Choose [approvals](packages/permissions/), [context compaction](packages/ext-compaction/), [retries and fallback](packages/ext-retry/) or [subagents](packages/ext-subagents/) independently.

## Quick start

Use Node.js 22.19 or later for the local tooling. This runs a two-turn conversation with a tool call inside a bare QuickJS engine. No API key is required.

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
npm run smoke:quickjs
```

## Embedding the kernel

Use `new Agent()` to choose your own transport and tools. To run this example against an OpenAI-compatible endpoint, set `TAU_BASE_URL`, `TAU_MODEL` and `TAU_API_KEY` in your environment and run `node ask.ts` from the repository root.

```ts
import { Agent, defaultPlatform } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

const { TAU_BASE_URL: baseUrl, TAU_API_KEY: apiKey, TAU_MODEL: model } = process.env;
if (!baseUrl || !model) throw new Error("Set TAU_BASE_URL and TAU_MODEL");

const platform = defaultPlatform();
const transport = createOpenAICompatTransport({ baseUrl, apiKey, model }, platform);
const agent = new Agent({ platform, model: { id: model }, transport });

for await (const event of agent.prompt("What does git diff --stat show?")) {
  if (event.type === "text_delta") process.stdout.write(event.delta);
  if (event.type === "assistant_message" && event.message.stopReason === "error") {
    throw new Error(event.message.errorMessage ?? "Model request failed");
  }
}
```

Use [`createAssembly()`](packages/assembly/src/index.ts) for standard extension ordering and parent/child agent setup. The [assembly examples](packages/assembly/test/assembly.test.ts) cover minimal and full configurations. Configure an [approval policy](docs/permissions.md) before exposing file writes or shell commands.

## Example hosts

| Example | Run from the checkout |
| --- | --- |
| [Terminal CLI](packages/cli/) | `npm run tau` to use your model interactively, `npm run tau -- --help` for options |
| [Browser](examples/browser/) | `npm run demo:browser` to serve the demo with browser-backed file tools |
| [QuickJS with MCP](scripts/smoke-quickjs-mcp.mjs) | `npm run smoke:quickjs:mcp` to call an MCP server through the host's network adapter |

The CLI defaults to `supervised` permissions. See [settings](docs/settings.md), [connectors](docs/connectors.md), [editor integration](docs/rpc.md) and the [resident server](docs/protocol.md).

## Development

`npm run check:purity` checks the kernel for direct dependencies on host APIs. Run `npm run check` for all checks and `npm test` for the full test suite.

[Development guide](docs/development.md) · [Design decisions](docs/decisions.md) · [Roadmap](docs/roadmap.md) · [MIT license](LICENSE)

The architecture and extension API draw on [pi](https://github.com/earendil-works/pi) (MIT).
