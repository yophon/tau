# @yophon/tau-ext-output

An extension: give a JSON Schema and get back a value that matches it, instead of text you have to parse.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when a program goes on to work with the model's answer: extracting fields from text, classifying, scoring, generating a configuration. The model can use your tools first and then hands in its answer through a tool named `final_output`. When the answer does not match, this package tells the model exactly what is wrong and has it answer again, at most twice by default. If it still does not match, it throws `StructuredOutputError`; a value that failed the check is never returned to you.

Install it together with [`@yophon/tau-kernel`](../kernel/README.md). Any model service that supports tool calls will do. [`@yophon/tau-assembly`](../assembly/README.md) does not include it; with the standard assembly, load `extension` next to your own extensions.

## Where it runs

Pure ECMAScript; it runs wherever the kernel runs.

Runtime dependencies: only `@yophon/tau-kernel`.

## Installation

This package has not been published to npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-output
```

A cloned package exports TypeScript source. Node 22.19 and later run it directly; for other targets, bundle it with a tool that handles TypeScript. Install the other tau packages your code imports from the same clone, for example `./tau/packages/kernel`. Once this package is published:

```bash
npm install @yophon/tau-ext-output
```

## Minimal example

The model answers from a script, so running this needs no API key.

```ts
import { createStructuredOutput } from "@yophon/tau-ext-output";
import { Agent, defaultPlatform, ExtensionRegistry } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A scripted model: the first answer breaks the schema, the second one matches.
const answer = (value: number) => ({ toolCalls: [{ name: "final_output", arguments: { value } }] });
const transport = scriptedTransport([answer(-1), answer(36)]);

const output = createStructuredOutput();
const extensions = await ExtensionRegistry.load([output.extension], { strict: true });
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions });
const value = await output.request(agent, "How old is Ada?", { schema: { type: "integer", minimum: 0 } });
console.log(value);
```

It prints `36`.

## Exports

| Export | Description |
| --- | --- |
| `createStructuredOutput()` | Returns `{ extension, request }`. Load `extension` into the registry once; each `request(agent, input, options)` brings a schema of its own |
| `OutputRequest`, `OutputSpec` | The options of `request()`: `schema`, `description`, `check` (a rule the schema cannot express), `retries` (default 2), `signal`, `onEvent` |
| `StructuredOutputError` | Thrown when the tries are used up. `code` is `"invalid_response"`; carries `problems` and `received` |
| `outputTool()` | An ordinary tool for the lightweight loop `runLoop()`; returns `{ tool, result }` |
| `compileSchema()` | The checker by itself: takes a schema, returns a function that lists problems |
| `OUTPUT_TOOL`, `OUTPUT_REMINDER` | The tool name `"final_output"`, and the `customType` of the reminder message |

## Documentation

- [Structured output](../../docs/en/embed/structured-output.md)
- [The lightweight loop](../../docs/en/embed/loop.md)
- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [All packages](../../docs/en/reference/packages.md)
