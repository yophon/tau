# @yophon/tau-ext-checkpoint

File checkpoints for a tau agent: it keeps each file as it was before a prompt's tools change it, so everything changed since that prompt can be put back.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when the model edits files and the user should be able to undo what a prompt did. It is an extension for an `Agent` from [`@yophon/tau-kernel`](../kernel/README.md) that runs the file tools of [`@yophon/tau-tools`](../tools/README.md). Every prompt starts a checkpoint. Before `write`, `edit` or `apply_patch` first touches a file in that checkpoint, the extension stores the file's content, or the fact that it did not exist. Restoring a checkpoint writes those files back, deletes the ones that were new, and drops the later checkpoints.

Changes made through `bash`, or outside tau, are not tracked. The extension only records: listing checkpoints and restoring one are calls your host makes on the backend (`list()` and `restore(id)`). The tau CLI already loads this extension and restores through its `/rewind` command.

## Runs on

Pure ECMAScript. It needs two implementations of the kernel's `FileSystem` interface: one over the project's files and one for the place where the copies are kept. On Node both can be a `NodeFileSystem` from [`@yophon/tau-host-node`](../host-node/README.md); in a browser, the file systems of [`@yophon/tau-host-browser`](../host-browser/README.md).

Runtime dependencies: `@yophon/tau-kernel`, `@yophon/tau-tools`.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-checkpoint
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-ext-checkpoint
```

## Usage

A scripted model overwrites `a.txt` with the `write` tool, then the host restores the checkpoint of that prompt. Both file systems are in memory, so nothing touches the disk and no API key is needed. On Node, use `NodeFileSystem` from `@yophon/tau-host-node` instead.

```ts
import { createCheckpointExtension, createFileBackupBackend } from "@yophon/tau-ext-checkpoint";
import { BrowserMemoryFileSystem } from "@yophon/tau-host-browser";
import { Agent, ExtensionRegistry } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createCodingTools } from "@yophon/tau-tools";

const [fs, store] = [new BrowserMemoryFileSystem("/project"), new BrowserMemoryFileSystem("/checkpoints")];
await fs.writeTextFile("a.txt", "one");
const backend = createFileBackupBackend({ workspace: fs, store });
const extensions = await ExtensionRegistry.load([createCheckpointExtension({ backendFor: () => backend })]);
const write = { name: "write", arguments: { path: "a.txt", content: "two" } };
const transport = scriptedTransport([{ toolCalls: [write] }, "Done."]);
const agent = new Agent({ model: { id: "scripted" }, transport, extensions, tools: createCodingTools({ fs }) });
for await (const _event of agent.prompt("Rewrite a.txt")) continue;
const [checkpoint] = await backend.list();
console.log(await fs.readTextFile("a.txt"), await backend.restore(checkpoint.id), await fs.readTextFile("a.txt"));
```

It prints `two { restored: [ '/project/a.txt' ], deleted: [] } one`: the file after the model's change, what the restore did, and the file back as it was.

## Exports

| Export | What it is |
| --- | --- |
| `createCheckpointExtension()` | The extension. Its one option, `backendFor(sessionId, workspace)`, returns the backend of a session; returning `undefined` turns checkpoints off for it |
| `createFileBackupBackend()` | The ready-made backend: one copy of each file before its first change in a checkpoint, kept in the `store` file system |
| `CheckpointBackend` | The interface of a backend (`begin`, `recordBefore`, `list`, `restore`), for one that stores checkpoints another way |
| `CheckpointInfo`, `CheckpointFile` | What `list()` returns: the checkpoint's id, the first line of its prompt, its time and the files it holds |
| `RestoreResult` | What `restore()` returns: the paths written back and the paths deleted |
| `trackedPaths()` | The files a call of `write`, `edit` or `apply_patch` is about to change |

## Documentation

- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [CLI settings](../../docs/en/cli/settings.md): the `checkpoints` setting and where the CLI keeps the copies
- [Sessions](../../docs/en/embed/sessions.md)
- [All packages](../../docs/en/reference/packages.md)
