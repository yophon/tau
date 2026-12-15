# Platform support

The tau kernel uses only the ECMAScript language itself. Everything beyond the language standard (networking, decoding, random numbers, timers) comes from the host through an interface called `Platform`. So the kernel does not depend on a particular runtime: if the engine supports the language features the kernel uses (the source is written against ES2023; older engines need the syntax lowered and a few built-in methods polyfilled, see [Bare QuickJS](quickjs.md)), it runs once you connect a `Platform`. Environments differ in where the `Platform` comes from and in how far each one has been verified. This page gives the support table and explains how to write an adapter for a new environment.

In Node and the browser you do not need an adapter: the kernel's built-in `defaultPlatform()` uses the global `fetch`. Connecting it takes two lines. Get a platform, then hand it to the transport (the function that sends a request to the model):

<!-- excerpt: examples/embed/main.ts -->
```ts
const platform = defaultPlatform();
const transport = createOpenAICompatTransport({ baseUrl, apiKey, model }, platform);
```

`defaultPlatform` comes from `@yophon/tau-kernel`, and `createOpenAICompatTransport` comes from `@yophon/tau-providers`. `baseUrl` is the base URL of an OpenAI-compatible service (for example `https://api.example.com/v1`; the transport appends `/chat/completions` itself), `apiKey` is the API key (you can leave it out if the service does not require one), and `model` is the model name. Pass the resulting `transport` to `new Agent({ model: { id: model }, transport })`. These two lines are the same in Node and the browser; the example file they come from is a Node program.

## Support table

"Verified to" has three levels. **Full test suite** means continuous integration (CI) runs the complete test suite in that environment. **Smoke script** means CI runs a fixed set of scenarios in that environment's real engine. **Adapter only** means the adapter and the bundle were tested in a different engine, and the target environment itself was not involved.

| Runtime | Does the kernel run? | Platform adapter | Verified to | Known limitations |
|---|---|---|---|---|
| Node 22 (22.19 or later) | Yes | `defaultPlatform()`; files and shell from `tau-host-node` | Full test suite: CI runs `npm run check` and `npm test` on Ubuntu and Windows | None |
| Node 24 | Yes | Same as above | Full test suite: CI runs it on Ubuntu | None |
| Modern browsers | Yes | `defaultPlatform()`; files from `tau-host-browser` | Smoke script: CI runs it in headless Chrome. Other browsers are not verified | Direct requests to the model service are usually blocked by the cross-origin policy; no shell |
| Bare QuickJS | Yes | None provided; the host writes its own `Platform` | Smoke script: CI runs it in QuickJS without `fetch`, timers, or `TextDecoder` (the engine is real; it runs as a WebAssembly build inside Node) | The host must drive the engine's job queue; without `sleep` there are no retries or timeouts |
| Older QuickJS (the 2021 engine, the generation flutter_js uses) | Yes, after loading polyfills and lowering the bundle target to ES2020 | Same as above | Smoke script: CI runs a WebAssembly build of the same engine generation inside Node, not inside flutter_js | Missing a few built-in methods such as `Array.prototype.at`; without polyfills you silently get an empty reply |
| React Native | Yes | `tau-host-rn` | Adapter only: the adapter tests run in Node, using Node's `fetch` in place of `expo/fetch` to call a local HTTP server. **Not verified on a device**; the Hermes engine and `expo/fetch` were not involved | Needs a `fetch` that can stream the response; streaming, cancellation, and encoding behavior on a device are inferred |
| WeChat mini-program | Yes | `tau-host-weapp` | Adapter only: the bundle ran the smoke script in bare QuickJS with a fake `wx.request`. **Not verified on a device**; the real `wx.request` and the mini-program base library were not involved | Cannot load code dynamically; response headers are unavailable; the status code of a streamed response may be unavailable, in which case it is treated as 200 at first, and a non-2xx status reported only at the end of the transfer makes the read end with an error |

Every environment runs the same set of scenarios: streamed question and answer, tool calls, cancelling mid-run, and continuing the previous conversation, each run once with the lightweight loop and once with `Agent`. The results must equal Node's item by item. To reproduce locally:

```bash
npm test                       # full suite, includes the React Native adapter tests
npm run smoke:quickjs          # bare QuickJS
npm run smoke:quickjs:legacy   # 2021-era QuickJS with polyfills
npm run smoke:weapp            # mini-program bundle on QuickJS with a fake wx.request
BROWSER_BIN=/path/to/chrome npm run smoke:browser:runtime
```

## The `Platform` interface

These four members are everything the host must provide, and `sleep` is optional:

<!-- excerpt: packages/kernel/src/platform.ts -->
```ts
export interface Platform {
	fetch: PlatformFetch;
	createUtf8Decoder(): Utf8Decoder;
	/** Fill-quality randomness for ids (uuidv7). Not for cryptographic use. */
	randomBytes(length: number): Uint8Array;
	/**
	 * Interruptible delay; rejects with a TauError("aborted") when the signal
	 * fires. Optional: when absent, automatic retry and stall timeouts are
	 * disabled — bare-engine hosts pay nothing for features they cannot back.
	 */
	sleep?(ms: number, signal?: TauAbortSignal): Promise<void>;
}
```

| Member | Requirements |
|---|---|
| `fetch(url, init?)` | Returns a Promise. `init` and each of its four fields `method`, `headers`, `body` (a string), and `signal` may be absent. The resolved response must have `ok`, `status`, a `text()` that returns a Promise, and `body`: an object with `getReader()`, or `null` when there is no body. The reader has two methods, and you must implement both: `read()` returns a Promise that resolves to `{ done, value? }`, where `value` is a `Uint8Array`; `cancel(reason?)` is called when the caller stops reading, and must stop the underlying transfer. The response must be readable while it is still arriving, or there is no streaming output. The response's `headers` may be omitted; when you cannot provide them, features that depend on response headers (the retry delay requested by the server, the MCP session ID) are unavailable |
| `createUtf8Decoder()` | Returns an incremental decoder with `decode(chunk)` and `flush()`. It must handle a multi-byte character split across two chunks. In an environment without `TextDecoder`, use the kernel's exported `createIncrementalUtf8Decoder` |
| `randomBytes(length)` | Used only to generate IDs, not for cryptography. A simple pseudo-random number generator is fine when there is no source of randomness |
| `sleep(ms, signal)` | A cancellable wait. When the signal fires, it must reject with `TauError("aborted")`. When it is not provided, the retry extension does not retry, the transport's stall timeout is off, MCP requests have no timeout, and `toolScheduling.timeoutMs` is rejected |

The exact types of the request and the reader:

<!-- excerpt: packages/kernel/src/platform.ts -->
```ts
export interface PlatformRequestInit {
	method?: string;
	headers?: Record<string, string>;
	body?: string;
	signal?: TauAbortSignal;
}

export interface PlatformBodyReader {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
	cancel(reason?: unknown): unknown;
}
```

A `Platform` you write yourself must be passed to both `Agent` and the transport: `new Agent({ platform, model, transport })` and `createOpenAICompatTransport(config, platform)`. With `defaultPlatform()` you can omit `platform` on `Agent` (it gets the default platform itself), but you still pass it explicitly to the transport factory.

## Writing an adapter for a new environment

1. Implement `fetch` with the environment's network API. If the environment calls you back once for each chunk of data it receives, turn that into `read()` with a queue of chunks and a queue of pending reads. You can adapt the [implementation](../../../packages/host-weapp/src/weapp.ts) in `tau-host-weapp`.
2. Pick ready-made implementations of `createUtf8Decoder` and `randomBytes` from the table above.
3. If the environment has timers, implement `sleep`.
4. Handle the abort signal; see the next section.
5. Verify with the scenarios in `test-fixtures/scenarios`. The summary must equal Node's.

Here is step 5, using the React Native adapter tests as an example:

<!-- excerpt: packages/host-rn/test/rn-e2e.test.ts -->
```ts
const post = async (url: string, body: string) => (await fetch(url, { method: "POST", body })).text();
const platform = createRnPlatform({ fetch: globalThis.fetch as unknown as RnFetchLike });
const actual = await runScenarios(scenarioHost(platform, httpWire(server.origin, post)));
assert.deepEqual(actual, await runScenarios(memoryHost()));
```

- `runScenarios` (`test-fixtures/scenarios/scenarios.ts`) runs the four scenarios and returns a summary without timestamps or IDs.
- `scenarioHost(platform, wire)` (`wire.ts`) connects the `platform` under test to a scripted model. `httpWire(origin, post)` goes over real HTTP to a server that `startScenarioServer()` (`http-wire.ts`) starts in Node; `post` is this environment's function for sending a plain POST request, used only to register scripts and query request counts.
- `runScenarios(memoryHost())` is the reference summary from Node. The two must be exactly equal.

These files are plain ES, so you can bundle them into the target environment. The repository has no ready-made entry point for running on a device: `startScenarioServer()` listens only on `127.0.0.1`, so to run on a device you have to start a server the device can reach yourself, using `scenarioRoutes()`, and bundle the code above into your app.

## Bridging the abort signal

The `signal` the kernel passes to `fetch` is guaranteed to have only the members `aborted`, `reason`, `addEventListener("abort", …)`, and `removeEventListener`. It is not necessarily a real `AbortSignal` (a bare engine has no `AbortController`, so the kernel uses its own `AbortHandle`). A native `fetch` rejects such an object, so the adapter has to forward it to the environment's own cancellation mechanism. This is what `defaultPlatform()` does:

<!-- excerpt: packages/kernel/src/platform.ts -->
```ts
const bridgeSignal = (signal: TauAbortSignal | undefined): TauAbortSignal | undefined => {
	if (!signal || !GlobalAbortController) return signal;
	if (GlobalAbortSignal && signal instanceof GlobalAbortSignal) return signal;
	const controller = new GlobalAbortController();
	if (signal.aborted) controller.abort(signal.reason);
	else signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
	return controller.signal;
};
```

In an environment without `AbortController`, work the other way round: listen to this signal, and when it fires, call the environment's own abort method (`RequestTask.abort()` in a mini-program) and make any pending `read()` end with an error. After cancellation, `fetch` and `read()` must reject promptly. If they do not, a cancelled run ends only when the transport's stall timeout fires (by default, 120 seconds without data, and it requires `sleep`); if the platform has no `sleep`, the run hangs forever.

The simplest way for the host to cancel a run is to call `agent.abort()`. You can also pass a signal with the prompt: `agent.prompt(input, signal)` accepts a real `AbortSignal`. In an environment without `AbortController`, use the kernel's `AbortHandle`: create `const handle = new AbortHandle()`, pass in `handle.signal`, and call `handle.abort()` when you want to cancel. See [Cancelling and steering](../embed/control.md).

## Related

- [Node](node.md)
- [Browser](browser.md)
- [React Native](react-native.md)
- [WeChat mini-program](weapp.md)
- [Bare QuickJS](quickjs.md)
