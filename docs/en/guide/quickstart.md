# Quick start

This page gets tau running in ten minutes: you clone the repository, run an example with a tool call and no API key, go through each part of it, and then replace the fake model with your own. The last section explains how to use the packages in your own project.

## Prerequisites

- Node.js 22.19 or later. tau's packages run directly as TypeScript source, with no build step.
- git.

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
```

## Running your first example

```bash
node examples/embed/bare-agent.ts
```

It prints three lines:

```text
[tool] add({"a":2,"b":40})
[tool result] 42
2 + 40 = 42.
```

This example makes no network requests. Its model is `scriptedTransport`, a fake model that replies from a script written in advance, so it needs no API key and prints the same output every time.

If Node.js prints an `ExperimentalWarning` line (some versions still mark running TypeScript directly as experimental), add `--disable-warning=ExperimentalWarning` to suppress it.

Every example under `examples/` that has an expected-output file (the entry points in the `embed`, `loop` and `extension` directories) can be run and checked against its output with one command:

```bash
npm run smoke:examples                      # every example that has an expected output
npm run smoke:examples -- embed/bare-agent  # one of them
```

Before running each example, this command clears environment variables whose names start with `TAU_`, so the examples always use the fake model. The browser example and `*.test.ts` test files are not included.

## Understanding the example

Here is the full content of `examples/embed/bare-agent.ts`:

<!-- snippet: examples/embed/bare-agent.ts#bare-agent -->
```ts
import { Agent, defaultPlatform, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const add: Tool = {
	name: "add",
	description: "Add two numbers.",
	parameters: {
		type: "object",
		properties: { a: { type: "number" }, b: { type: "number" } },
		required: ["a", "b"],
	},
	execute: async (args) => textResult(String(Number(args.a) + Number(args.b))),
};

// A scripted model: its first reply calls the tool, its second answers with the result in hand.
const transport = scriptedTransport([{ toolCalls: [{ name: "add", arguments: { a: 2, b: 40 } }] }, "2 + 40 = 42."]);
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, tools: [add] });

for await (const event of agent.prompt("What is 2 + 40?")) {
	if (event.type === "tool_start")
		console.log(`[tool] ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
	if (event.type === "tool_result") console.log(`[tool result] ${toolResultText(event.result)}`);
	if (event.type === "text_delta") process.stdout.write(event.delta);
}
console.log();
```

From top to bottom it has five parts.

1. **Imports.** `Agent` and the tool helpers come from the kernel package, `@yophon/tau-kernel`. The fake model comes from `@yophon/tau-kernel/testing`, an entry point of the kernel meant for tests.
2. **A tool.** A tool is a plain object. `name` and `description` are for the model to read, and `parameters` is a JSON Schema object that describes the arguments the model should pass. `execute` receives the model's arguments and returns a result; `textResult()` wraps a piece of text as a tool result. For the full way to write tools, see [Custom tools](../embed/tools.md).
3. **The transport.** `transport` is the only channel between the kernel and the model: a function that receives one request and streams back the reply. The script here has two replies: on the first request the model asks to call `add`, and on the second request (when the conversation already contains the tool result) the model answers in text.
4. **The agent.** You give it four things when you construct it: `platform` is the runtime environment the kernel needs (network, decoding, random numbers), and in Node.js and browsers you use `defaultPlatform()`; `model` says which model to request and needs at least an `id`; `transport` is the channel above; `tools` are the tools the model can call.
5. **Prompting and reading events.** `agent.prompt()` returns an async iterator, and reading events is what drives the run: you read events one by one with `for await`. `text_delta` is a piece of the model's answer, `tool_start` arrives when the kernel starts handling one tool call the model asked for (by then the model's reply has been received in full), and `tool_result` carries the tool's result. When the loop ends normally, the prompt is finished. Leaving the loop early with `break` cancels the run. For all events, see the [event reference](../reference/events.md); for cancellation and ways to run without reading events, see [Run control](../embed/control.md).

This agent uses only the kernel, with no extensions installed. That means it has no approval: any tool call the model asks for runs without asking, as long as the tool exists and the arguments are valid. It also has no retries and no context compaction. The conversation is kept in the session log inside the agent object and is gone when the process exits. These topics are covered in [Approvals](../embed/approvals.md), [Retries and compaction](../embed/reliability.md) and [Saving and resuming sessions](../embed/sessions.md).

## Switching to your own model

The model protocols live in the `@yophon/tau-providers` package. To replace the fake model with a real one, you change two things: replace `transport`, and set `model.id` to the real model name. `model.id` is the model each request asks for, and it takes precedence over the model name you gave when creating the transport, so keep the two the same.

The snippets below come from `examples/embed/guide-own-model.ts`, which connects to an OpenAI-compatible service. Its imports are:

```ts
import { Agent, type AssistantMessage, type ChatTransport, defaultPlatform, type Platform } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";
```

This function reads the service URL, the model name and the API key from environment variables, and returns the model name and the transport (`ModelChoice` is `{ model: string; transport: ChatTransport }`, defined in the example):

<!-- snippet: examples/embed/guide-own-model.ts#own-model -->
```ts
/** Your own endpoint, read from the environment. */
function ownModel(platform: Platform): ModelChoice {
	const { TAU_BASE_URL: baseUrl, TAU_MODEL: model, TAU_API_KEY: apiKey } = process.env;
	if (!baseUrl || !model) throw new Error("--live needs TAU_BASE_URL and TAU_MODEL");
	// The transport is the model channel: it owns the endpoint, the key and the wire protocol. The
	// kernel never sees them. The providers package has one factory per protocol.
	return { model, transport: createOpenAICompatTransport({ baseUrl, apiKey, model }, platform) };
}
```

The service URL, the API key and the protocol details all belong to the transport; the kernel never sees them. For other protocols, use `createAnthropicTransport`, `createOpenAIResponsesTransport` or `createGoogleTransport` from the same package. The code on the agent side stays the same.

Once you use a real model, requests can fail. A failure while reading the reply (a dropped connection, an error returned by the service) does not throw from `agent.prompt()`. Instead, the run ends with an error reply. To tell whether a prompt succeeded, remember the message carried by the last `assistant_message` event inside the loop, and check its `stopReason` after the loop ends. In the snippet below, `scriptedModel()` is the example's function that returns the fake model:

<!-- snippet: examples/embed/guide-own-model.ts#ask -->
```ts
const platform = defaultPlatform();
const { model, transport } = process.argv.includes("--live") ? ownModel(platform) : scriptedModel();
// `model.id` is the model name each request asks for; the transport sends it to the endpoint.
const agent = new Agent({ platform, model: { id: model }, transport });

let lastReply: AssistantMessage | undefined;
for await (const event of agent.prompt("What does git diff --stat show?")) {
	if (event.type === "text_delta") process.stdout.write(event.delta);
	// Each complete reply of the model arrives as an assistant_message. Remember the latest.
	if (event.type === "assistant_message") lastReply = event.message;
}
console.log();
// A failed request does not throw: it ends the run with a reply whose stopReason is "error".
// Decide after the loop, not inside it: a reply seen in the loop may not be the last one.
if (lastReply?.stopReason === "error") throw new Error(lastReply.errorMessage ?? "Model request failed");
```

A `stopReason` of `"error"` means failure, and `errorMessage` gives the reason. Do not throw or leave the loop as soon as you see an `assistant_message` whose `stopReason` is `"error"`: with the retry extension installed, a failed attempt first arrives as such an event and is then run again, so leaving early means no retry ever happens. For how to tell the different ways a run ends apart, see [When things go wrong](../embed/errors.md); for retry details, see [Retries and compaction](../embed/reliability.md#how-the-host-reads-the-final-outcome).

When you run this file without arguments, it still uses the fake model. To send requests to your own service, set three environment variables and add `--live`:

```bash
TAU_BASE_URL=https://api.example.com/v1 TAU_MODEL=your-model TAU_API_KEY=your-key \
  node examples/embed/guide-own-model.ts --live
```

That is the Bash syntax (it also works in Git Bash on Windows). In PowerShell, set the variables first and then run:

```powershell
$env:TAU_BASE_URL = "https://api.example.com/v1"
$env:TAU_MODEL = "your-model"
$env:TAU_API_KEY = "your-key"
node examples/embed/guide-own-model.ts --live
```

Set `TAU_BASE_URL` up to the version segment (for example, ending in `/v1`). If the service needs no key, you can leave `TAU_API_KEY` unset. All examples under `examples/embed`, `examples/loop` and `examples/extension` that can connect to a real service require an explicit `--live`, so running an example costs nothing even if these variables happen to be set in your terminal. The browser example is the exception: it sends requests directly once you fill in the service URL and API key on the page.

## Using it in your own project

You cannot yet follow this documentation with the `@yophon/tau-*` packages on npm: only 10 of the 28 packages have been published, and they contain older code; 18 packages, including `@yophon/tau-providers`, have never been published (see the list in [What is tau](what-is-tau.md#status)). Until a new version is released, install the packages from your clone of the repository by local path.

The steps below create your project next to the cloned `tau` directory. After the earlier commands your current directory is inside `tau`, so first go up one level. `npm ci --ignore-scripts` must already have been run inside `tau`:

```bash
cd ..
mkdir my-agent && cd my-agent
npm init -y
npm pkg set type=module
npm install ../tau/packages/kernel ../tau/packages/providers
cp ../tau/examples/embed/bare-agent.ts .
node bare-agent.ts
```

The last two commands copy the first example over and run it; the output is the same as before.

Keep three things in mind:

- **Set `"type": "module"`.** The third command above sets it. tau's packages are ES modules, and the example uses `import` and top-level `await`. On Node.js 24 the file still runs without this field: Node detects module syntax in the file, parses it again as an ES module, and prints a `MODULE_TYPELESS_PACKAGE_JSON` warning. But the type check below fails: with `module` set to `"NodeNext"`, `tsc` decides a file's type from `package.json`, and without this field it treats the file as CommonJS and reports TS1309 for top-level `await`. Whether the file runs without the field on Node.js 22.19 has not been verified.
- **Installing by local path gives you a link.** `node_modules/@yophon/tau-kernel` points to the cloned repository directory, and dependencies between packages are resolved from that repository's own `node_modules`. So the repository must already have its dependencies installed, and you must not delete or move it. Install any other package you use (for example `@yophon/tau-permissions` or `@yophon/tau-sessions`) the same way; the [package index](../reference/packages.md) lists which packages each use case needs.
- **Node.js does not type-check `.ts` files it runs directly.** It only strips the type annotations and runs the code. To check types, install TypeScript yourself and run `tsc`.

To set up type checking, install `typescript` and `@types/node`:

```bash
npm install -D typescript @types/node
```

`tsconfig.json`:

```json
{
	"compilerOptions": {
		"target": "ES2023",
		"module": "NodeNext",
		"strict": true,
		"noEmit": true,
		"allowImportingTsExtensions": true,
		"skipLibCheck": true,
		"types": ["node"]
	},
	"include": ["*.ts"]
}
```

Then run `npx tsc`; no output means it passed (the directory must already contain a `.ts` file, otherwise `tsc` reports that it found no inputs). Two of the options are required by these packages: they currently export TypeScript source, which `tsc` checks along with your code. That source requires `strict` to be `true`, and it writes `.ts` extensions in import paths, which needs `allowImportingTsExtensions`. TypeScript accepts that option only when it emits no JavaScript, and `noEmit` satisfies this: it means check only.

Another option is to write your code directly inside the cloned repository, for example under `examples/`. The repository is an npm workspace, so files in it can import every package by name with no install step.

## Next steps

| What you want to do | Where to go |
|---|---|
| See a complete embedding example: custom tools, approval, saving sessions, retries, cancellation | Run `node examples/embed/main.ts` and read it alongside the [Embedding](../embed/index.md) pages |
| Choose one of the three ways to integrate | [Choosing an entry point](entry-points.md) |
| Test your own host without an API key | [Testing your host without an API key](../embed/testing.md) |
| Write an extension | [Your first extension](../extensions/first-extension.md) |
| Use the bundled terminal program | `npm run tau -- --help`; see [Installation and first run](../cli/install.md) |
| Try it in a browser | `npm run demo:browser`; see [Browser](../platforms/browser.md) |
| Check whether your runtime is supported | [Platform support](../platforms/support.md) |

## Related

- [What is tau](what-is-tau.md)
- [Choosing an entry point](entry-points.md)
- [Custom tools](../embed/tools.md)
- [Package index](../reference/packages.md)
