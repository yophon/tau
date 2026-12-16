# tau

**English** · [简体中文](README.zh-CN.md)　|　[Quickstart](docs/en/guide/quickstart.md) · [Documentation](docs/en/guide/index.md) · [Examples](examples/) · [Website](https://yophon.github.io/tau/) · [Playground](https://yophon.github.io/tau/playground)

**tau is an agent kernel made to be embedded.** Plain ECMAScript with zero runtime dependencies: the same loop runs in Node.js, browsers, mobile apps and a QuickJS engine with no built-in APIs. The repository also holds a coding agent for the terminal that is built on it.

The kernel runs the loop of one prompt, schedules tools, emits events and keeps the session log. Which model, which tools and what they may touch is up to the program that embeds it; approvals, compaction, retries and subagents are extensions outside the kernel, installed when you want them.

![The tau kernel coordinates runs, events, tools and sessions; the host connects the model, platform, tools and extensions](docs/images/kernel.svg)

## A complete example

One custom tool, one agent, one prompt. The model is a scripted stand-in, so no key is needed.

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

To use your own model and add approvals and a saved session, see the [quickstart](docs/en/guide/quickstart.md).

## Documentation

| I want to | Start here |
| --- | --- |
| Understand what it is and whether it fits | [What tau is](docs/en/guide/what-is-tau.md), [choosing an entry point](docs/en/guide/entry-points.md) |
| Embed an agent in my program | [Embedding](docs/en/embed/index.md): tools, approvals, sessions, retries, cancellation, testing |
| Write an extension | [Extensions](docs/en/extensions/index.md): events, tools, background tasks, lifecycle |
| Run it in a particular environment | [Platforms](docs/en/platforms/index.md): Node, browsers, React Native, mini-programs, QuickJS |
| Use the ready-made coding agent | [CLI](docs/en/cli/index.md): install, settings, permissions, MCP, subagents |
| Look up events, error codes, packages, protocol support | [Reference](docs/en/reference/index.md) |
| Work on tau itself | [Internals](docs/en/internals/index.md): architecture, development process |

## Status

- **This is a development version.** The documentation describes the code in this repository. The `@yophon/tau-*` packages on npm are an earlier release with different interfaces, and only some of the packages were published; for now, use tau from the repository as the [quickstart](docs/en/guide/quickstart.md) shows.
- **Environments are verified to different depths.** Node 22 and 24 run the full test suite in CI; browsers and two generations of QuickJS run smoke scripts in CI; React Native and WeChat mini-programs are verified up to the adapter and the bundle, not on a device. See [platform support](docs/en/platforms/support.md).
- **Which common protocols it implements** (MCP, editor integration, skills, instruction files and others), and how far, is listed in [protocol support](docs/en/reference/protocols.md).

## A predictable order

Suppose the model asks, in one reply, to read package.json and then README.md. The kernel checks the two calls one at a time, so approval prompts never appear together; the two reads then run in parallel; and even if README.md finishes first, the results are written to the session in the order the model gave.

![Two reads are checked in order and run in parallel; the second finishes first, and the results are still written first, then second](docs/images/tool-order.svg)

## What is in the repository

| Directory | Contents |
| --- | --- |
| [`packages/kernel`](packages/kernel/) | The kernel |
| [`packages/`](docs/en/reference/packages.md) | 26 more packages: model protocols, tools, sessions, permissions, extensions, host adapters, the CLI |
| [`examples/`](examples/) | Examples you can run; the code in the documentation is taken from them |
| [`docs/`](docs/en/guide/index.md) | Documentation, English in `docs/en`, Chinese in `docs/zh` |

[Changelog](CHANGELOG.md) · [Roadmap](docs/roadmap.md) (Chinese) · [Design decisions](docs/decisions.md) (Chinese) · [MIT license](LICENSE)

tau's architecture and extension interface draw on [pi](https://github.com/earendil-works/pi) (MIT).
