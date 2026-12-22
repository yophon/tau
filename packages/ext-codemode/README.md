# @yophon/tau-ext-codemode

The `codemode` tool for a tau agent: the model writes a short JavaScript program that calls other tools, the program runs in a QuickJS sandbox, and only its output goes back to the model.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when one answer takes many tool calls: batching independent calls, chaining them, or filtering a large result before the model reads it. Without it every call is a round trip to the model and every result enters the context. It is an extension for an `Agent` from [`@yophon/tau-kernel`](../kernel/README.md). A script calls tools as `await tools.<name>({ ...args })`. It has no file system, network or timers of its own, and every call it makes passes argument validation, extension handlers and approvals exactly as a direct call does.

The package has two entries. `@yophon/tau-ext-codemode/node` brings the sandbox with it and is the one to use on Node. The main entry takes a sandbox from you, for hosts that run QuickJS some other way. `codemode` is active as soon as the extension is loaded; a host that sets the active tools with `agent.setActiveTools()` includes `codemode` in the list to keep it. The tau CLI already loads this extension but leaves the tool off; there it is enabled with `--tools +codemode`, or by an MCP server whose `exposure` is `codemode`.

## Runs on

The main entry is pure ECMAScript and runs wherever the kernel does, given a sandbox. The `./node` entry needs Node: it runs each script in a QuickJS WebAssembly instance on a worker thread, at most two at once (the environment variable `TAU_CODEMODE_MAX_WORKERS` changes that), and saves output that was cut for length to a temporary file.

Runtime dependencies: `@yophon/tau-kernel`, `@yophon/tau-ext-tool-search`, and `@earendil-works/pi-codemode` (the script parser and the QuickJS sandbox).

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-codemode
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-ext-codemode
```

## Usage

A scripted model sends one `codemode` call whose script asks a `weather` tool about two cities at once. It runs on Node without an API key.

```ts
import { createNodeCodemodeExtension } from "@yophon/tau-ext-codemode/node";
import { Agent, ExtensionRegistry, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const parameters = { type: "object", properties: { city: { type: "string" } } };
const execute: Tool["execute"] = async (args) => textResult(`${args.city}: sunny`);
const weather: Tool = { name: "weather", description: "Weather of a city.", parameters, execute };
// The script a model would write: two tool calls in one reply. Only what the script returns comes back.
const code = 'return (await Promise.all(["Oslo", "Rome"].map((city) => tools.weather({ city })))).join("; ");';
const transport = scriptedTransport([{ toolCalls: [{ name: "codemode", arguments: { code } }] }, "Both are sunny."]);
const extensions = await ExtensionRegistry.load([createNodeCodemodeExtension()], { strict: true });
const agent = new Agent({ model: { id: "scripted" }, transport, extensions, tools: [weather] });
for await (const event of agent.prompt("Weather in Oslo and Rome?")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
```

It prints the one result the model receives: `Script completed`, a `Wall time` line, and under `Output:` the text `Oslo: sunny; Rome: sunny`.

## Exports

| Entry | Export | What it is |
| --- | --- | --- |
| `./node` | `createNodeCodemodeExtension()` | The extension with the Node sandbox built in. Options: `getMode`, `getInlineBudget` |
| `./node` | `nodeCodemodeSandbox`, `maxCodemodeWorkers()` | The worker-thread sandbox on its own, and the number of scripts it runs at once |
| `./node` | everything of `.` | The `./node` entry exports the main entry too, so one import is enough |
| `.` | `createCodemodeExtension()` | The extension with a `sandbox` that you provide. Further options: `getMode`, `getInlineBudget`, `saveFullOutput` |
| `.` | `CodemodeSandboxFactory`, `CodemodeSandboxInstance` | The interface of a sandbox: `create()` returns an instance that executes one script |
| `.` | `CodemodeExtensionOptions`, `CodemodeMode` | The option types. Mode `"on"` (the default) keeps other tools declared to the model; `"only"` leaves the tools the model would call directly out of the request and lists them in the `codemode` description |
| `.` | `createCodemodeTool()`, `executeCodemode()` | The tool on its own, and running one script, for a host that registers tools itself |
| `.` | `CodemodeToolDetails`, `CodemodeNestedCall` | The `details` of a `codemode` result: the calls the script made, with status and duration, for a host that shows them |

## Documentation

- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [Registering tools and commands](../../docs/en/extensions/tools-and-commands.md): the `exposure` field, which decides whether scripts can call a tool
- [Connectors](../../docs/en/cli/connectors.md): MCP servers whose tools are called from scripts
- [CLI settings](../../docs/en/cli/settings.md): `codemode.mode` and `codemode.inlineBudget`
- [All packages](../../docs/en/reference/packages.md)
