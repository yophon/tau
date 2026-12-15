# @yophon/tau-ext-mcp

The MCP extension for Node hosts: it starts MCP servers as local processes or reaches them over HTTP, and registers their tools as tau tools.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it in a Node program to give an agent the tools of MCP (Model Context Protocol) servers. A server configured with `command` runs as a child process and talks over stdio; one configured with `url` is reached over Streamable HTTP, with OAuth sign-in when the server asks for it. Each tool becomes a tau tool named `mcp__<server>__<tool>`. Servers that offer resources and prompts are covered too: resources through three extra tools, prompts as slash commands on hosts that have commands.

It is built on [`@yophon/tau-ext-mcp-http`](../ext-mcp-http/README.md), the pure ECMAScript core. Outside Node (browser, React Native, mini program, QuickJS) install that package instead. The `tau` command line already includes this extension and reads the servers from its configuration files.

## Runs on

Node only: it uses child processes, the file system and `defaultPlatform()`.

Runtime dependencies: `@yophon/tau-kernel`, `@yophon/tau-ext-mcp-http` and `cross-spawn` (starts server commands the same way on Windows and elsewhere).

## Install

npm has `@yophon/tau-ext-mcp@0.2.0`, which was built from older code than this repository holds; this page describes the repository. Until a newer version is published, install from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-mcp
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once a current version is on npm:

```bash
npm install @yophon/tau-ext-mcp
```

## Usage

An agent that calls the `echo` tool of a stdio MCP server started with `node server.mjs`. Replace the command and the tool name with those of your server. The model is scripted, so no API key is needed.

```ts
import { createMcpExtension } from "@yophon/tau-ext-mcp";
import { Agent, defaultPlatform, ExtensionRegistry, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A server with `command` runs as a child process; one with `url` is reached over HTTP.
const servers = [{ name: "demo", command: "node", args: ["server.mjs"] }];
const extensions = await ExtensionRegistry.load([createMcpExtension({ servers })], { strict: true });
// A scripted model that calls the server's `echo` tool; use a real model channel instead.
const call = { name: "mcp__demo__echo", arguments: { text: "hello" } };
const transport = scriptedTransport([{ toolCalls: [call] }, "Done."]);
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions });

await extensions.notifySessionStart("startup", agent.extensionContext()); // servers start connecting here
for await (const event of agent.prompt("Say hello through the server"))
	if (event.type === "tool_result") console.log(toolResultText(event.result));
await extensions.close(); // stops the child processes
```

With the repository's test server (`packages/ext-mcp/test/mock-mcp-server.mjs`, copied as `server.mjs`) it prints `mcp:hello`. Two calls are easy to forget. Servers connect when the host fires `session_start`, so without `notifySessionStart()` no server tool exists. Without `close()` the server processes keep running and the program does not exit.

## Exports

| Export | What it is |
| --- | --- |
| `createMcpExtension()` | Returns the extension. Servers connect in the background and in parallel at `session_start`; the first prompt waits for servers whose tools are declared to the model |
| `McpExtensionOptions` | `servers`, `onStatus`, `startupWaitMs` (how long the first prompt waits, default 10000), `cwd` (the working directory told to servers), `elicit` (answers a server's questions to the user), `protocolNegotiation` (`"auto"` by default, `"legacy"` for the initialize handshake only), and switches for `resourceTools`, `images`, `promptCommands`, `resourceMentions`, `waitTool` |
| `McpServerConfig` | One server: `name` with either `command`, `args`, `cwd`, `env`, `inheritEnv` or `url`, `headers`, `auth`; plus `timeoutMs`, `description`, `exposure`, `toolExposure`, `toolRisk`, `riskFromAnnotations` |
| `McpServerStatus` | What `onStatus` receives: `server`, `state` (`"connecting"`, `"connected"`, `"offline"`), `toolCount`, `protocolVersion`, `error` |
| `createMcpOAuth()`, `McpOAuthFileStore` | A token provider for a server's `auth` option, and the file that stores the tokens |
| `signInMcpServer()`, `probeOAuthChallenge()` | The browser sign-in flow for a server, and a check of whether a server asks for sign-in |
| `elicitWithUi()` | Asks a server's question through a host's dialogs (`ctx.ui`); call it from your `elicit` handler |
| `StdioTransport` | The stdio transport on its own, for use with `McpClient` from `@yophon/tau-ext-mcp-http` |

## Documentation

- [Connecting external services in the CLI](../../docs/en/cli/connectors.md): the configuration file, sign-in and troubleshooting
- [Protocol support](../../docs/en/reference/protocols.md): which parts of MCP are implemented
- [Extension lifecycle](../../docs/en/extensions/lifecycle.md): `session_start` and closing a registry
- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [All packages](../../docs/en/reference/packages.md)
