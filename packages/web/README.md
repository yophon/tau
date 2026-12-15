# @yophon/tau-web

tau's web client: a page that lets a phone or any other device with a browser use the sessions of a running tau. The package holds built static files and has no code entry; the tau CLI serves them.

English · [简体中文](README.zh-CN.md)

## When to use it

Most people never install this package directly. [`@yophon/tau-cli`](../cli/README.md) depends on it, and the CLI's resident server serves the page once remote access is switched on with `tau serve remote on`. On the page you can list sessions, start one, watch output while it streams, answer approvals and dialogs, send messages, stop a run, switch the model and the permission mode, and compact the context. It does not show interface components that extensions draw themselves.

Install it by itself only when you write your own server for the [`tau/1` protocol](../protocol/README.md) and want to serve this page from it. The page expects three things from the host it was loaded from: its static files, `POST /pair` to trade a pairing code for a device token, and a WebSocket at `/rpc` that speaks `tau/1`.

## Runs on

Browsers. The build targets ES2022 and Safari 16. The repository's smoke script drives the page in a headless Chromium at the size of a phone; real phones are not part of the automated checks.

Runtime dependencies: none. Preact and `@yophon/tau-protocol` are bundled into the script at build time.

## Install

This package is not on npm yet. Install it from a clone of the repository, and build it first, because a clone does not contain the built files:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && npm run build:web && cd ..
npm install ./tau/packages/web
```

When you run the CLI from the same clone, the last line is not needed: the CLI finds the package in the workspace. Once the package is published, its built files come with it:

```bash
npm install @yophon/tau-web
```

## Usage

Build the page, switch remote access on, make sure the resident server runs, and pair a device. `tau` stands for the CLI started from your clone, as its README describes.

```bash
npm run build:web               # in the tau clone: writes packages/web/dist
tau serve remote on             # saves ws://0.0.0.0:7700 as the remote address; restarts a running server
tau serve start                 # starts the resident server unless it is already running
tau serve pair --name phone     # prints a pairing code, the page's address and a QR code
```

Open the address on the device, or scan the QR code. The browser keeps a device token after pairing, so later visits need no code. Without a build, the server answers with `tau's web client is not built here`. The connection has no TLS: on a network you do not trust, reach it through a tunnel.

## Exports

The package exports no code; `package.json` is its only entry. A server finds the files by resolving `@yophon/tau-web/package.json` and reading the `dist` directory next to it. The build writes:

| File | What it is |
| --- | --- |
| `dist/index.html` | The page |
| `dist/app-<hash>.js` | The client: one script with Preact and the protocol client inside. It loads nothing else at run time |
| `dist/app-<hash>.css` | The stylesheet |
| `dist/manifest.webmanifest` | The web app manifest: name, colors, standalone display |
| `dist/icon.svg` | The icon |

## Documentation

- [The resident server and the `tau/1` protocol](../../docs/en/cli/daemon.md): remote devices, pairing, security, and the protocol reference
- [Install and first run of the CLI](../../docs/en/cli/install.md)
- [Protocols and specifications tau supports](../../docs/en/reference/protocols.md)
- [All packages](../../docs/en/reference/packages.md)
