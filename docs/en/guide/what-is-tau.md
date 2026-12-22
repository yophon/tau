# What is tau

tau is an agent kernel built for embedding. An agent is a program that sends a conversation to a large language model, runs the tool calls the model asks for, sends the results back, and repeats until the model gives a final answer. tau implements this loop as a TypeScript library with no runtime dependencies. You put it inside your own program and decide which model it uses, which tools it gets and which resources it can touch. This page explains what the kernel does and what it leaves to you, so you can judge whether it fits your needs.

Below is a complete program: one custom tool, one agent, one prompt. The model is a scripted fake that replies from a script, so you need no API key.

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

Running it prints:

```text
[tool] add({"a":2,"b":40})
[tool result] 42
2 + 40 = 42.
```

[Quick start](quickstart.md) explains this code line by line and shows how to switch to a real model.

## What the kernel does

The kernel is a single package, `@yophon/tau-kernel`. It uses only features of the ECMAScript language itself, so the same code runs in Node.js, browsers, React Native, WeChat mini-programs and a bare QuickJS engine. It does four things:

| Responsibility | What it involves |
|---|---|
| The loop of a prompt | Sends the current conversation to the model and streams the reply. If the reply contains tool calls, it runs them, adds the results to the conversation and sends another request, until the model stops calling tools. A single prompt therefore usually involves several model requests: one more after each batch of tool calls. This documentation calls one request together with the batch of tool calls it leads to a "turn" |
| Tool scheduling | When one model reply contains several calls, the kernel first checks them one by one in order (validating arguments and letting extensions decide whether to allow them), then runs them in parallel, and finally records the results in the order the model gave the calls. Cancellation and timeouts are handled here too |
| Events | There are two sets. The host (the code that creates and drives the agent) reads events one by one from `agent.prompt()`: text deltas, tool start and end, run end and so on, and uses them to update its UI. Extensions can subscribe to events during a run to rewrite input, stop tool calls, or ask for a turn to be redone after it ends |
| Session log | Every message of the conversation is appended to a log, and the content sent to the model is rebuilt from the log for every request. The log is a tree: continuing from an earlier node creates a new branch and keeps the original one |

![Four traits of tau: it starts at 8 KB with no dependencies; it runs anywhere JavaScript runs; the model, tools, approvals, storage and even the loop can be replaced with your own; a conversation can go back to an earlier message and branch](../../images/tau.svg)

## What the kernel does not do

Everything below lives outside the kernel, each in its own package. Install the ones you need; without a package you do not get its behavior.

| What the kernel does not do | Who does it |
|---|---|
| The protocol for talking to a model service | `@yophon/tau-providers`, with four protocols: OpenAI-compatible Chat Completions, OpenAI Responses, Anthropic Messages and Gemini. You can also write your own transport |
| Concrete tools | Tools you write yourself, or the ready-made file read/write, search and command tools in `@yophon/tau-tools` |
| Approval and permissions | `@yophon/tau-permissions`. Without it there is no "ask the user first" step: any call to an existing tool with valid arguments runs without asking |
| Context compaction | `@yophon/tau-ext-compaction`. Without it, requests fail once the conversation exceeds the model's context window |
| Retrying failures | `@yophon/tau-ext-retry`. Without it, when one request fails, the whole prompt ends in failure |
| Saving sessions to files | `@yophon/tau-sessions`. Without it, the session log lives only in memory |
| Subagents, MCP, long-term memory, language servers | Their own extension packages; see [Built-in extension packages](../extensions/built-in.md) |

There are two reasons to keep these outside the kernel. The first is size and environment: a web page that only runs a single question and answer does not need to carry approval and compaction code, and environments that cannot load code dynamically, such as mini-programs, import only the parts they use. The second is that each of these behaviors involves trade-offs with no default that suits every host, for example which calls count as dangerous, or how long to wait before trying again after a failure.

The kernel also has no built-in models, API keys or model lists. The host decides which service to use and where the key comes from.

## What the host provides

Apart from the language's built-in objects, everything the kernel needs comes in through four interfaces:

| Interface | What the kernel gets through it | Ready-made implementations |
|---|---|---|
| Platform (`Platform`) | Network requests, UTF-8 decoding, random bytes, and optionally timed waits | Node.js and browsers use the kernel's own `defaultPlatform()`; React Native uses `@yophon/tau-host-rn` and WeChat mini-programs use `@yophon/tau-host-weapp` |
| Transport (`ChatTransport`) | A function that receives one request and streams back text, reasoning content and tool calls | The four protocols in `@yophon/tau-providers` |
| Capabilities | File system, shell and image processing. Each one is optional; without it, the tools that depend on it are not available | Node.js uses `@yophon/tau-host-node`; browser storage uses `@yophon/tau-host-browser` |
| Session store (`SessionStore`) | A place to append log entries | In memory by default; `@yophon/tau-sessions` saves to JSONL files (a text format with one JSON record per line, new records appended at the end) |

These four go to different places. The platform is used by the kernel and by the transport: network requests and response decoding go through it. The kernel calls the transport each time it requests the model. Capabilities do not go through the kernel: the host hands the file system and shell to the tools that need them (for example, to the tool factories of `@yophon/tau-tools`), and the kernel only runs those tools. The session store is written by the kernel's session log.

When you construct an `Agent`, only two things are required: the transport, `transport`, and `model`, which says which model to request. If you leave out the platform, `defaultPlatform()` is used; capabilities and the session store are both optional. The example above does exactly this, with a scripted fake model as the transport.

## Who it is for

- **People who want to embed an agent in their own program.** You need a conversation loop that can call tools inside a desktop app, web page, server, mobile app or mini-program, and you want to control the model, tools, permissions and storage yourself. For the three ways to integrate it, see [Choosing an entry point](entry-points.md).
- **People who want a coding CLI they can modify.** The repository includes a terminal coding agent built on this kernel (`@yophon/tau-cli`). Its features are composed from extensions, so you can add or remove them to suit your needs. See [tau CLI](../cli/index.md).

## Who it is not for

- People who want a hosted service that works out of the box. tau is a library and a command-line program. It does not provide models or manage keys for you; you bring your own model service.
- Production projects that need stable interfaces now. tau is still a development version and its interfaces are still changing; see the next section.
- Projects that do not use JavaScript or TypeScript. The kernel has an implementation in that language only.
- Cases where you only want to call a model once and need no tool loop. The model service's own SDK is simpler for that.

## Status

- **Development version.** The version number in the repository is `0.2.0`. Interfaces will change, so read the [changelog](../../../CHANGELOG.md) when you upgrade.
- **The versions on npm lag behind the repository.** Only 10 of the 28 packages in the repository have been published (`tau-kernel`, `tau-cli`, `tau-ext-mcp`, `tau-ext-mcp-http`, `tau-ext-resources`, `tau-ext-subagents`, `tau-host-browser`, `tau-host-node`, `tau-host-rn`, `tau-host-weapp`, all at `0.2.0`), and they contain older code that lacks several entry points this documentation describes. The other 18 have never been published, including `tau-providers`, `tau-permissions`, `tau-sessions`, `tau-tools`, `tau-assembly`, `tau-ext-retry` and `tau-ext-compaction`. To use the interfaces in this documentation, clone the repository and use the packages from source; see [Quick start](quickstart.md#using-it-in-your-own-project) for how.
- **Each runtime is verified to a different degree.** Node.js runs the full test suite in continuous integration; browsers and QuickJS run smoke scripts with fixed scenarios; for React Native and WeChat mini-programs only the adapters and build output have been checked, and they **have not been verified on a device**. The full table is in [Platform support](../platforms/support.md).
- **You bring the model service.** tau does not provide models and has no account sign-in; you give the API key (if the service needs one) to the transport. It also has no built-in model price table or context window data; the host has to give these values to the kernel.

## Related

- [Quick start](quickstart.md)
- [Choosing an entry point](entry-points.md)
- [Platform support](../platforms/support.md)
- [Package index](../reference/packages.md)
- [Embedding](../embed/index.md)
