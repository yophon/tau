# @yophon/tau-assembly

The standard assembly of tau: one call that sets up context compaction, the approval step, retries, provider events and session tree navigation for an agent, in the order they have to be loaded.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when you want an agent with the usual protections and do not want to wire the extension packages yourself. [`@yophon/tau-kernel`](../kernel/README.md) alone gives you a bare loop: no approvals, no retries, no compaction. Each of those is an extension in its own package, and some must be loaded in a particular order (compaction first, retries last, the approval step after your own extensions). `createAssembly()` knows that order.

On by default: compaction, the approval step (the `supervised` mode: low-risk calls run, everything else asks), retries, provider events and tree navigation. Each can be configured or turned off with `false`. Off unless you ask: subagents (`subagents`) and shrinking the images in tool results (`images`).

If you only need one of these, install that package instead: [`@yophon/tau-permissions`](../permissions/README.md), [`@yophon/tau-ext-retry`](../ext-retry/README.md), [`@yophon/tau-ext-compaction`](../ext-compaction/README.md), [`@yophon/tau-ext-subagents`](../ext-subagents/README.md).

## Runs on

Pure ECMAScript: it runs wherever the kernel runs. Retries wait with `Platform.sleep`, which `defaultPlatform()` provides in Node and browsers.

Runtime dependencies: `@yophon/tau-kernel`, `@yophon/tau-providers`, `@yophon/tau-tools`, `@yophon/tau-sessions`, `@yophon/tau-permissions`, `@yophon/tau-ext-compaction`, `@yophon/tau-ext-retry`, `@yophon/tau-ext-subagents`.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/assembly
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-assembly
```

## Usage

An agent with the standard extensions and one tool that needs approval. The model is scripted, so no API key is needed.

```ts
import { createAssembly } from "@yophon/tau-assembly";
import { type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const parameters = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
const execute: Tool["execute"] = async (args) => textResult(`Deleted note ${args.id}`);
const tools: Tool[] = [{ name: "delete_note", description: "Delete a note.", parameters, execute }];
// Compaction, the approval step and retries are on by default. `ask` is your approval UI.
const assembly = createAssembly({ permissions: { ask: async (request) => request.toolName === "delete_note" } });
// Your own extensions go in the list; the standard ones are placed before and after them.
const extensions = await assembly.load([], { strict: true });
const transport = scriptedTransport([{ toolCalls: [{ name: "delete_note", arguments: { id: "7" } }] }, "Deleted."]);
const agent = assembly.createAgent({ model: { id: "scripted" }, transport, tools, extensions });
for await (const event of agent.prompt("Delete note 7")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
```

It prints `Deleted note 7`: the approval step asked, `ask` answered yes, and the tool ran. Without the `ask` function nobody could answer, and the call would be refused. `createAgent()` takes the same options as `new Agent()`, plus `pricing` and `policy`.

## Exports

| Export | What it is |
| --- | --- |
| `createAssembly()` | The standard assembly for one extension registry. Options: `compaction`, `retry`, `permissions`, `providerEvents`, `navigation`, `subagents`, `images` |
| `assembly.load()` | A registry with the standard extensions around yours. `{ strict: true }` makes a failing extension reject the load; otherwise the failure is recorded in `registry.loadErrors` |
| `assembly.createAgent()` | An `Agent` over that registry, with its transport wrapped for provider events and prices, and subagents attached when enabled. A registry without this assembly's standard extensions is refused |
| `assembly.first()`, `assembly.last()` | The standard extensions to load before and after your own, for a host that builds the registry itself |
| `assembly.codingTools()` | `createCodingTools()` of `@yophon/tau-tools`, with this assembly's image processor and read budget |
| `assembly.compaction`, `assembly.retry`, `assembly.navigation`, `assembly.providerEvents` | The parts that were set up, for calling them directly (manual compaction, navigating the session tree); `undefined` when turned off |
| `planExtensions()`, `loadPlan()` | Loading extensions from a plan: entries with ids, dependencies, ordering constraints and optional entries that may fail |
| `AssemblyOptions`, `AssemblyPermissions`, `AssembledAgentOptions` | The option types |

## Documentation

- [The standard assembly](../../docs/en/embed/standard-assembly.md)
- [Approvals](../../docs/en/embed/approvals.md)
- [Retries, compaction and reading the final result](../../docs/en/embed/reliability.md)
- [Built-in extensions and their load order](../../docs/en/extensions/built-in.md)
- [Choosing an entry](../../docs/en/guide/entry-points.md)
