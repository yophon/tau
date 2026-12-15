# @yophon/tau-host-node

The Node.js side of tau: a file system, a shell, background commands and image processing that implement the kernel's capability interfaces, plus loading extensions from a directory.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when an agent running in Node should read and write files or run commands. The kernel only defines the `FileSystem` and `Shell` interfaces; this package implements them with Node's own modules. You usually hand both to `createCodingTools()` of [`@yophon/tau-tools`](../tools/README.md) and get the `read`, `edit`, `bash` and related tools back. Storing sessions as files with [`@yophon/tau-sessions`](../sessions/README.md) also goes through `NodeFileSystem`.

An agent that only talks to a model and calls your own tools does not need this package: in Node, the kernel's `defaultPlatform()` is enough.

These classes are implementations only and ask nobody for permission. `NodeFileSystem` does not confine access to its working directory, and `NodeShell` passes the whole environment of the process to commands unless you give it another one. Add approvals with [`@yophon/tau-permissions`](../permissions/README.md) before you let a model use them.

## Runs on

Node.js 22.19 or later. It uses `node:fs`, `node:child_process` and worker threads, so it cannot be bundled for a browser, React Native or a mini program.

Runtime dependencies: `@yophon/tau-kernel`, and `@silvia-odwyer/photon-node` (a WebAssembly image library used by `NodeImageProcessor`).

## Install

npm has `@yophon/tau-host-node@0.2.0`, which was built from older code than this repository holds; this page describes the repository. Until a newer version is published, install from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/host-node
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once a current version is on npm:

```bash
npm install @yophon/tau-host-node
```

## Usage

The coding tools over the real file system and shell of the current directory. The model is scripted, so this runs without an API key; it asks for the `ls` tool once and then answers.

```ts
import { NodeFileSystem, NodeShell } from "@yophon/tau-host-node";
import { Agent, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createCodingTools } from "@yophon/tau-tools";

const cwd = process.cwd();
const tools = createCodingTools({ fs: new NodeFileSystem(cwd), shell: new NodeShell(cwd) });

// A scripted model: its first reply lists the directory, its second answers.
const transport = scriptedTransport([{ toolCalls: [{ name: "ls", arguments: { path: "." } }] }, "Listed."]);
const agent = new Agent({ model: { id: "scripted" }, transport, tools });

for await (const event of agent.prompt("What is in this directory?")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
	if (event.type === "text_delta") console.log(event.delta);
}
```

It prints the entries of the current directory and then `Listed.`

## Exports

| Export | What it is |
| --- | --- |
| `NodeFileSystem` | The `FileSystem` capability. `new NodeFileSystem(cwd)` resolves relative paths against `cwd`; `moveTo(cwd)` changes it |
| `NodeShell` | The `Shell` capability. `new NodeShell(cwd, options?)`; the options choose bash or PowerShell and the environment of commands |
| `NodeBackgroundShell` | The `BackgroundShell` capability: commands that return at once and write their output to a file. With it, `bash` can run in the background and the `task_stop` tool exists |
| `NodeImageProcessor` | The `ImageProcessor` capability: converts formats models do not accept to PNG and shrinks large images |
| `convertImageToPng()` | PNG bytes of one image, or `null` when it cannot be decoded |
| `loadExtensionsFromDir()` | Loads the extension files of a directory (`.ts`, `.js`, `.mjs`, each default-exporting an extension function) for `ExtensionRegistry.load()` |
| `listExtensionFiles()`, `importExtensionFiles()` | The two steps of the function above. Call them separately when the user must agree to trust the directory first, because importing runs the files |
| `digestDirectory()` | A SHA-256 digest of the source files in a directory, to notice that a trusted directory changed |
| `bashAvailable()`, `findPowerShell()`, `shellInvocation()`, `commandEnvironment()` | Helpers that locate a shell and build the environment of a child process |

## Documentation

- [Node](../../docs/en/platforms/node.md): what each capability does, shell selection on Windows, running `.ts` files directly
- [Platform support](../../docs/en/platforms/support.md)
- [Custom tools](../../docs/en/embed/tools.md) and [approvals](../../docs/en/embed/approvals.md)
- [Sessions](../../docs/en/embed/sessions.md): session files through `NodeFileSystem`
- [All packages](../../docs/en/reference/packages.md)
