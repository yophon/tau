# Quick start

[Home](../README.md) · [简体中文](quickstart.zh-CN.md) · [Kernel guide (中文)](kernel.md)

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

Use [`createAssembly()`](../packages/assembly/src/index.ts) for standard extension ordering and parent/child agent setup. The [assembly examples](../packages/assembly/test/assembly.test.ts) cover minimal and full configurations. Configure an [approval policy](permissions.md) before exposing file writes or shell commands.

## Example hosts

| Example | Run from the checkout |
| --- | --- |
| [Terminal CLI](../packages/cli/) | `npm run tau` to use your model interactively, `npm run tau -- --help` for options |
| [Browser](../examples/browser/) | `npm run demo:browser` to serve the demo with browser-backed file tools |
| [QuickJS with MCP](../scripts/smoke-quickjs-mcp.mjs) | `npm run smoke:quickjs:mcp` to call an MCP server through the host's network adapter |

The CLI defaults to `supervised` permissions. See [settings](settings.md), [connectors](connectors.md), [editor integration](rpc.md) and the [resident server](protocol.md).
