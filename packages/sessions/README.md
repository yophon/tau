# @yophon/tau-sessions

Session repositories for tau: keep each conversation as a JSONL file, and list, create, open, delete and fork the sessions in a directory.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when a conversation has to survive a restart. [`@yophon/tau-kernel`](../kernel/README.md) defines how one session is logged (`SessionStore`, `SessionRecorder`, `restoreSession()`) and ships a store that lives in memory. This package adds the part a host needs around it: a repository that knows which sessions exist and stores each one in a file. Without it, an agent's conversation is gone when the process exits, unless you implement `SessionStore` over your own storage.

It also holds the navigation of a session tree: moving back to an earlier message to continue from there, with an optional summary of the branch that is left behind.

## Runs on

Pure ECMAScript. `JsonlSessionRepo` reads and writes through a `FileSystem`, a capability interface of the kernel, so it needs an implementation of it: `NodeFileSystem` from [`@yophon/tau-host-node`](../host-node/README.md) on Node, the OPFS file system from [`@yophon/tau-host-browser`](../host-browser/README.md) in a browser, or your own. `InMemorySessionRepo` needs none.

Runtime dependencies: `@yophon/tau-kernel`.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/sessions
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-sessions
```

## Usage

Open the most recent session in `./sessions`, or create one, and run a question in it. The model is scripted, so no API key is needed. The example also imports `@yophon/tau-host-node` for the file system.

```ts
import { NodeFileSystem } from "@yophon/tau-host-node";
import { Agent, defaultPlatform, restoreSession, SessionRecorder } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { JsonlSessionRepo } from "@yophon/tau-sessions";

const platform = defaultPlatform();
// One JSONL file per session in ./sessions. The last argument is recorded as the session's working directory.
const repo = new JsonlSessionRepo(new NodeFileSystem(), platform, "sessions", process.cwd());
const [latest] = await repo.list(); // most recently active first
const store = latest ? await repo.open(latest) : await repo.create();
const session = await SessionRecorder.open(store);
const { messages: initialMessages } = await restoreSession(store);
const transport = scriptedTransport(["Noted."]);
const agent = new Agent({ platform, model: { id: "scripted" }, transport, session, initialMessages });
for await (const _event of agent.prompt("The launch is on Friday.")) continue;
console.log(latest ? "resumed" : "created", agent.messages.filter((message) => message.role === "user").length);
```

The first run prints `created 1`. The second run finds the file, continues the same conversation and prints `resumed 2`. With `session` given, every message is appended to the file as it happens and each model request is built from that log; `initialMessages` only fills `agent.messages` until the first run has loaded the log.

## Exports

| Export | What it is |
| --- | --- |
| `JsonlSessionRepo` | A repository over a directory of JSONL files: `create()`, `open()`, `list()`, `delete()`, `fork()`, `importFile()`. Constructor: `(fs, platform, sessionsDir, cwd)` |
| `InMemorySessionRepo` | The same interface kept in memory, for tests and hosts without a file system |
| `SessionRepo` | The interface both implement, for a repository over your own storage |
| `sessionDirSlug()` | A directory name derived from a working directory, for hosts that keep one session directory per project |
| `getEntriesToFork()` | The entries a fork copies: the whole session, or the path up to a given entry |
| `createTreeNavigation()` | Navigation in the session tree for one extension registry: `navigate(agent, entryId)` moves to another entry and can summarize the branch it leaves |
| `treeNavigationOf()` | The navigation a registry has loaded, if any |
| `editTarget()` | The default rule for where a selected entry takes the conversation: a user message is reopened for editing, any other entry becomes the new end |

## Documentation

- [Sessions: storing, resuming and branching](../../docs/en/embed/sessions.md)
- [Node](../../docs/en/platforms/node.md) and [browser](../../docs/en/platforms/browser.md) file systems
- [The standard assembly](../../docs/en/embed/standard-assembly.md), which loads the tree navigation for you
- [All packages](../../docs/en/reference/packages.md)
