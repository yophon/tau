# @yophon/tau-ext-subagents

An extension that gives the model a `subagent` tool: it hands a task to a child agent with a context of its own and gets back only the result.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when a task would fill the main conversation with material that is only needed once: searching a code base, reviewing a change, trying several approaches at the same time. The model calls `subagent` with one task, with up to 8 tasks to run in parallel (4 at a time), or with a chain in which each step receives the previous step's output. With `background: true` the call returns at once and the result arrives later as a follow-up message. A second tool, `send_message`, continues a finished subagent with its whole history or steers one that is still running.

Children run in the same process as their parent. The extension does not build them itself: the host passes `createAgent`, and without it every call answers "Subagents are not available in this host." The easy way is [`@yophon/tau-assembly`](../assembly/README.md), where `createAssembly({ subagents: {} })` installs this extension and builds children that keep the parent's approvals, compaction and retries. Use this package directly when you assemble the registry yourself.

## Runs on

Pure ECMAScript: it runs wherever the kernel runs. Four agent definitions are built in (`worker`, `scout`, `planner`, `reviewer`). Definition files of your own, and saving subagents next to the session, go through `ctx.capabilities.fs`; without a file system only the built-in definitions exist and nothing is saved.

Runtime dependencies: `@yophon/tau-kernel`, `@yophon/tau-permissions` and `@yophon/tau-host-ext`.

## Install

npm has `@yophon/tau-ext-subagents@0.2.0`, which was built from older code than this repository holds; this page describes the repository. Until a newer version is published, install from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-subagents
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once a current version is on npm:

```bash
npm install @yophon/tau-ext-subagents
```

## Usage

A parent that delegates one task to the built-in `worker` agent. The model is scripted, so this runs without an API key: its first reply is the parent's tool call, its second is the child's answer, its third is the parent's report.

```ts
import { childAgents, createSubagentsExtension } from "@yophon/tau-ext-subagents";
import { Agent, type AgentOptions, defaultPlatform, ExtensionRegistry, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A scripted model: the parent delegates, the child answers, the parent reports.
const call = { name: "subagent", arguments: { agent: "worker", task: "Count the files." } };
const transport = scriptedTransport([{ toolCalls: [call] }, "There are 3 files.", "The worker found 3 files."]);
const children = childAgents();
const extensions = await ExtensionRegistry.load([createSubagentsExtension({ createAgent: children.createAgent })]);
const options: AgentOptions = { platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions };
const agent = new Agent(options);
children.attach(agent, options); // children are built from this agent and the options it was built with

for await (const event of agent.prompt("How many files are there?")) {
	if (event.type === "tool_result") console.log(`[subagent] ${toolResultText(event.result)}`);
	if (event.type === "text_delta") console.log(event.delta);
}
```

It prints the child's answer `There are 3 files.` followed by its ID `[agent id: sub-1]`, then the parent's `The worker found 3 files.` A child built this way uses the parent's model channel and tools, and the parent's tool hooks guard its calls. It runs no approval, compaction or retry extension of its own unless you pass `childExtensions` as the third argument of `attach()`.

## Exports

| Export | What it is |
| --- | --- |
| `createSubagentsExtension()` | The extension: the `subagent` and `send_message` tools, and a `/tasks` command on hosts that have commands |
| `SubagentsOptions` | `createAgent`, `toolName` (default `"subagent"`), `sendMessage`, `persist`, `isolate` (a working directory of its own for a subagent that asks for one), `directories` (where definition files are looked up), `parentOnlyTools`, `tasksCommand`, `maxTurnsPerPrompt` |
| `childAgents()` | A `createAgent` whose parent is attached later with `attach(agent, options)`, because the registry is loaded before the agent exists |
| `createChildAgent()`, `childAgentOptions()`, `parentAgentConfig()` | The steps `childAgents()` is made of, for a host that builds children its own way |
| `runSubagent()` | Runs one child without the tool, for a host feature that needs a child agent |
| `discoverAgents()`, `builtinAgents()`, `parseAgentFile()`, `AgentDefinition` | Reading agent definitions: the built-in ones, and Markdown files with front matter |
| `SubagentStartEvent`, `SubagentStopEvent` | The two events this extension defines for other extensions: `subagent_start` and `subagent_stop` |
| `SUBAGENT_TASK_CHANNEL`, `BackgroundTask` | The event bus channel that reports each background subagent when it starts and ends |
| `SUBAGENT_STOP` | The service key through which a host stops a background subagent by ID |

## Documentation

- [Subagents in the CLI](../../docs/en/cli/subagents.md): the definition file format and the four ways to delegate
- [The standard assembly](../../docs/en/embed/standard-assembly.md)
- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [All packages](../../docs/en/reference/packages.md)
