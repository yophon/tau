# Platforms

The kernel is plain ECMAScript and never calls a host API directly. The host passes in network requests, text decoding, random numbers, and waiting through an object called `Platform`, so the same code runs in Node, the browser, React Native, WeChat mini-programs, and a QuickJS engine with no built-in APIs at all.

Start with the support table, then read the page for the environment you use.

| Page | What it covers |
|---|---|
| [Platform support](support.md) | How far each environment is verified, what `Platform` must provide, and how to write an adapter for a new environment |
| [Node](node.md) | The default platform, and the file system and shell from the Node host package |
| [Browser](browser.md) | The default platform, file storage in the browser, cross-origin requests, and API keys |
| [React Native](react-native.md) | The adapter and the `fetch` you pass to it |
| [WeChat mini-program](weapp.md) | The platform built on `wx.request`, and what to watch for when bundling |
| [Bare QuickJS](quickjs.md) | How to connect tau in an engine without `fetch` or timers |

## Related

- [What is tau](../guide/what-is-tau.md)
- [Choosing an entry point](../guide/entry-points.md)
- [Package index](../reference/packages.md)
