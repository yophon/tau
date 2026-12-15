# React Native

The JavaScript engine in React Native (Hermes) has no `TextDecoder`, and its built-in global `fetch` waits until the whole response has arrived before handing it to the caller, so you cannot use `defaultPlatform()`. `@yophon/tau-host-rn` provides an adapter that wraps a `fetch` you pass in, one that can stream the response, into the `Platform` the kernel needs. This page covers how to set it up and how far it has actually been verified.

**This adapter has not been verified on a device or an emulator.** The repository has no React Native project, and neither Hermes nor `expo/fetch` took part in the tests. The statements above about Hermes and the global `fetch` are the assumptions the adapter was designed on, and they are not verified in the repository either; if your React Native version differs, trust what you actually observe. See the last section of this page for details.

## Setup

The adapter is a single function, `createRnPlatform(options)`, with these options:

<!-- excerpt: packages/host-rn/src/rn.ts -->
```ts
/** Structural subset of expo/fetch — injectable for tests, no expo types. */
export type RnFetchLike = (
	url: string,
	init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: unknown },
) => Promise<PlatformResponse>;

export interface RnPlatformOptions {
	/** expo/fetch (or any fetch whose Response streams via body.getReader()). */
	fetch: RnFetchLike;
	/** True random source (e.g. expo-crypto getRandomValues). LCG fallback otherwise — ids only, not crypto. */
	getRandomValues?(bytes: Uint8Array): Uint8Array;
}
```

In an Expo project (SDK 52 or later), pass in the `fetch` exported by `expo/fetch`, then pass the resulting `platform` to both the transport and `Agent`. The following is a sketch and has not been run on a device:

```ts
import { fetch } from "expo/fetch";
import { createRnPlatform, type RnFetchLike } from "@yophon/tau-host-rn";
import { Agent } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

const platform = createRnPlatform({ fetch: fetch as unknown as RnFetchLike });
const transport = createOpenAICompatTransport({ baseUrl, apiKey, model }, platform);
const agent = new Agent({ platform, model: { id: model }, transport });
```

`baseUrl`, `apiKey`, and `model` are your own three strings: the base URL of an OpenAI-compatible service (for example `https://api.example.com/v1`), the API key, and the model name. From here on, usage is the same as in other environments: read events with `for await (const event of agent.prompt("..."))`. See [Quick start](../guide/quickstart.md).

In a project without Expo, install a `fetch` implementation that supports streamed responses yourself and pass it in. The test: the returned response has `body.getReader()`, and `read()` returns chunks before the response has fully arrived.

## What the adapter does

| `Platform` member | Implementation |
|---|---|
| `fetch` | Calls the `fetch` you passed in. Before the call, it converts the kernel's abort signal to a real `AbortSignal`, because a native `fetch` accepts no other object |
| `createUtf8Decoder` | The kernel's built-in plain ES incremental decoder (`createIncrementalUtf8Decoder`), with no dependency on `TextDecoder` |
| `randomBytes` | Uses `getRandomValues` if you pass it (for example the one from `expo-crypto`); otherwise a simple pseudo-random number generator. Random numbers are used only to generate IDs |
| `sleep` | `setTimeout`, cancellable. With it, the retry extension and the transport's stall timeout take effect |

## Things to watch for

- **Do not use the global `fetch`.** It buffers the whole response, so the model's reply appears all at once, and cancellation takes effect only after the response has fully arrived.
- **No file system or shell implementation.** `tau-host-rn` adapts only `Platform`. To let the agent read and write files, implement the kernel's `FileSystem` interface yourself and give it to the coding tools as `createCodingTools({ fs })` (the argument is a capabilities object, not the file system itself), or register only custom tools.
- **Import extensions statically.** Functions that load from a directory, such as `loadExtensionsFromDir`, live in `tau-host-node` and are not available in React Native. `import` your extension functions, call `const registry = await ExtensionRegistry.load([...])` (loading is asynchronous, so `await` it), and pass the resulting registry to `Agent` as `extensions` in `new Agent({ ..., extensions: registry })`.
- **Use only plain ES packages.** `tau-kernel`, `tau-providers`, `tau-tools`, `tau-sessions`, `tau-permissions`, and most extension packages work; see the "Runs in" column of the [package index](../reference/packages.md).
- Your bundler must handle TypeScript source, or use the packages' compiled JavaScript; the target syntax is ES2023.

## How far it is verified

What is verified all runs in Node:

- Adapter unit tests: a two-turn conversation with a tool call through a fake `fetch`, with multi-byte characters split across chunk boundaries; forwarding of the abort signal; cancelling `sleep`; both paths for random numbers.
- An end-to-end test: Node's own `fetch` is passed to the adapter in place of `expo/fetch` and calls a local HTTP server, running the set of scenarios shared by all environments (streamed question and answer, tool calls, cancellation, continuation). The results must equal those of running directly in Node.

Both are part of `npm test`, which CI runs every time.

What is not verified:

- Hermes running the kernel code.
- How `expo/fetch` streams, cancels, chunks, and encodes on iOS and Android. The tests above assume it behaves like Node's `fetch`.
- Any run on a device or an emulator.

Before you use it in a product, run the four scenarios in `test-fixtures/scenarios` on the target device. The repository has no ready-made entry point for a device, so you have to wire it up yourself: the scenarios need a scripted HTTP server, and the one in Node listens only on `127.0.0.1`, which the device cannot reach. For how to wire it up and what to change, see [Platform support](support.md#writing-an-adapter-for-a-new-environment).

## Related

- [Platform support](support.md)
- [WeChat mini-program](weapp.md)
- [Bare QuickJS](quickjs.md)
- [Custom tools](../embed/tools.md)
