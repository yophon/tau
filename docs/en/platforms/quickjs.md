# Bare QuickJS

A "bare engine" is a JavaScript engine with only the ECMAScript language itself: no `fetch`, no timers, no `TextDecoder`, no `AbortController`, and no event loop of its own. QuickJS embedded in a native app (for example flutter_js in Flutter) is this kind of environment. The kernel does not depend on these globals, so it can run there, provided the host connects the missing pieces through `Platform`. This page covers what to connect, what to polyfill for older engines, and what the repository's smoke scripts verify.

## The minimal `Platform`

With no runtime support at all, a `Platform` can have just three members. The one below comes from the test fixture for the scenarios shared by all environments. Its `fetch` is an in-memory fake, and the other two members use the kernel's built-in decoder and a pseudo-random number generator:

<!-- excerpt: test-fixtures/scenarios/wire.ts -->
```ts
const platform: Platform = {
	fetch: memoryFetch(scripts),
	createUtf8Decoder: createIncrementalUtf8Decoder,
	randomBytes: seededRandomBytes(),
};
```

<!-- excerpt: test-fixtures/scenarios/wire.ts -->
```ts
/** Reproducible bytes for ids: a bare engine has no crypto. */
export function seededRandomBytes(seed = 42): Platform["randomBytes"] {
	let state = seed;
	return (length) => {
		const bytes = new Uint8Array(length);
		for (let i = 0; i < length; i++) {
			state = (state * 1103515245 + 12345) & 0x7fffffff;
			bytes[i] = state & 0xff;
		}
		return bytes;
	};
}
```

In the first block, `scripts` is the fixture's `new MemoryScripts()`, which holds what the fake model replies, and `memoryFetch(scripts)` is a fake `fetch` that answers from it; both are for testing only. In real use, replace `memoryFetch(scripts)` with a `fetch` connected to the host's network; see the next section. `createIncrementalUtf8Decoder` is imported from `@yophon/tau-kernel`. Pass `platform` to both the transport and `Agent`.

## What the host must bridge

| What is needed | How to connect it |
|---|---|
| Job queue | The engine does not run Promise continuations on its own. After running the entry script, the host must call the engine's "run pending jobs" API repeatedly until the queue is empty; after that, every time it delivers network data or a timer callback into the engine, it must drain the queue again |
| `fetch` | The host injects a synchronous function into the engine that starts a request, and calls a function inside the engine when data arrives. On the engine side, turn "chunks delivered by callback" into `read()` with a queue of chunks and a pending read. [`http-bridge.vm.ts`](../../../test-fixtures/quickjs/http-bridge.vm.ts) and [`http-bridge.host.mjs`](../../../test-fixtures/quickjs/http-bridge.host.mjs) in the repository are a matching pair you can adapt |
| Cancellation | When the kernel's abort signal fires, the engine side tells the host to abort the request and makes the pending `read()` end with an error. See "Bridging the abort signal" in [Platform support](support.md) |
| UTF-8 decoding | Use the kernel's exported `createIncrementalUtf8Decoder`; the host is not involved |
| Random numbers | Used only to generate IDs, so pseudo-random numbers are enough. If the host has a true random source, it can inject it |
| `sleep` (optional) | Bridge it in if the host has timers. Without it the kernel works as usual, but the retry extension does not retry, and there is no transport stall timeout and no MCP request timeout. Tool timeouts do not silently stop working: setting `toolScheduling.timeoutMs` without `sleep` throws `TauError("invalid_options")` |

The loop that drains the job queue, using the quickjs-emscripten API as an example. `runtime` and `context` are that library's engine instance and execution context, obtained like this: `const QuickJS = await getQuickJS()`, `const runtime = QuickJS.newRuntime()`, `const context = runtime.newContext()`; the entry script runs with `context.evalCode(code)`. Other hosts (such as flutter_js) have their own equivalent APIs.

<!-- excerpt: scripts/scenario-matrix.mjs -->
```js
let pumps = 0;
while (runtime.hasPendingJob()) {
	const jobResult = runtime.executePendingJobs(50);
	if (jobResult.error) {
		const error = context.dump(jobResult.error);
		jobResult.error.dispose();
		return { error: `pending job error: ${JSON.stringify(error)}` };
	}
	if (++pumps > 10_000) return { error: "event loop never drained" };
}
```

## Bundling

Bundle the entry file together with the kernel into one script that depends on no module system. The smoke scripts use esbuild with `bundle: true`, `platform: "neutral"`, and `format: "iife"`. Import only plain ES packages; import extensions statically and pass them to `ExtensionRegistry.load([...])`. That function is asynchronous: `await` its result, then pass the resulting registry as `extensions` to `new Agent({ ... })`. The host must also drain the job queue once after this.

## Older engines

The kernel is written against ES2023. QuickJS from around 2021 (the generation built into flutter_js) lacks several of the built-in methods it uses, so you need two steps:

1. Lower the syntax target to ES2020 when bundling (esbuild's `target: "es2020"`).
2. Load the polyfills before the kernel loads. [`polyfills.ts`](../../../test-fixtures/quickjs/polyfills.ts) in the repository adds these:

| Polyfilled method | Standard version |
|---|---|
| `Array.prototype.at`, `String.prototype.at` | ES2022 |
| `Object.hasOwn` | ES2022 |
| `Array.prototype.findLast`, `Array.prototype.findLastIndex` | ES2023 |
| `String.prototype.replaceAll` (string arguments only) | ES2021 |

Each one checks first whether the engine already has the method, and does not overwrite it if so. The entry file imports the polyfills first, then the real entry:

<!-- excerpt: test-fixtures/quickjs/vm-entry-legacy.ts -->
```ts
import "./polyfills.ts";
import "./vm-entry.ts";
```

Without the polyfills the results are wrong, but there is not necessarily an obvious error. The behavior observed while writing these polyfills was a silent failure: a missing method threw while the model reply was being read, that error was treated as a failed model request, so the reply was empty, the streamed text events disappeared, and the reply's `stopReason` was `error`. When a missing method is used somewhere else, the script may also fail outright or produce other wrong results. So if on an older engine you see "the request went out but no reply came back", look at that reply's `errorMessage` first, then check whether the polyfills load before the kernel.

## What the smoke scripts verify

All three scripts run in Node, the engine is the QuickJS provided by quickjs-emscripten (a WebAssembly build), and CI runs them every time.

| Command | What it covers |
|---|---|
| `npm run smoke:quickjs` | In QuickJS with no runtime globals at all: a two-turn conversation with one tool call (with multi-byte characters split across chunk boundaries), the long-term memory extension, `tool_search` ranking, the compaction extension, retry after a stream interruption (`sleep` is a fake injected by the test that only records how long to wait and does not actually wait, so the timer bridge is not verified), a custom composition without the standard loop, and the set of scenarios shared by all environments (streamed question and answer, tool calls, cancellation, continuation), whose results must equal Node's |
| `npm run smoke:quickjs:legacy` | Switches to the 2021-generation engine: first confirms that the engine really lacks the ES2022 and ES2023 methods in the table above; confirms that without the polyfills the two-turn conversation does not produce the expected result (any single mismatch counts, without distinguishing how it goes wrong); then confirms that with the polyfills the two-turn conversation, compaction, the custom composition, and the shared scenarios all pass. `tool_search` ranking runs on the older engine without polyfills. The retry item does not run; the long-term memory code executes along with the two-turn conversation, but this script does not check its result |
| `npm run smoke:quickjs:mcp` | The kernel in QuickJS plus `@yophon/tau-ext-mcp-http`, sending real HTTP requests through the bridge pair above, connecting to an MCP server started locally, and completing one remote tool call |

What is not verified: these scripts run inside Node, not inside a native app on a phone. The bridge code of hosts such as flutter_js, and network and memory behavior on a device, are outside what is verified. Which engine version flutter_js actually bundles has not been checked either; "the 2021 generation" refers to the engine build the smoke scripts use.

## Related

- [Platform support](support.md)
- [WeChat mini-program](weapp.md)
- [The lightweight loop](../embed/loop.md)
- [Composing your own parts](../embed/compose.md)
