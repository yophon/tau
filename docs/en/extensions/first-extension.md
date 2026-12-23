# Your first extension

Extensions add features to an Agent: they register tools the model can call and subscribe to the events that fire while a prompt runs. This page writes a minimal extension, installs it into an Agent, runs it and shows the result, and then gives the setup your own project needs.

Three terms come up on this page. The **host** is the program that creates and drives the Agent: the CLI that ships with tau, or your own application. The **registry** (`ExtensionRegistry`) holds everything a set of extensions has registered; the Agent takes its tools and handlers from it while running. A **handler** is a function an extension registers for an event.

## An extension

An extension is a function. The registry calls it once when loading it and passes it `api`. The function body uses `api` to register tools and handlers. The rest of this section calls this call "setup" and the function the "setup function".

<!-- snippet: examples/extension/word-count.ts#extension -->
```ts
import { type Extension, requireString, textResult } from "@yophon/tau-kernel";

/** An extension is a function. The registry calls it once and passes it `api`. */
const wordCount: Extension = (api) => {
	// A tool the model can call.
	api.registerTool({
		name: "count_words",
		description: "Count the words in a text.",
		// A JSON Schema object. The model's arguments are checked against it before execute runs.
		parameters: {
			type: "object",
			properties: { text: { type: "string", description: "The text to count" } },
			required: ["text"],
		},
		async execute(args) {
			const words = requireString(args, "text").trim().split(/\s+/);
			// The text is what the model reads as the tool's result.
			return textResult(`${words.length} words`);
		},
	});

	// An event handler. `input` fires when the user's text arrives, before it enters the
	// conversation. This one expands a shorthand, so "wc: some text" asks the model to use the tool.
	api.on("input", (event) => {
		if (!event.text.startsWith("wc:")) return undefined;
		return { action: "transform", text: `Count the words in this text: ${event.text.slice(3).trim()}` };
	});
};

export default wordCount;
```

This extension does two things:

- `api.registerTool` registers the tool `count_words`. `parameters` is a JSON Schema object; `execute` receives the arguments the model gave, and the text it returns is the tool result the model sees. For the full way to write a tool, see [Registering tools and commands](tools-and-commands.md).
- `api.on("input", …)` subscribes to the `input` event. Before the user's input enters the session, the handler rewrites input that starts with `wc:` into a complete request. For when each event fires and what a handler can return, see [Events](events.md).

Tools and handlers registered during setup are held back and take effect together once the setup function returns (or, if it returns a Promise, once that Promise settles). If the setup function throws, nothing it registered takes effect.

## Installing it into an Agent and running it

The host loads extensions with `ExtensionRegistry.load` and passes the resulting registry to the Agent through the `extensions` option. Here is a complete host file, imports included:

<!-- snippet: examples/extension/first-host.ts#host -->
```ts
import { Agent, defaultPlatform, ExtensionRegistry, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import wordCount from "./word-count.ts";

// The model channel: what the agent sends its requests through. This one is a script, so no key is
// needed: it answers the first request with a tool call and the second with a text. A channel for a
// real model comes from @yophon/tau-providers.
const transport = scriptedTransport([
	{ toolCalls: [{ name: "count_words", arguments: { text: "the quick brown fox" } }] },
	"That text has 4 words.",
]);

// strict: a setup function that throws makes load() reject. Without it the failure is only recorded
// in registry.loadErrors and the other extensions still load.
const registry = await ExtensionRegistry.load([{ name: "word-count", factory: wordCount }], { strict: true });

// platform: the host's fetch, timers and randomness. model.id: the model name requests carry (a
// scripted channel ignores it). extensions: the registry the agent takes tools and handlers from.
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions: registry });

for await (const event of agent.prompt("wc: the quick brown fox")) {
	if (event.type === "tool_start") {
		console.log(`model calls ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
	} else if (event.type === "tool_result") {
		console.log(`tool result: ${toolResultText(event.result)}`);
	} else if (event.type === "assistant_message") {
		const text = event.message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		if (text) console.log(`model: ${text}`);
	}
}
// What the input handler made of the user's text: the first message the model received.
console.log(
	`the model was asked: ${JSON.stringify(agent.messages.find((message) => message.role === "user")?.content)}`,
);

// When the host is done: release what the extensions hold.
await registry.close();
```

Each of the four `new Agent` options does one job:

| Option | Meaning |
| --- | --- |
| `transport` | The transport (the function that sends a request to the model): the Agent sends requests to the model and reads replies through it. The `scriptedTransport` used here is a fake model that answers from a script. It needs no key and makes no network requests. Transports for real models are created by `@yophon/tau-providers`; see [Quick start](../guide/quickstart.md) |
| `model.id` | The model name carried in requests. A scripted transport ignores it |
| `platform` | The network, timers, randomness and other capabilities the host environment provides. In Node.js and browsers, use `defaultPlatform()` |
| `extensions` | The registry loaded above |

You can run this file from the repository as is. Install dependencies once in the repository root, then run it:

```bash
npm ci --ignore-scripts
node examples/extension/first-host.ts
```

Output:

```text
model calls count_words({"text":"the quick brown fox"})
tool result: 4 words
model: That text has 4 words.
the model was asked: "Count the words in this text: the quick brown fox"
```

The last line shows what the `input` handler did: the user typed `wc: the quick brown fox`, and the rewritten sentence is what entered the session.

`main.ts` in the same directory is a longer demo, and the examples on the following pages come from it: `node examples/extension/main.ts`.

What to know about `ExtensionRegistry.load`:

| Topic | Details |
| --- | --- |
| Entry format | Pass the setup function itself, or `{ name, factory, requires? }`. `name` appears in error messages and is the name `registry.unload(name)` takes. Without a name, the registry names extensions in load order: `extension #1`, `extension #2` |
| Load order | Extensions are set up one at a time in array order. Handlers for the same event run in this order |
| `strict` | By default, a setup function that throws does not make `load()` fail: that extension is skipped, the error is recorded in `registry.loadErrors`, and the other extensions load as usual. With `{ strict: true }`, if any extension fails, `load()` releases the extensions already installed and throws `TauError("invalid_extension")`. See [Detecting extension load failures](handler-errors.md#detecting-extension-load-failures) |
| Tools with the same name | When two extensions register tools with the same name, the one registered first wins and the conflict is recorded in `registry.warnings`. For tools registered during setup, "first" follows the extensions' load order |
| Extensions with the same name | A `name` cannot repeat within a registry; the second extension fails to load |
| One registry per Agent | A registry serves only one Agent at a time. Passing it to a second Agent throws `TauError("busy")`; to switch sessions, use `registry.handover`, see [Lifecycle](lifecycle.md) |
| Closing | When the host is done, call `await registry.close()`. It cancels the extensions' background tasks and runs their cleanup functions; see [Lifecycle](lifecycle.md#closing-the-registry) |

For testing extensions without a key and writing assertions, see [Testing extensions](testing.md).

## Adding it with the standard assembly

`createAssembly()` from `@yophon/tau-assembly` installs approval, compaction, retry and other common extensions in a fixed order. With it, pass your own extensions to `assembly.load`, then create the Agent with `assembly.createAgent`. When `createAgent` gets no `extensions`, it uses the registry most recently returned by `assembly.load`:

<!-- snippet: examples/extension/main.ts#assembly -->
```ts
// createAssembly() adds the standard extensions around yours, among them an approval step: a tool
// that declares risk "low" runs, any other call is put to `ask` (and denied when there is no ask).
const assembly = createAssembly({
	permissions: {
		ask: async (request) => {
			const origin = request.parentToolCallId === undefined ? "the model" : "another tool";
			print(`  approval asked: ${request.toolName} (${request.risk} risk, called by ${origin}) -> allowed`);
			return true;
		},
	},
});
const registry = await assembly.load(
	[
		{ name: "build-watch", factory: createBuildWatch({ runBuild: builds.runBuild }) },
		{ name: "build-status", factory: buildStatus },
	],
	{ strict: true },
);
// Without an `extensions` option, createAgent() uses the registry load() returned.
const agent = assembly.createAgent({ platform, model: { id: model }, transport });
```

`assembly.load` places your extensions after the first half of the standard assembly (compaction and others) and before the second half (approval, retry). Two things to know when you use the standard assembly:

- **Approval is on by default.** The standard assembly decides before a tool runs whether it needs confirmation. A tool registered by an extension without an `effects` declaration is treated as medium risk and needs confirmation. When the host provides no `ask` and there is no interface to ask through, the call is denied and the model receives an error result starting with `Denied by policy: approval required`. Read-only tools should declare `effects: { changes: "nothing" }`; see [Registering tools and commands](tools-and-commands.md#declaring-effects) for how.
- **`assembly.load` also takes `strict`.** Without it, a failure to load one of your extensions is only recorded in `registry.loadErrors`; with `{ strict: true }`, it throws at the first extension that fails.

For which extensions the standard assembly installs and their options, see [The standard assembly](../embed/standard-assembly.md) and [Built-in extension packages](built-in.md).

## Loading it in the CLI

The CLI loads extensions from files. A file must export the setup function as its default export (the `export default wordCount` above). The CLI looks for extension files in these places:

| Location | Details |
| --- | --- |
| `tau --extension <path>` (short form `-e`) | Loads the given file or directory for this run. You can repeat it |
| `~/.tau/extensions/` | Every `.ts`, `.js` and `.mjs` file in the directory (except `.d.ts`) |
| `.tau/extensions/` in the project | Same as above, but you must first confirm that you trust the directory |
| The `extensions` list in settings | See [Models and settings](../cli/settings.md) |

When you give a directory, every `.ts`, `.js` and `.mjs` file in it is treated as an extension (`.d.ts` declaration files excepted), without descending into subdirectories. A module shared by several extensions (for example a file that only exports types and constants) has no default-exported setup function, so in such a directory it is reported as a load failure, and the error says the same: put it in a subdirectory or somewhere else. The CLI does not use `strict` when loading user extensions: if one extension fails, the rest load as usual.

[`examples/extensions/guard.ts`](../../../examples/extensions/guard.ts) in the repository is a small extension written for the CLI; load it with `tau -e examples/extensions/guard.ts`. It shows two things that only a host with a user interface provides. Its `tool_call` handler stops commands the project forbids, such as `git reset --hard`, in the `bash` tool: when the host provides dialogs as `ctx.ui`, it first asks the user with `ctx.ui.confirm()`, and otherwise it blocks the call. It also registers the command `/guard` with an optional call, which lists these rules. It checks only the `bash` tool, not the `powershell` tool.

## Minimal setup for your own project

Node.js 22.19 or later runs `.ts` files directly, with no build step. Create a project, declare `"type": "module"` and install `@yophon/tau-kernel`. The `@yophon/tau-*` packages currently on npm lag behind the repository, so for now install from a cloned repository by local path. The commands below assume the repository is at `../tau`, next to your project, and that you have already run `npm ci --ignore-scripts` in it (for why, and what to watch for, see [Quick start](../guide/quickstart.md#using-it-in-your-own-project)):

```bash
mkdir my-extension && cd my-extension
npm init -y
npm pkg set type=module
npm install ../tau/packages/kernel
npm install -D typescript @types/node
```

Set `"type": "module"`: tau's packages are all ES modules, and the host file above uses top-level `await`. On Node.js 24 the file also runs without it, but Node prints a `MODULE_TYPELESS_PACKAGE_JSON` warning and the type check below reports an error on the top-level `await`. Copy `word-count.ts` and `first-host.ts` from above into this directory, and `node first-host.ts` runs.

When Node.js runs a `.ts` file it only strips the type annotations; it **does no type checking**. An argument of the wrong type still starts and fails only at run time. A misspelled event name is harder to spot: it raises no error at all, and the handler is never called (the host can list event names that someone subscribed to but nobody defines with `registry.undefinedEvents()`). Type checking catches both kinds of mistake before you run anything, and you have to do it yourself with TypeScript. Add a `tsconfig.json` to the project:

```json
{
	"compilerOptions": {
		"target": "ES2023",
		"module": "NodeNext",
		"strict": true,
		"noEmit": true,
		"allowImportingTsExtensions": true,
		"erasableSyntaxOnly": true,
		"verbatimModuleSyntax": true,
		"skipLibCheck": true,
		"types": ["node"]
	},
	"include": ["*.ts"]
}
```

What each option does:

| Option | Effect |
| --- | --- |
| `"module": "NodeNext"` | Resolves imports by Node.js rules. Together with `"type": "module"`, files are treated as ES modules and can use top-level `await` |
| `noEmit`, `allowImportingTsExtensions` | Check without emitting output, and allow `import … from "./my-extension.ts"`. When Node.js runs `.ts` directly, relative imports must include the `.ts` extension |
| `erasableSyntaxOnly` | Reports an error for syntax Node.js cannot strip (`enum`, `namespace`, constructor parameter properties) |
| `verbatimModuleSyntax` | Requires type-only imports to be written as `import type`; otherwise Node.js looks for an export that does not exist at run time |

From then on, type check with `npx tsc` and run with `node <your-host-file>.ts`.

When your extension uses types from other packages, install them the same way: registering commands needs `@yophon/tau-host-ext` (`npm install ../tau/packages/host-ext`), for types only; see [Registering tools and commands](tools-and-commands.md).

## Common pitfalls

- **Load failures do not throw by default.** If you neither pass `strict` nor check `registry.loadErrors`, you get an Agent that is missing an extension, with no warning.
- **The setup function cannot act on the session.** Methods that act on the Agent, such as `api.sendMessage`, `api.appendEntry` and `api.setActiveTools`, throw when called during setup, because the extension has not taken effect yet (and usually the Agent has not even been created). Call them from handlers or tools, and use the `ctx.writer` the handler receives; see [Writing to the session](session-writes.md).
- **Variables in the setup function do not belong to one session.** The setup function runs only once per registry and does not run again when the host switches sessions. For keeping state per session, see [Lifecycle](lifecycle.md#closure-state-across-sessions).
- **What happens when a handler throws depends on the event.** An `input` handler that throws makes that `prompt()` fail; a handler for a notification event that throws is only reported. The full table is in [When a handler throws](handler-errors.md).

## Related

- [Registering tools and commands](tools-and-commands.md)
- [Events](events.md)
- [Writing to the session: `ctx.writer`](session-writes.md)
- [Lifecycle](lifecycle.md)
- [Testing extensions](testing.md)
