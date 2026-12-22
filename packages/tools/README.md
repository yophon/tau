# @yophon/tau-tools

The coding tools of tau: `read`, `write`, `edit`, `apply_patch`, `grep`, `find`, `ls`, `bash`, `powershell` and `task_stop`, built on file system and shell interfaces that the host provides.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when the agent should work on files or run commands, as a coding assistant does. [`@yophon/tau-kernel`](../kernel/README.md) runs whatever tools you give it and ships none; this package is the ready-made set. You do not need it for an agent that only calls your own functions.

The tools do not touch the disk or start processes themselves. They call the kernel's capability interfaces (`FileSystem`, `Shell`, `BackgroundShell`, `ImageProcessor`), and you get a tool only for a capability you pass in. On Node the implementations come from [`@yophon/tau-host-node`](../host-node/README.md), in a browser from [`@yophon/tau-host-browser`](../host-browser/README.md).

An agent built with `new Agent()` runs every tool call without asking. Before you give a model `write`, `edit` or `bash`, add the approval step from [`@yophon/tau-permissions`](../permissions/README.md), or use [`@yophon/tau-assembly`](../assembly/README.md), which includes it.

## Runs on

Pure ECMAScript: it runs wherever the kernel runs. What it can do depends on the capabilities of the host: the file tools need a `FileSystem`, `bash` and `powershell` need a `Shell`, and `task_stop` needs a `BackgroundShell`.

Runtime dependencies: `@yophon/tau-kernel`.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/tools
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-tools
```

## Usage

A read-only tool set over the current directory, and one `ls` call by a scripted model. The example also imports `@yophon/tau-host-node` for the file system.

```ts
import { NodeFileSystem } from "@yophon/tau-host-node";
import { Agent, defaultPlatform, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createCodingTools } from "@yophon/tau-tools";

// The tools follow the capabilities: a file system and no shell gives the file tools and no bash.
// readOnly leaves out write, edit and apply_patch as well.
const tools = createCodingTools({ fs: new NodeFileSystem(process.cwd()) }, { readOnly: true });
console.log(tools.map((tool) => tool.name).join(" "));
// A scripted model that lists the working directory. A real model comes from @yophon/tau-providers.
const transport = scriptedTransport([{ toolCalls: [{ name: "ls", arguments: { path: "." } }] }, "Listed."]);
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, tools });
for await (const event of agent.prompt("What is in this directory?")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
```

It prints `read grep find ls`, then the entries of the current directory. Without `readOnly` the set also has `write`, `edit` and `apply_patch`; pass `shell: new NodeShell()` as well to get `bash`.

## Exports

| Export | What it is |
| --- | --- |
| `createCodingTools()` | The whole set for the capabilities you pass: `{ fs, shell, background, images, powershell }` (`background` and `powershell` need `shell`). Options: `readOnly`, `supportsImages`, `contextUsage` |
| `createReadTool()`, `createGrepTool()`, `createFindTool()`, `createLsTool()` | The tools that only read, one at a time. Each takes a `FileSystem` |
| `createWriteTool()`, `createEditTool()`, `createApplyPatchTool()` | The tools that change files. Each takes a `FileSystem` |
| `createBashTool()`, `createPowerShellTool()` | The command tools. Each takes a `Shell` and, for background commands, a `BackgroundShell` |
| `createTaskStopTool()` | Stops a background command. Takes a `BackgroundShell` |
| `createToolResultImages()` | An extension that shrinks the images in tool results before they are logged. Takes an `ImageProcessor` |
| `parsePatch()`, `applyPatch()`, `applyEdits()`, `editDiff()` | The patch and edit logic behind `apply_patch` and `edit`, for hosts that preview or apply changes themselves |
| `globMatcher()`, `globToRegExp()`, `parseGitignore()` | The path matching behind `find` and `grep` |

## Documentation

- [Custom tools](../../docs/en/embed/tools.md)
- [Approvals](../../docs/en/embed/approvals.md)
- [Node](../../docs/en/platforms/node.md) and [browser](../../docs/en/platforms/browser.md) capabilities
- [The standard assembly](../../docs/en/embed/standard-assembly.md)
- [All packages](../../docs/en/reference/packages.md)
