# @yophon/tau-host-rn

The React Native adapter of tau: it wraps a streaming `fetch` that you pass in, such as `expo/fetch`, into the `Platform` the kernel needs.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it to run a tau agent inside a React Native app. The kernel's `defaultPlatform()` does not fit there: the Hermes engine has no `TextDecoder`, and React Native's global `fetch` hands a response over only after all of it has arrived, so replies would not stream and a cancellation would wait for the whole response. This adapter takes a `fetch` that streams, decodes UTF-8 with the kernel's own decoder, and supplies timers and random bytes.

It adapts the `Platform` and nothing else. There is no file system and no shell here; an agent that needs file tools gets a `FileSystem` you implement yourself, or works with your own tools only. Extensions have to be imported statically.

**This adapter has not been verified on a device or a simulator.** The repository has no React Native project. Its tests run in Node, with Node's `fetch` standing in for `expo/fetch`; Hermes and `expo/fetch` take no part in them. Run your own checks on the target devices before you ship.

## Runs on

React Native with a `fetch` whose response has `body.getReader()` and yields chunks before the response is complete. In an Expo project (SDK 52 or later) that is the `fetch` exported by `expo/fetch`; a project without Expo has to install a streaming `fetch` itself.

Runtime dependencies: `@yophon/tau-kernel`.

## Install

npm has `@yophon/tau-host-rn@0.2.0`, which was built from older code than this repository holds; this page describes the repository. Until a newer version is published, install from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/host-rn
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once a current version is on npm:

```bash
npm install @yophon/tau-host-rn
```

## Usage

A function that builds an agent for an OpenAI-compatible endpoint. This wiring was run in Node, with Node's `fetch` in place of `expo/fetch` and a local test server as the model; it was not run on a device.

```ts
import { createRnPlatform, type RnFetchLike } from "@yophon/tau-host-rn";
import { Agent } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";
import { fetch } from "expo/fetch";

export function createChatAgent(config: { baseUrl: string; apiKey?: string; model: string }): Agent {
	// The same platform goes to the model channel and to the agent.
	const platform = createRnPlatform({ fetch: fetch as unknown as RnFetchLike });
	const transport = createOpenAICompatTransport(config, platform);
	return new Agent({ platform, model: { id: config.model }, transport });
}
```

Read the reply with `for await (const event of agent.prompt(text))`, as in [`@yophon/tau-kernel`](../kernel/README.md).

## Exports

| Export | What it is |
| --- | --- |
| `createRnPlatform()` | Builds the `Platform` from `{ fetch, getRandomValues? }` |
| `RnPlatformOptions` | The options: `fetch` is required; `getRandomValues` is a random source such as the one of `expo-crypto`. Without it a simple pseudo-random generator is used, which is enough for ids and nothing else |
| `RnFetchLike` | The part of a `fetch` function the adapter uses |

## Documentation

- [React Native](../../docs/en/platforms/react-native.md): what the adapter does, what to watch for, what has and has not been verified
- [Platform support](../../docs/en/platforms/support.md)
- [Custom tools](../../docs/en/embed/tools.md)
- [All packages](../../docs/en/reference/packages.md): which packages are pure ECMAScript and can go into the bundle
