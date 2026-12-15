# WeChat mini-program

A mini-program has no `fetch` and no `TextDecoder`, and network requests can only go through `wx.request`. `@yophon/tau-host-weapp` wraps `wx.request` with chunked receiving turned on into the `Platform` the kernel needs. This page covers how to set it up, what to watch for when bundling, and how far it has actually been verified.

**This adapter has not been verified in WeChat DevTools or on a device.** Neither the real `wx.request` nor the mini-program base library took part in the tests. See the last section of this page for details.

## Setup

The entry below comes from the CI smoke script: a statically imported extension, plus a function that creates an `Agent` from `wx`. CI bundles it and checks the bundle, but does not call `createChatAgent`: what actually runs is another export in the same bundle, `runWeappScenarios()`, which also goes through `createWeappPlatform` and talks to a fake `wx.request`. So this code is a sketch of the setup and has not itself been executed.

<!-- excerpt: scripts/smoke-weapp.mjs -->
```js
const clock = (api) => {
	api.registerTool({
		name: "get_time",
		description: "The device's time",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: new Date().toString() }] }),
	});
};

export async function createChatAgent(wx, config) {
	const platform = createWeappPlatform(wx);
	return new Agent({
		model: { id: config.model },
		transport: createOpenAICompatTransport(
			{ baseUrl: config.baseUrl, apiKey: config.apiKey, model: config.model },
			platform,
		),
		platform,
		extensions: await ExtensionRegistry.load([clock]),
	});
}
```

`createWeappPlatform` comes from `@yophon/tau-host-weapp`, `Agent` and `ExtensionRegistry` come from `@yophon/tau-kernel`, and `createOpenAICompatTransport` comes from `@yophon/tau-providers`. Pass `platform` to both the transport and `Agent`. `config` is a plain object you pass in, and the function reads only three of its fields: `baseUrl` (the base URL of an OpenAI-compatible service, for example `https://api.example.com/v1`; the transport appends `/chat/completions` itself), `apiKey` (the API key), and `model` (the model name).

The first argument of `createWeappPlatform(wx, options?)` is the mini-program's global `wx` object (only its `request` is used). The options are:

| Option | Purpose |
|---|---|
| `requestTimeoutMs` | Passed unchanged as the `timeout` of `wx.request`. When unset, the mini-program default applies |
| `getRandomValues(bytes)` | The source of random numbers. When omitted, a simple pseudo-random number generator is used; random numbers are used only to generate IDs |

## What the adapter does

| `Platform` member | Implementation |
|---|---|
| `fetch` | `wx.request`, always with `enableChunked: true`. Each chunk received (`onChunkReceived`) is handed to the kernel's reader |
| `createUtf8Decoder` | The kernel's built-in plain ES incremental decoder, with no dependency on `TextDecoder` |
| `randomBytes` | See the table above |
| `sleep` | `setTimeout`, cancellable. With it, the retry extension and the transport's stall timeout take effect |

When a run is cancelled, the adapter calls `RequestTask.abort()` and makes any pending read end immediately with `aborted`.

## Bundling

Mini-programs do not allow loading code at run time, so the assembly must be static:

- Import extensions with `import`, then pass them to `ExtensionRegistry.load([...])`. The functions that load extensions from a directory live in `tau-host-node` and are not available in a mini-program.
- Import only plain ES packages; see the "Runs in" column of the [package index](../reference/packages.md). `tau-host-node`, `tau-ext-mcp`, and `tau-cli` cannot go into a mini-program; to connect to MCP servers, use `@yophon/tau-ext-mcp-http`.
- Bundle the kernel, the adapter, the model protocol, and your extensions into one CommonJS file. CI uses esbuild with `format: "cjs"`, `platform: "neutral"`, and `target: "es2020"`, and checks that the bundle contains no `node:` modules, no `require("fs")`, and no `process.env`.

Save the code from "Setup" above, together with its three `import` lines, as an entry file. The same settings as a command:

```bash
npx esbuild entry.js --bundle --format=cjs --platform=neutral --target=es2020 --outfile=tau.js
```

In the repository, this command produces a `tau.js` that exports `createChatAgent`. Put it in your mini-program project, call `const { createChatAgent } = require("./tau.js")` in a page, then `const agent = await createChatAgent(wx, { baseUrl, apiKey, model })`. The second half (putting it into a mini-program project and loading it) has not been tried in DevTools.

## Things to watch for

- **Response headers are unavailable.** The responses the adapter returns have no `headers`, so features that depend on response headers are unavailable or degraded:
  - On retry, the wait time requested by the server cannot be read, so the default interval is used.
  - MCP cannot read the session ID, so servers that require a session do not work.
  - The MCP client uses `Content-Type` to tell whether a response is an event stream. When it cannot read it, it waits for the whole response before parsing, so requests answered with an event stream still get a result, but progress notifications along the way all arrive together at the end; the optional standing notification stream (a GET request) fails because its content type is not recognized.
- **The status code may be unavailable.** With chunked receiving, some base library versions do not provide the status code in `onHeadersReceived`. In that case the response is treated as 200 when the first chunk arrives. If a non-2xx status is reported only when the transfer ends, the adapter ends the read with `stream_error`, and the transport reports the text `Stream read failed: HTTP <status code> reported after streaming began`. You see this only while the transport is still reading: if the transport has already read the end marker (for example `[DONE]`) and stopped reading, the late status code goes unnoticed and the reply is treated as successful.
- **How network failures are classified.** The `fail` callback of `wx.request` becomes `network_error` in the adapter, with the text `wx.request failed: <errMsg>`. On the model reply there are three cases: a failure before any data has arrived is `network_error`, with `errorMessage` `Network request failed: wx.request failed: <errMsg>`; a failure while the response is being read is reported by the transport as `stream_error`, with `errorMessage` `Stream read failed: wx.request failed: <errMsg>`; a `fail` triggered by cancellation does not count as a failure, and the reply's `stopReason` is `aborted`.
- **Domains and API keys.** The model service's domain must be configured as an allowed request domain in the mini-program admin console. An API key bundled into a mini-program is effectively public; for a product other people use, keep the key on your own backend and have it forward the requests.
- **No file system or shell implementation.** `tau-host-weapp` adapts only `Platform`. If you need file tools, implement the kernel's `FileSystem` interface yourself.

## How far it is verified

What is verified:

- Adapter unit tests (in Node, `npm test`): with a scripted fake `wx.request`, a two-turn conversation with a tool call, cancellation, request failure, the different ways a status code can arrive, and a reader closed early.
- The smoke script `npm run smoke:weapp` (run by CI every time): bundles the entry above into one CommonJS file, confirms no Node APIs slipped in, then loads the file in bare QuickJS and runs the set of scenarios shared by all environments (streamed question and answer, tool calls, cancellation, continuation) through `createWeappPlatform` and a fake `wx.request`. The results must equal Node's, and both cancellations must reach `RequestTask.abort()`.

What is not verified:

- Chunked receiving with the real `wx.request`: chunk sizes and timing, the actual behavior of `onHeadersReceived`, and the order of callbacks after cancellation.
- The mini-program JavaScript engine (different on iOS and Android) running this bundle.
- WeChat DevTools and any device.

Before you use it in a product, run the four scenarios in `test-fixtures/scenarios` in DevTools and on the target phone. The repository has no ready-made entry point for this: `runWeappScenarios()` uses a fake `wx.request`, and you have to wire up the real environment yourself. Start a scripted HTTP server the mini-program can reach (use `scenarioRoutes()` from `http-wire.ts`; the existing `startScenarioServer()` listens only on `127.0.0.1`), then bundle `runScenarios(scenarioHost(createWeappPlatform(wx), httpWire(origin, post)))` into the mini-program, where `post` is a function that sends a plain POST with `wx.request` and returns the response text. This process has not actually been carried out either; see [Platform support](support.md#writing-an-adapter-for-a-new-environment).

## Related

- [Platform support](support.md)
- [React Native](react-native.md)
- [Bare QuickJS](quickjs.md)
- [Your first extension](../extensions/first-extension.md)
