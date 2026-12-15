# @yophon/tau-ext-memory

An extension that gives an agent long-term memory: tools with which the model saves facts, and those facts in the system prompt of later sessions.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when an agent should remember things between sessions: how a person likes their answers, the conventions of a project. The model gets three tools, `memory_write`, `memory_edit` and `memory_read`, and decides itself what is worth saving. At the start of a session the first 200 lines or 25 KB of each memory file, whichever comes first, go into the system prompt. Memory has two layers: one about the person, always there, and optionally one about the current project, which has an index file and topic files the model reads on demand.

Where the memory is kept is the host's decision: you pass a store with three async methods, so it can be files, a database or a server. The `tau` command line already includes this extension and keeps the memory as Markdown files in the user's directory. Install it yourself when you build your own host.

## Runs on

Pure ECMAScript: it runs wherever the kernel runs. The storage comes from the host. On a host with slash commands ([`@yophon/tau-host-ext`](../host-ext/README.md)) it also registers `/remember` and `/memory`.

Runtime dependencies: `@yophon/tau-kernel` and `@yophon/tau-host-ext`.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-memory
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-ext-memory
```

## Usage

An agent whose memory is kept in a `Map`. The model is scripted, so this runs without an API key; a real model decides by itself when to call `memory_write`.

```ts
import { createMemoryExtension } from "@yophon/tau-ext-memory";
import { Agent, defaultPlatform, ExtensionRegistry } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const files = new Map<string, string>(); // your storage: files, a database, a server
const read = async (file: string) => files.get(file) ?? "";
const write = async (file: string, content: string) => void files.set(file, content);
const store = { read, write, list: async () => [] }; // list is only called when the scope has a project layer
const memory = createMemoryExtension({ store, getScope: () => ({ userFile: "USER.md" }) });
const extensions = await ExtensionRegistry.load([memory], { strict: true });
// A scripted model that saves one fact with the memory_write tool.
const call = { name: "memory_write", arguments: { target: "user", content: "Prefers short answers." } };
const transport = scriptedTransport([{ toolCalls: [call] }, "Saved."]);
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions });
for await (const _ of agent.prompt("Keep your answers short from now on."));
console.log(files.get("USER.md"));
```

It prints `- Prefers short answers.`, the content of `USER.md` after the call. The system prompt takes a snapshot of the memory at the first request of a session and keeps it until the next session starts, so what is saved now shows up in the prompt of the next session; `memory_read` returns the current state. The three tools declare themselves low risk, so the default policy of `@yophon/tau-permissions` lets them run without asking.

## Exports

| Export | What it is |
| --- | --- |
| `createMemoryExtension()` | The extension: the three tools, the memory section of the system prompt, and the two commands on hosts that have commands |
| `MemoryExtensionOptions` | `store`, and `getScope()`, which is read on every use and returns `undefined` when there is no memory here |
| `MemoryStore` | The storage a host implements: `read(file)` (returns `""` for a missing file), `write(file, content)`, `list(dir)` |
| `MemoryScope` | Which files this conversation uses: `userFile`, and optionally `project: { file, topicsDir }` |
| `fileSystemMemoryStore()` | A `MemoryStore` over a `FileSystem`, for example the `NodeFileSystem` of `@yophon/tau-host-node` |
| `MEMORY_LOAD_LIMITS` | How much of a memory file the system prompt loads: 200 lines, 25 KB |
| `memoryPromptSection()` | The memory section of the system prompt, built from the contents of the layers |

## Documentation

- [Memory in the CLI](../../docs/en/cli/memory.md): where the files are, when they take effect, the tools and the commands
- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [Approvals](../../docs/en/embed/approvals.md): how a tool's declared risk is used
- [All packages](../../docs/en/reference/packages.md)
