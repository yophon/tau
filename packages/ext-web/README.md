# @yophon/tau-ext-web

Two web tools for a tau agent: `web_fetch` reads a page as Markdown, and `web_search` queries a search service with your own key.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when the model should read documentation, issues and other pages, or look something up. It is an extension: load it into the registry of an `Agent` from [`@yophon/tau-kernel`](../kernel/README.md). `web_fetch` is always registered. `web_search` is registered only when you pass a `search` configuration: Brave, Tavily or Exa with an API key, or the address of a SearXNG instance.

Both tools carry a risk mark, `medium` for `web_fetch` (a URL can carry data out) and `low` for `web_search`. The approval step of [`@yophon/tau-permissions`](../permissions/README.md) reads it; without that package nothing asks before a page is fetched. The tau CLI already loads this extension, so install it yourself only when you embed the kernel.

## Runs on

Pure ECMAScript. Requests go through the `fetch` of the host's `Platform`, so the tools work wherever the kernel does. In a browser, cross-origin rules apply to every fetched page. The request timeout (30 seconds by default) needs `Platform.sleep`; without it only cancelling the run stops a request.

Runtime dependencies: `@yophon/tau-kernel`.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-web
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-ext-web
```

## Usage

An agent whose model calls `web_fetch`. The model is scripted and the network is replaced by one fixed page, so this runs offline and without an API key.

```ts
import { createWebExtension } from "@yophon/tau-ext-web";
import { Agent, defaultPlatform, ExtensionRegistry, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A stand-in for the network, so that this runs offline. Drop `fetch` to reach real pages.
const page = "<html><title>Docs</title><main><h1>Install</h1><p>Run <code>npm ci</code>.</p></main></html>";
const fetch = async () => new Response(page, { headers: { "content-type": "text/html" } });
const platform = { ...defaultPlatform(), fetch };

const extensions = await ExtensionRegistry.load([createWebExtension()], { strict: true });
const call = { name: "web_fetch", arguments: { url: "https://example.com/docs" } };
const transport = scriptedTransport([{ toolCalls: [call] }, "The page says to run npm ci."]);
const agent = new Agent({ platform, model: { id: "scripted" }, transport, extensions });
for await (const event of agent.prompt("How do I install it?")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
```

It prints what the model receives: the title `# Docs`, a `Source:` line with the URL, and the page body as Markdown. To add `web_search`, call `createWebExtension({ search: { provider: "brave", apiKey } })`.

## Exports

| Export | What it is |
| --- | --- |
| `createWebExtension()` | The extension. Options: `search`, `timeoutMs`, `userAgent`, and a fallback `platform` |
| `createWebFetchTool()` | The `web_fetch` tool on its own, for a host that registers tools itself |
| `createWebSearchTool()` | The `web_search` tool on its own, for one search configuration |
| `WebExtensionOptions`, `WebSearchConfig`, `WebSearchProvider` | The option types. `WebSearchProvider` is `"brave"`, `"tavily"`, `"exa"` or `"searxng"` |
| `htmlToMarkdown()` | The converter `web_fetch` uses: the main content of an HTML page as Markdown, with absolute links |
| `WEB_FETCH_MAX_BYTES`, `WEB_FETCH_MAX_DOWNLOAD` | The limits: 50 KB of text for each result (the model passes `offset` to read on), 5 MB for each download |

## Documentation

- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [Approvals](../../docs/en/embed/approvals.md): how the risk marks are used
- [CLI settings](../../docs/en/cli/settings.md): the `webSearch` setting
- [All packages](../../docs/en/reference/packages.md)
