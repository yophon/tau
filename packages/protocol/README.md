# @yophon/tau-protocol

The client side of `tau/1`, the protocol between a running tau and its clients: the message types, a JSON-RPC peer, transports for standard streams, sockets and WebSocket, and the typed client `TauClient`.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it to write your own client for sessions that the tau CLI serves: a desktop window, a chat bot, an editor plugin. `tau serve` holds the sessions; a client starts or joins one, sends messages, receives the reply as notifications while it streams, and answers approval requests. Several clients can be on the same session at once. tau's terminal interface and its web client are built on this package.

You do not need it to embed an agent in your own program. That is [`@yophon/tau-kernel`](../kernel/README.md), which runs in your process and has no protocol in between. This package contains no server either: the server is part of [`@yophon/tau-cli`](../cli/README.md).

## Runs on

Pure ECMAScript: Node, browsers and any other JavaScript engine. The transports take the stream or socket from you (`createWebSocketTransport()` accepts the browser's `WebSocket` or `ws` on Node), so the package itself touches no host API.

Runtime dependencies: none.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/protocol
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-protocol
```

## Usage

A client that starts `tau serve` as a child process, opens a session and prints the reply while it streams. The server uses the model that tau is configured with (environment variables or `~/.tau/models.json`), so configure one first.

```ts
import { spawn } from "node:child_process";
import { createLineTransport, TauClient } from "@yophon/tau-protocol";

// `tau serve` speaks tau/1 on standard input and output, one JSON message per line.
// Run as: node client.ts <tau clone>/packages/cli/src/main.ts
const server = spawn(process.execPath, [process.argv[2], "serve"], { stdio: ["pipe", "pipe", "inherit"] });
const transport = createLineTransport({ write: (line) => server.stdin.write(line) });
server.stdout.setEncoding("utf8").on("data", (chunk: string) => transport.feed(chunk));

const client = new TauClient(transport, { name: "my-client" });
await client.initialize();
client.on("item/agentMessage/delta", ({ delta }) => process.stdout.write(delta));
client.on("turn/completed", () => server.stdin.end()); // closing its input stops the server
const { thread } = await client.startThread({ ephemeral: true });
await client.startTurn(thread.id, "Say hello in one sentence.");
```

A tool call that needs approval reaches the client as an `item/tool/requestApproval` request, and a dialog as `ui/request`; answer them with `client.handle()`.

## Exports

| Export | What it is |
| --- | --- |
| `TauClient` | The typed client: `initialize()`, `startThread()`, `resumeThread()`, `listThreads()`, `readThread()`, `startTurn()`, `steer()`, `interrupt()`; `call()` for any other method, `on()` for notifications, `handle()` for the server's requests |
| `createLineTransport()` | A transport over a text stream, one JSON message per line: standard input and output, or a local socket |
| `createWebSocketTransport()` | A transport over an open WebSocket, one JSON message per frame |
| `createMemoryTransportPair()` | Two connected ends in one process, for tests and for a client that lives in the server's process |
| `MessageTransport` | The interface of a transport, to write your own |
| `JsonRpcPeer`, `JsonRpcError`, `ERROR_CODES` | A JSON-RPC 2.0 peer that sends and answers requests in both directions, its error class and the error codes |
| `PROTOCOL_VERSION` | The string `"tau/1"` |
| `ClientRequests`, `ServerNotifications`, `ServerRequests` | The protocol as types: each method with its parameters and result, each notification with its payload |
| `ThreadInfo`, `Item`, `UserInput`, `JoinResult` | The data that travels in messages: a session, an item of the conversation, user input, the result of joining a session |

## Documentation

- [The resident server and the `tau/1` protocol](../../docs/en/cli/daemon.md): how to run the server, and the protocol reference
- [Driving tau from a program](../../docs/en/cli/automation.md): the other ways to drive the CLI, for when a full client is more than you need
- [Protocols and specifications tau supports](../../docs/en/reference/protocols.md)
- [All packages](../../docs/en/reference/packages.md)
