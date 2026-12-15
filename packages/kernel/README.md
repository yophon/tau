# @yophon/tau-kernel

The agent loop of tau: it sends a conversation to a model, runs the tools the model calls, and repeats until the model has answered. It runs on any JavaScript engine and has no runtime dependencies.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it to put an agent inside your own program: a chat window, a coding assistant, a backend job that needs a model to call your functions. The kernel knows no model protocol and ships no tools. The model channel usually comes from [`@yophon/tau-providers`](../providers/README.md), and the tools are yours or come from [`@yophon/tau-tools`](../tools/README.md). Approvals, retries, context compaction and session files are separate packages that you add when you need them; [`@yophon/tau-assembly`](../assembly/README.md) installs the usual set in one call.

The package has three ways in, plus one for tests:

- **`@yophon/tau-kernel`** is the default `Agent`. It keeps the session log, runs extensions, schedules tools and queues messages that arrive during a run. Start here unless one of the next two fits better.
- **`@yophon/tau-kernel/loop`** is the lightweight loop, `runLoop()`. Your program stores the messages and passes the history in on every call; there is no agent object, no session log and no extensions.
- **`@yophon/tau-kernel/compose`** with **`@yophon/tau-kernel/standard`** builds an agent from parts you choose: your own loop driver, session log or tool executor. Parts you do not name stay out of your bundle.
- **`@yophon/tau-kernel/testing`** has `scriptedTransport()`, a model channel that answers from a script, so tests of a host or an extension need no API key.

## Runs on

Pure ECMAScript. Everything beyond the language (network, UTF-8 decoding, timers, random numbers) goes through the `Platform` interface. In Node and in browsers, `defaultPlatform()` builds one from the global `fetch` and `TextDecoder`. React Native and WeChat mini programs use the adapters [`@yophon/tau-host-rn`](../host-rn/README.md) and [`@yophon/tau-host-weapp`](../host-weapp/README.md); in a bare engine such as QuickJS the host writes the `Platform` itself.

Runtime dependencies: none.

## Install

npm has `@yophon/tau-kernel@0.2.0`, which is older than the code in this repository: it has only the main entry, and its interface differs from what this page describes. Until a newer version is published, install from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/kernel
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Once a current version is on npm:

```bash
npm install @yophon/tau-kernel
```

## Usage

An agent with one custom tool. The model is scripted, so this runs without an API key; to talk to a real model, replace `transport` with one from `@yophon/tau-providers`.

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

It prints the tool call, the tool's result `42`, and the answer `2 + 40 = 42.`

## Exports

| Entry | Export | What it is |
| --- | --- | --- |
| `.` | `Agent` | The agent. `agent.prompt(input)` returns an async iterable of events; `steer()`, `followUp()`, `abort()` and `resume()` control a run |
| `.` | `defaultPlatform()`, `Platform` | The `Platform` built from the global `fetch`, and the interface a host implements where there is none |
| `.` | `Tool`, `textResult()`, `errorResult()`, `toolResultText()` | A tool definition and helpers that build and read tool results |
| `.` | `ExtensionRegistry`, `Extension`, `createServiceKey()` | Loading extensions, the type of an extension, and typed keys for services that extensions share |
| `.` | `SessionRecorder`, `InMemorySessionStore`, `SessionStore`, `restoreSession()` | The session log, the in-memory store, the interface of a store, and reading a stored session back |
| `.` | `ChatTransport`, `FileSystem`, `Shell` | Interfaces: a model channel, and the capabilities that file and shell tools need |
| `.` | `TauError`, `describeError()` | The error class with a `code`, and the message of any thrown value with its innermost cause appended |
| `./loop` | `runLoop()`, `inspectHistory()` | The lightweight loop, and a check of a stored history for tool calls that still lack a result |
| `./loop/tools` | `fixedTools()` | A fixed set of tools for the lightweight loop |
| `./testing` | `scriptedTransport()`, `assistantMessage()` | A scripted model channel, and a complete assistant message built from a short description |
| `./compose` | `AgentCore`, `createSessionLog()`, `noToolExecution` | An agent built from named parts, with the interfaces of a loop driver, a session log and a tool executor |
| `./standard` | `createTurnLoop`, `batchToolExecution` | The standard loop and the standard tool executor, for a composition that keeps some of them |

## Documentation

- [What tau is](../../docs/en/guide/what-is-tau.md) and the [quick start](../../docs/en/guide/quickstart.md)
- [Choosing an entry](../../docs/en/guide/entry-points.md)
- Embedding: [custom tools](../../docs/en/embed/tools.md), [approvals](../../docs/en/embed/approvals.md), [sessions](../../docs/en/embed/sessions.md), [cancelling and steering](../../docs/en/embed/control.md), [errors](../../docs/en/embed/errors.md), [testing without an API key](../../docs/en/embed/testing.md)
- [The lightweight loop](../../docs/en/embed/loop.md) and [replacing the loop, the session log or the tool executor](../../docs/en/embed/compose.md)
- [Writing an extension](../../docs/en/extensions/first-extension.md)
- [Platform support](../../docs/en/platforms/support.md)
- Reference: [events](../../docs/en/reference/events.md), [errors](../../docs/en/reference/errors.md), [all packages](../../docs/en/reference/packages.md)
