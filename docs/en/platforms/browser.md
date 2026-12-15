# Browser

The kernel can run directly in a browser page: `defaultPlatform()` uses the browser's own `fetch`, and `@yophon/tau-host-browser` provides a file system stored in the browser. This page covers how to set it up and two problems specific to the browser: cross-origin requests and API keys.

`examples/browser` in the repository is a complete page. The platform and the file system take two lines:

<!-- excerpt: examples/browser/src/app.ts -->
```ts
const platform = defaultPlatform();
const fs: FileSystem = hasOpfsSupport() ? new OpfsFileSystem({ cwd }) : new BrowserMemoryFileSystem(cwd);
```

`cwd` is the working directory the example sets, `"/workspace"`; it is only a path inside the browser file system. `FileSystem` is the type of the kernel's file system capability, imported from `@yophon/tau-kernel` like `defaultPlatform`; the other three names come from `@yophon/tau-host-browser`.

Then pass the file system to the coding tools and to `Agent` (the two lines below are two options of `new Agent({ ... })`):

<!-- excerpt: examples/browser/src/app.ts -->
```ts
tools: createCodingTools({ fs }),
capabilities: { fs, paths: { cwd, projectTauDir: "/.tau", projectPiDir: "/.pi", userTauDir: "/.tau" } },
```

There is no shell in the browser, so `createCodingTools({ fs })` gives you `read`, `grep`, `find`, `ls`, `write`, `edit`, and `apply_patch`, without `bash`.

## Running the example

```bash
npm run demo:browser
```

The script bundles `examples/browser/src/app.ts` and serves the page at `http://127.0.0.1:8765/` (change the port with the `PORT` environment variable). Fill in the model service URL, API key, and model name on the page, and the model can create and edit files in the browser file system. For the URL, enter the base URL of an OpenAI-compatible service, such as `https://api.example.com/v1`, without `/chat/completions`; the transport appends it.

The example page shows only the reply text and tool calls. When a request fails (wrong URL, wrong key, blocked by the cross-origin policy), nothing extra appears on the page; check the result of the request in the Network panel of the browser's developer tools. In your own page, check `event.message.stopReason === "error"` in the `assistant_message` event and display `event.message.errorMessage`. See [When things fail](../embed/errors.md).

## What `@yophon/tau-host-browser` provides

| Export | Purpose |
|---|---|
| `OpfsFileSystem` | A file system capability backed by the origin private file system (OPFS). `new OpfsFileSystem({ cwd })`; files are isolated per site origin and survive a page reload |
| `hasOpfsSupport()` | Whether the current browser has `navigator.storage.getDirectory` |
| `BrowserMemoryFileSystem` | A file system kept in memory, `new BrowserMemoryFileSystem(cwd)`. It does not use OPFS, and its contents are lost when the page reloads. Reading binary content and computing file sizes use the global `TextEncoder`, which exists in both the browser and Node, so it also works as a fake file system in Node tests; bare QuickJS has no `TextEncoder`, so those two operations fail there |
| `createBrowserSessionRepo({ fs, platform })` | A session repository that stores sessions as files, under `/.tau/sessions` by default. It works the same way as on Node; see [Sessions](../embed/sessions.md) |
| `normalizeBrowserPath` | Resolves a relative path against `cwd` into a normalized path that starts with `/` |

Paths in both file systems are separated by `/` and have nothing to do with the real disk of the machine the page runs on.

## Cross-origin requests

When a browser page calls the model service directly, the service's cross-origin policy usually blocks the request: `fetch` fails outright, and the model reply's `errorMessage` is `Network request failed: …`. tau cannot get around this. The fix is to send the request to a same-origin address first and have a server forward it.

The example uses a local forwarding script, [`scripts/serve-browser-demo.mjs`](../../../scripts/serve-browser-demo.mjs): the page sends requests to the same-origin `/proxy` and puts the real service URL in a request header; the script forwards the request and passes the streamed response back unchanged. The configuration on the page side is (`baseUrl`, `apiKey`, and `model` are the three values entered on the page):

<!-- excerpt: examples/browser/src/app.ts -->
```ts
transport: createOpenAICompatTransport(
	{
		baseUrl: shouldProxy ? `${window.location.origin}/proxy` : baseUrl,
		apiKey: apiKey === "" ? undefined : apiKey,
		model,
		headers: shouldProxy ? { "x-tau-target-base-url": baseUrl } : undefined,
	},
	platform,
),
```

`shouldProxy` is a boolean the example computes itself to decide whether this request goes through the proxy. If the URL entered starts with `/`, starts with the page's own origin, or starts with `http://127.0.0.1` or `http://localhost`, the page requests it directly without the proxy; every other URL goes through `/proxy`. A direct request to a service on another port of the same machine is still a cross-origin request, and that service has to allow cross-origin requests itself.

The script listens only on `127.0.0.1` and forwards requests to whatever address the request header names. It is only for local development; do not deploy it.

The same restriction applies to other requests sent from the page: fetching other sites with the `web_fetch` tool and connecting to MCP servers both need the other side to allow cross-origin requests, or need to go through a proxy.

## API keys

Anyone who opens a page can see an API key put into it. In the example, users enter their own key on the page, and it stays only in the page's memory. For a product other people use, keep the key on your own backend: the page calls the backend, and the backend adds the key and forwards the request to the model service. In other words, replace the forwarding script above with a proper service that checks logins.

## Bundling

The packages' source is TypeScript, so you need a bundler to turn it into JavaScript the browser can load. The example uses esbuild with `platform: "browser"`, `format: "esm"`, and `target: "es2023"`. Import only plain ES packages and `tau-host-browser`; `tau-host-node`, `tau-ext-mcp`, and `tau-cli` use Node modules and cannot go into a page. To connect to MCP servers, use the plain ES `@yophon/tau-ext-mcp-http`.

## How far it is verified

- CI bundles the example page and checks that the output has no references to Node modules (`npm run smoke:browser`).
- CI runs a page in headless Chrome: `Agent` writes a file to the real OPFS through a tool and reads it back, then runs the set of scenarios shared by all environments (streamed question and answer, tool calls, cancellation, continuation) with the browser's own `fetch`, `TextDecoder`, `AbortController`, and timers. The results must equal Node's (`npm run smoke:browser:runtime`).
- Firefox and Safari are not verified.

## Related

- [Platform support](support.md)
- [Node](node.md)
- [Custom tools](../embed/tools.md)
- [Connecting external services](../cli/connectors.md)
