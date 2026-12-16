# Reference

The pages in this section are for looking things up: events, error codes, packages and protocol support. They do not teach you how to get started; if you are new to tau, read the [Quick start](../guide/quickstart.md) first.

| Page | What it covers |
|---|---|
| [Event reference](events.md) | tau's two sets of events: the events a host (the program that embeds tau) reads from `agent.prompt()`, and the events an extension subscribes to with `api.on()`. Names, fields, when each fires, return values, and how the two sets relate |
| [Error codes](errors.md) | Every `code` of `TauError`, the error messages when a model request fails, and the text the model sees when a tool call is denied |
| [Package index](packages.md) | What each of the 27 packages is for, where it runs, its dependencies and entry points, and which packages to install for a few typical uses |
| [Protocol support](protocols.md) | How far tau implements each protocol and convention: MCP, Agent Client Protocol, Agent Skills, `AGENTS.md`, hooks, LSP and others |

## API reference

The full signatures of the types, functions and classes each package exports are generated from the types and comments in the source code, on the site: [API reference](https://yophon.github.io/tau/reference/api/). It covers every entry point of the 25 library packages (the CLI and the web client are programs and are not included). When reading the repository directly, the definitions exported from the package's `src/index.ts` and the comments on them say the same. Where the four pages above disagree with the source code, the source code is correct.

## Related

- [Platform support](../platforms/support.md)
- [Extension events](../extensions/events.md)
- [When things fail](../embed/errors.md)
