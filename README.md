# tau

**English** · [简体中文](README.zh-CN.md)　|　[Quickstart](docs/en/guide/quickstart.md) · [Documentation](docs/en/guide/index.md) · [Examples](examples/) · [Website](https://yophon.github.io/tau/) · [Try it in the browser](https://yophon.github.io/tau/playground)

![Four traits of tau: it starts at 8 KB with no dependencies; it runs anywhere JavaScript runs; the model, tools, approvals, storage and even the loop can be replaced with your own; a conversation can go back to an earlier message and branch](docs/images/tau.svg)

tau is an agent kernel you embed in your own program. Give it a model and a few functions, and it has the model call those functions, step by step, until what the user asked for is done.

Which model, which tools, what needs a person's approval and where conversations are stored are all up to your program, and you can even replace the loop itself. Conversations are kept as a [tree](docs/en/embed/sessions.md): go back to any message and ask again, and the original branch is still there.

## Try it

No key needed: the model here answers from a script.

<!-- snippet: examples/embed/bare-agent.ts#bare-agent -->
```ts
import { Agent, defaultPlatform, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const add: Tool = {
	name: "add",
	description: "Add two numbers.",
	parameters: {
		type: "object",
		properties: { a: { type: "number" }, b: { type: "number" } },
		required: ["a", "b"],
	},
	execute: async (args) => textResult(String(Number(args.a) + Number(args.b))),
};

// A scripted model: its first reply calls the tool, its second answers with the result in hand.
const transport = scriptedTransport([{ toolCalls: [{ name: "add", arguments: { a: 2, b: 40 } }] }, "2 + 40 = 42."]);
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, tools: [add] });

for await (const event of agent.prompt("What is 2 + 40?")) {
	if (event.type === "tool_start")
		console.log(`[tool] ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
	if (event.type === "tool_result") console.log(`[tool result] ${toolResultText(event.result)}`);
	if (event.type === "text_delta") process.stdout.write(event.delta);
}
console.log();
```

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
node examples/embed/bare-agent.ts
```

```text
[tool] add({"a":2,"b":40})
[tool result] 42
2 + 40 = 42.
```

To connect a real model, add approvals and save sessions, see the [quickstart](docs/en/guide/quickstart.md).

## Architecture

![The architecture of tau: your program calls prompt() and reads events; extensions attach to the hooks of the kernel; the kernel loop turns the session log into a context, asks the model, runs tools and writes the results back; below are four interfaces, SessionStore, ChatTransport, Tool and Platform, with the implementations provided for them](docs/images/architecture.svg)

The kernel never touches the network, files or a model protocol itself. They all come in through the four interfaces at the bottom, so changing the environment or the model service does not change the kernel. Approvals, compaction and the like are extensions on the kernel's hooks, written against the same interface as your own.

The [architecture document](docs/en/internals/architecture.md) covers each layer.

## Not installed means not there

The kernel takes care of the loop, tool calls and the record of the conversation. Everything else is a package you add when you need it. Leaving some of them out has consequences worth knowing first:

| You want | Install | Without it |
| --- | --- | --- |
| To be asked before risky actions | [`tau-permissions`](packages/permissions/) | Whatever the model calls runs, and nobody is asked |
| Retries and a fallback model | [`tau-ext-retry`](packages/ext-retry/) | One failed request ends the prompt |
| Long conversations summarized | [`tau-ext-compaction`](packages/ext-compaction/) | Requests fail once the model's context window is full |
| JSON that matches a schema instead of text | [`tau-ext-output`](packages/ext-output/) | You parse the model's text, and nobody asks it to fix a wrong answer |
| Conversations that survive a restart | [`tau-sessions`](packages/sessions/) | They live in memory only |

[`tau-assembly`](packages/assembly/) sets up approvals, retries and compaction in one call; subagents are an option you turn on. To reach a model, use [`tau-providers`](packages/providers/): OpenAI-compatible APIs, OpenAI Responses, Anthropic and Gemini. MCP, long-term memory, language servers and the rest are in the [package index](docs/en/reference/packages.md).

## Where to start

| Your case | Use | Bundled (gzip) |
| --- | --- | --- |
| Not sure | `Agent`, with sessions and tool scheduling; about 34 KB with extensions | about 25 KB |
| You store the messages and only want the loop | [`runLoop()`](docs/en/embed/loop.md) | about 8 KB, 12 KB with tools |
| You want to replace the kernel's own parts | [`AgentCore`](docs/en/embed/compose.md) | depends on the parts |

## Is it ready?

It is still in development and interfaces will change. The `@yophon/tau-*` packages on npm are code from July 2026 and do not match this documentation, so [use it from the repository](docs/en/guide/quickstart.md).

Every push runs the full test suite on Node 22 and 24, and a fixed set of scenarios in Chrome and in an old and a current QuickJS. For React Native and WeChat mini-programs only the adapters and the bundle have been tested, never on a real device. See [platform support](docs/en/platforms/support.md).

## There is also a coding agent

The `tau` command is a terminal coding agent built on this kernel. It reads and writes files and runs commands, asks before it acts, and supports MCP, subagents and editor integration. From a clone, run `npm run tau -- --help`; setup is in the [CLI documentation](docs/en/cli/index.md).

## Read on

- Put it in your program: [Embedding](docs/en/embed/index.md)
- Change how the agent behaves: [Extensions](docs/en/extensions/index.md)
- Look up events, error codes and protocol support: [Reference](docs/en/reference/index.md)
- Work on tau itself: [Internals](docs/en/internals/index.md), and in Chinese the [roadmap](docs/roadmap.md) and [design decisions](docs/decisions.md); [changelog](CHANGELOG.md)

[MIT license](LICENSE). The architecture and extension interface draw on [pi](https://github.com/earendil-works/pi) (MIT).
