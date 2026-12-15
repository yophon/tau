# @yophon/tau-host-browser

File systems for tau in a web page: one that keeps files in the browser's origin private file system (OPFS), one that keeps them in memory, and a session repository over either.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when an agent runs inside a browser page and should have files to work on, or should keep its sessions across page reloads. Pass the file system to `createCodingTools()` of [`@yophon/tau-tools`](../tools/README.md) and the agent gets `read`, `write`, `edit` and the other file tools; there is no shell in a browser, so there is no `bash`.

A page that only chats with a model does not need this package. The kernel's `defaultPlatform()` already uses the browser's `fetch`. What every page has to solve by itself is cross-origin access to the model service and where the API key lives; the browser guide linked below covers both.

`BrowserMemoryFileSystem` uses no browser API, so it is also a convenient fake file system in tests that run in Node.

## Runs on

Browsers. `OpfsFileSystem` needs `navigator.storage.getDirectory`; `hasOpfsSupport()` tells whether it is there. The repository's checks run it in headless Chrome only; Firefox and Safari are not verified. `BrowserMemoryFileSystem`, `createBrowserSessionRepo()` and `normalizeBrowserPath()` are pure ECMAScript and run anywhere.

Runtime dependencies: `@yophon/tau-kernel`, `@yophon/tau-sessions`.

## Install

npm has `@yophon/tau-host-browser@0.2.0`, which was built from older code than this repository holds; this page describes the repository. Until a newer version is published, install from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/host-browser
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once a current version is on npm:

```bash
npm install @yophon/tau-host-browser
```

## Usage

An agent whose file tools work on a browser file system. The model is scripted, so this needs no API key. In Node the example takes the in-memory branch and runs as it is; the OPFS branch only runs in a browser.

```ts
import { BrowserMemoryFileSystem, hasOpfsSupport, OpfsFileSystem } from "@yophon/tau-host-browser";
import { Agent, type FileSystem } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createCodingTools } from "@yophon/tau-tools";

// OPFS where the browser has it; the in-memory file system anywhere else, Node included.
const fs: FileSystem = hasOpfsSupport() ? new OpfsFileSystem({ cwd: "/app" }) : new BrowserMemoryFileSystem("/app");

// A scripted model: its first reply writes a file, its second answers.
const write = { name: "write", arguments: { path: "hello.txt", content: "hello" } };
const transport = scriptedTransport([{ toolCalls: [write] }, "Written."]);
const agent = new Agent({ model: { id: "scripted" }, transport, tools: createCodingTools({ fs }) });

for await (const event of agent.prompt("Create hello.txt")) {
	if (event.type === "text_delta") console.log(event.delta);
}
console.log(await fs.readTextFile("/app/hello.txt"));
```

It prints `Written.` and then the content of the new file, `hello`.

## Exports

| Export | What it is |
| --- | --- |
| `OpfsFileSystem` | The `FileSystem` capability over OPFS. `new OpfsFileSystem({ cwd })`; files belong to the site's origin and survive a reload |
| `hasOpfsSupport()` | Whether this browser has `navigator.storage.getDirectory` |
| `BrowserMemoryFileSystem` | The `FileSystem` capability in memory. `new BrowserMemoryFileSystem(cwd)`; its content is gone after a reload |
| `createBrowserSessionRepo()` | A session repository that stores sessions as files through a `FileSystem`, under `/.tau/sessions` unless `rootDir` says otherwise |
| `normalizeBrowserPath()` | Resolves a path against a working directory into a normal form that starts with `/` |

## Documentation

- [Browser](../../docs/en/platforms/browser.md): wiring, cross-origin requests, API keys, bundling
- [Platform support](../../docs/en/platforms/support.md)
- [Sessions](../../docs/en/embed/sessions.md)
- [Custom tools](../../docs/en/embed/tools.md)
- [All packages](../../docs/en/reference/packages.md)
