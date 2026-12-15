# @yophon/tau-host-ext

The contract between a tau host that has a user interface and the extensions it loads: dialogs (`ctx.ui`), slash commands, and the places where extensions add shortcuts, renderers and status items.

English · [简体中文](README.zh-CN.md)

## When to use it

Unlike the other `tau-host-*` packages, this one adapts no runtime. The kernel has no idea of a user interface: its extension API has tools, event handlers and session writes, but no dialogs and no commands. This package adds those, and two kinds of people need it:

- **You write a host with an interface** (a terminal, a web page, an app). Create a `UiHost`, give its `points` to `ExtensionRegistry.load()`, and hand your dialogs to the agent with `hostUiContext()`. Every extension's `api` then has `registerCommand()` and the other members of `UiHostApi`, handlers see `ctx.ui`, and you read back what extensions registered (`uiHost.commands`, `uiHost.widgets`, …) and run commands with `uiHost.runCommand()`.
- **You write an extension that asks the user something or offers a slash command.** Import the types from here. In a host without this package `ctx.ui` is undefined and `api.registerCommand` does not exist, so an extension that should load anywhere treats both as optional.

Several built-in extensions register slash commands this way; in a host without this package they work without their commands. The tau CLI is such a host and uses this package for its terminal interface.

## Runs on

Pure ECMAScript; it runs wherever the kernel does. It draws nothing itself: the dialogs and the rendering are your host's code.

Runtime dependencies: `@yophon/tau-kernel`.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/host-ext
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-host-ext
```

## Usage

Both sides in one file: a host with dialogs that always agree, and an extension whose slash command asks through `ctx.ui`. The host then runs the command as if the user had typed `/hello world`. No model is called.

```ts
import { createUiHost, hostUiContext, type UiCapability, type UiHostApi } from "@yophon/tau-host-ext";
import { Agent, type Extension, type ExtensionContext, ExtensionRegistry } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// The host's side: its dialogs. A real host opens a window or asks in the terminal; this one always agrees.
const none = async () => undefined;
const ui: UiCapability = { confirm: async () => true, input: none, select: none, notify: console.log };
// An extension's side: a slash command whose handler asks through ctx.ui.
const handler = async (name: string, ctx: ExtensionContext) =>
	(await ctx.ui?.confirm(`Greet ${name}?`)) ? `hello, ${name}` : "cancelled";
const hello: Extension<UiHostApi> = (api) => api.registerCommand("hello", { description: "Greet someone", handler });

const host = createUiHost();
const extensions = await ExtensionRegistry.load<UiHostApi>([hello], { host: host.points, strict: true });
const transport = scriptedTransport([]);
const agent = new Agent({ model: { id: "scripted" }, transport, extensions, hostContext: hostUiContext(ui, host) });
console.log(await host.runCommand("hello", "world", agent.extensionContext())); // the user typed "/hello world"
```

It prints `{ kind: 'output', text: 'hello, world' }`: the command's outcome, which a host shows to the user. Other outcomes are `prompt` (send this to the model), `blocked`, `done` and `unknown`.

## Exports

| Entry | Export | What it is |
| --- | --- | --- |
| `.` | `createUiHost()`, `UiHost` | One host's extension points and what extensions registered there. One per extension registry |
| `.` | `hostUiContext()` | The `hostContext` option of an `Agent` that gives its extensions `ctx.ui` |
| `.` | `uiHostOf()` | The `UiHost` a registry was loaded with, if any |
| `.` | `UiHostApi` | What every extension's `api` gains: `registerCommand()`, `registerShortcut()`, renderers, widgets, header and footer items, diagnostics, flags |
| `.` | `UiCapability`, `HostUi` | The dialogs behind `ctx.ui`: `confirm`, `input`, `select`, `notify`, and the optional `editor`, `selectMany`, `form` |
| `.` | `UiForm`, `askFormStepByStep()` | A form with typed fields, and asking its fields one by one in a host without a form dialog |
| `.` | `UI_HOST_EVENTS` | The events this package defines: `user_bash`, `ui_prompt_start`, `ui_prompt_end`, `project_trust`, `command_prompt`, `thinking_level_select` |
| `./ui` | `UiCapability`, `UiDialogOptions` | The dialog types alone. Importing this entry also gives `ExtensionContext` its `ui` member, for an extension that only reads `ctx.ui` |
| `./commands` | `CommandHostApi`, `RegisteredCommand`, `CommandOutcome` | The command types alone, for an extension that only registers commands |

## Documentation

- [Registering tools and commands](../../docs/en/extensions/tools-and-commands.md): commands from the extension's side, and how to stay loadable in a host without them
- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [Your first extension](../../docs/en/extensions/first-extension.md)
- [Events](../../docs/en/reference/events.md)
- [All packages](../../docs/en/reference/packages.md)
