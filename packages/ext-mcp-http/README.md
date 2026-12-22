# @yophon/tau-ext-mcp-http

An MCP client and extension for tau over Streamable HTTP: it connects to MCP servers by URL and registers their tools as tau tools.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it to give an agent the tools of remote MCP (Model Context Protocol) servers in a host that is not Node: a browser, React Native, a WeChat mini program, a bare QuickJS engine. It is written against the MCP specification without the official SDK, and every request goes through the `Platform` you pass, so it runs where the SDK cannot. Each tool of a server becomes a tau tool named `mcp__<server>__<tool>`.

In Node, install [`@yophon/tau-ext-mcp`](../ext-mcp/README.md) instead: it is built on this package and adds servers started as local processes (stdio) and OAuth sign-in. Most Node users never install this package directly.

## Runs on

Pure ECMAScript: it runs wherever the kernel runs. In a browser the MCP server has to allow cross-origin requests from your page. Timeouts for connecting and listing tools need `Platform.sleep`; without it they are off.

Runtime dependencies: `@yophon/tau-kernel` and `@yophon/tau-host-ext`.

## Install

npm has `@yophon/tau-ext-mcp-http@0.2.0`, which was built from older code than this repository holds; this page describes the repository. Until a newer version is published, install from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-mcp-http
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once a current version is on npm:

```bash
npm install @yophon/tau-ext-mcp-http
```

## Usage

An agent that calls the `read_file` tool of an MCP server at `http://127.0.0.1:8123/mcp`. Replace the URL and the tool name with those of your server. The model is scripted, so no API key is needed.

```ts
import { createHttpMcpExtension } from "@yophon/tau-ext-mcp-http";
import { Agent, defaultPlatform, ExtensionRegistry, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const platform = defaultPlatform();
const servers = [{ name: "files", url: "http://127.0.0.1:8123/mcp" }]; // your MCP server
const mcp = createHttpMcpExtension({ servers, platform, onStatus: (status) => console.log(status) });
const extensions = await ExtensionRegistry.load([mcp.extension], { strict: true });
await mcp.connect(); // lists each server's tools and registers them as mcp__<server>__<tool>

// A scripted model that calls one of the server's tools; use a real model channel instead.
const call = { name: "mcp__files__read_file", arguments: { path: "hello.txt" } };
const transport = scriptedTransport([{ toolCalls: [call] }, "Done."]);
const agent = new Agent({ platform, model: { id: "scripted" }, transport, extensions });
for await (const event of agent.prompt("Read hello.txt"))
	if (event.type === "tool_result") console.log(toolResultText(event.result));
```

Against the repository's test server (`node test-fixtures/mcp-http-server.mjs --dir <directory> --port 8123`) it prints the statuses `connecting` and `connected` with `toolCount: 2`, then the content of `hello.txt`. With no server at that URL, `connect()` does not throw: the status is `offline` with the error, and the tool call answers `Unknown tool`. A server that needs a token takes `headers: { Authorization: "Bearer <token>" }`.

## Exports

| Export | What it is |
| --- | --- |
| `createHttpMcpExtension()` | Returns `{ extension, connect }`. `connect()` connects every server that is not connected yet and never rejects because a server is unreachable; `session_start` calls it too |
| `HttpMcpOptions` | `servers`, `platform` (required: all HTTP goes through it), `onStatus`, `serverNotifications` (keep a stream open per server for tool list changes; off by default), `protocolNegotiation` (`"auto"` probes for MCP 2026-07-28 first; default `"legacy"`) |
| `HttpMcpServerConfig` | One server: `name`, `url`, `headers`, `timeoutMs`, `description`, `exposure` and `toolExposure` (`"direct"`, `"deferred"`, `"codemode"` or `"hidden"`), `riskFromAnnotations` |
| `HttpMcpStatus` | What `onStatus` receives: `server`, `state` (`"connecting"`, `"connected"`, `"offline"`), `toolCount`, `protocolVersion`, `error` |
| `McpClient` | The protocol client on its own, for code that talks to a server without an agent |
| `StreamableHttpTransport` | The HTTP transport of the client |
| `createMcpServers()`, `McpTransport` | The extension core with a transport factory of your own; `@yophon/tau-ext-mcp` is built on it |
| `McpError`, `McpHttpError`, `McpTimeoutError` | Error classes of the client: a JSON-RPC error from the server, an HTTP failure, a request that timed out |

## Documentation

- [Protocol support](../../docs/en/reference/protocols.md): which parts of MCP are implemented
- [Connecting external services in the CLI](../../docs/en/cli/connectors.md)
- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [Browser](../../docs/en/platforms/browser.md) and [bare QuickJS](../../docs/en/platforms/quickjs.md)
- [All packages](../../docs/en/reference/packages.md)
