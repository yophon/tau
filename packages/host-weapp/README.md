# @yophon/tau-host-weapp

The WeChat mini program adapter of tau: it wraps `wx.request` in chunked mode into the `Platform` the kernel needs.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it to run a tau agent inside a WeChat mini program. A mini program has no `fetch` and no `TextDecoder`, so the kernel's `defaultPlatform()` cannot be used there; network requests can only go through `wx.request`. This adapter turns the chunks `wx.request` delivers into the stream the kernel reads, decodes UTF-8 with the kernel's own decoder, cancels through `RequestTask.abort()`, and supplies timers and random bytes.

It adapts the `Platform` and nothing else: no file system, no shell. A mini program cannot load code at run time, so extensions have to be imported statically and bundled with the kernel into one file. The adapter cannot read response headers, so features that depend on them do not work: a retry does not see the waiting time a server asks for, and an MCP connection does not see its session id.

**This adapter has not been verified in WeChat DevTools or on a phone.** Its tests run in Node against a scripted fake `wx.request`, and the repository's smoke script runs the bundled code on a bare QuickJS engine with the same fake. The real `wx.request` and the mini program base library take no part. Run your own checks in DevTools and on the target phones before you ship.

## Runs on

WeChat mini programs whose base library supports `enableChunked` of `wx.request`. The domain of the model service must be on the mini program's list of allowed request domains.

Runtime dependencies: `@yophon/tau-kernel`.

## Install

npm has `@yophon/tau-host-weapp@0.2.0`, which was built from older code than this repository holds; this page describes the repository. Until a newer version is published, install from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/host-weapp
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once a current version is on npm:

```bash
npm install @yophon/tau-host-weapp
```

## Usage

A function that builds an agent for an OpenAI-compatible endpoint; it follows the entry the repository's smoke script bundles. This wiring was run in Node, with a stand-in for `wx.request` and a local test server as the model; it was not run in a mini program.

```ts
import { createWeappPlatform, type WeappApi } from "@yophon/tau-host-weapp";
import { Agent } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

// `wx` is the mini program's global object; the adapter uses only `wx.request`.
export function createChatAgent(wx: WeappApi, config: { baseUrl: string; apiKey?: string; model: string }): Agent {
	// The same platform goes to the model channel and to the agent.
	const platform = createWeappPlatform(wx);
	const transport = createOpenAICompatTransport(config, platform);
	return new Agent({ platform, model: { id: config.model }, transport });
}
```

Read the reply with `for await (const event of agent.prompt(text))`, as in [`@yophon/tau-kernel`](../kernel/README.md). An API key bundled into a mini program is public; a product for other people should keep the key on its own backend and forward the requests.

## Exports

| Export | What it is |
| --- | --- |
| `createWeappPlatform()` | `createWeappPlatform(wx, options?)` builds the `Platform` |
| `WeappPlatformOptions` | The options: `requestTimeoutMs` is passed to `wx.request` as `timeout`; `getRandomValues` is a random source. Without it a simple pseudo-random generator is used, which is enough for ids and nothing else |
| `WeappApi`, `WeappRequestOptions`, `WeappRequestTask` | The part of `wx` the adapter uses, written out as types. A test can implement them to fake `wx.request` |

## Documentation

- [WeChat mini program](../../docs/en/platforms/weapp.md): wiring, bundling, what to watch for, what has and has not been verified
- [Platform support](../../docs/en/platforms/support.md)
- [Writing an extension](../../docs/en/extensions/first-extension.md)
- [All packages](../../docs/en/reference/packages.md): which packages are pure ECMAScript and can go into the bundle
