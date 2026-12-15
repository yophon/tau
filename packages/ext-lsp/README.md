# @yophon/tau-ext-lsp

Language server support for a tau agent: after the model writes or edits a file, the new errors and warnings for it reach the model, and an `lsp` tool lets the model jump to definitions, find references and read types.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it for a coding agent that should see compiler errors right after an edit, without running a build. It is an extension for an `Agent` from [`@yophon/tau-kernel`](../kernel/README.md) that edits files with the `write` and `edit` tools of [`@yophon/tau-tools`](../tools/README.md). When one of those tools changes a file that a configured server handles, the extension tells the server, waits briefly at the end of that turn for fresh diagnostics, and appends the new ones to the session as one message. Diagnostics that arrive later go with the next prompt.

You install the language servers yourself and pass their configurations; the format is the one of Claude Code's `.lsp.json`. This package starts the servers and talks to them, but it does not read configuration files. The tau CLI already loads this extension and reads `~/.tau/lsp.json` for it, so install the package yourself only when you embed the kernel.

## Runs on

The main entry is pure ECMAScript: the protocol client, the diagnostics, the `lsp` tool. It needs a `spawn` function that starts a server process, and an agent that has a `FileSystem` capability. The `./node` entry provides that function for Node, where servers run as child processes speaking over standard input and output. In a host that provides slash commands through [`@yophon/tau-host-ext`](../host-ext/README.md), the extension also registers `/lsp`, which lists the servers and their state.

Runtime dependencies: `@yophon/tau-kernel`, `@yophon/tau-tools`, and `cross-spawn` (used by `./node` only). `@yophon/tau-host-ext` is a dependency for its types only.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-lsp
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-ext-lsp
```

## Usage

Configuring the TypeScript server from the built-in catalog and loading the extension. This part runs on Node as it stands and starts no process.

```ts
import { catalogEntryFor, createLspExtension } from "@yophon/tau-ext-lsp";
import { nodeLspSpawn } from "@yophon/tau-ext-lsp/node";
import { ExtensionRegistry } from "@yophon/tau-kernel";

// The catalog has configurations of common servers. This one runs typescript-language-server from PATH.
const entry = catalogEntryFor(".ts");
if (!entry) throw new Error("No catalog entry for .ts");
const lsp = createLspExtension({ servers: { [entry.server]: entry.config }, spawn: nodeLspSpawn() });
const extensions = await ExtensionRegistry.load([lsp.extension], { strict: true });
console.log(entry.config.command, entry.config.args, [...extensions.tools.keys()]);
// Next: give `extensions` to an Agent that has the file tools and `capabilities: { fs }`.
// No server runs yet. One starts when a file it handles is first written, edited or queried.
await lsp.shutdown();
```

It prints `typescript-language-server [ '--stdio' ] [ 'lsp' ]`: the command of the configured server and the tool the extension registered. The example stops before a server starts; diagnostics from a real server need that server installed (`entry.install` holds the command) and were not part of this run.

## Exports

| Entry | Export | What it is |
| --- | --- | --- |
| `.` | `createLspExtension()` | Returns `{ extension, addServers, status, handles, hasPendingDiagnostics, shutdown, moveTo }`. Required options: `servers` and `spawn` |
| `.` | `LspExtensionOptions`, `LspExtensionHandle` | The types of the options and of the returned object |
| `.` | `LspServerConfig`, `parseLspConfig()` | One server's configuration (`command`, `args`, `extensionToLanguage`, timeouts), and validation of a parsed `.lsp.json` |
| `.` | `LSP_CATALOG`, `catalogEntryFor()` | Ready configurations of common servers with their install commands, and the entry for a file extension |
| `.` | `LspSpawn`, `LspProcess` | The function that starts a server and the process it returns, for a host that starts servers its own way |
| `.` | `createLspTool()`, `LSP_OPERATIONS` | The `lsp` tool on its own, and its operations: `goToDefinition`, `findReferences`, `hover` and six more |
| `.` | `LSP_DIAGNOSTICS_TYPE`, `LspDiagnosticsDetails` | `"lsp_diagnostics"`, the `customType` of the diagnostics message, and the type of its `details` |
| `./node` | `nodeLspSpawn()`, `findExecutable()` | Starting servers as child processes, and the lookup of a program on `PATH` |

## Documentation

- [Language servers in the CLI](../../docs/en/cli/lsp.md): the configuration format, when servers start, troubleshooting
- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [Extension lifecycle](../../docs/en/extensions/lifecycle.md): servers stop on `session_shutdown`, or when the host calls `shutdown()`
- [All packages](../../docs/en/reference/packages.md)
