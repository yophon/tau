# @yophon/tau-ext-loop-detection

Loop detection for a tau agent: it ends a run in which the model keeps making the same tool call.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it for agents that run without someone watching, where a model stuck on one call would otherwise go on until a turn limit stops it, if one is set. It is an extension for an `Agent` from [`@yophon/tau-kernel`](../kernel/README.md). A loop is the same call (same tool, same arguments, in any key order) five times in a row, or a cycle of two to five calls repeated five times. When that happens the extension blocks the call and ends the run; the model's last tool result says why. After three identical calls in a row it first sends the model one reminder, so a model that can change course gets the chance.

Identical calls inside one reply count once, since a model that sends them together means them in parallel. Calls made by a tool, such as the ones a `codemode` script makes, are not counted. The tau CLI already loads this extension.

## Runs on

Pure ECMAScript; it runs wherever the kernel does and needs no capability from the host. In a host that provides slash commands through [`@yophon/tau-host-ext`](../host-ext/README.md), it also registers `/loop-detection on|off|status`; in other hosts it works without the command.

Runtime dependencies: `@yophon/tau-kernel`. `@yophon/tau-host-ext` is a dependency for its types only.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-loop-detection
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-ext-loop-detection
```

## Usage

A scripted model that would call `ping` ten times. The extension stops the run at the fifth call. No API key is needed.

```ts
import { createLoopDetectionExtension } from "@yophon/tau-ext-loop-detection";
import { Agent, ExtensionRegistry, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const parameters = { type: "object", properties: {} };
const execute: Tool["execute"] = async () => textResult("pong");
const ping: Tool = { name: "ping", description: "Ping the server.", parameters, execute };
// A scripted model that would make the same call ten times.
const transport = scriptedTransport(Array(10).fill({ toolCalls: [{ name: "ping" }] }));
const extensions = await ExtensionRegistry.load([createLoopDetectionExtension()], { strict: true });
const agent = new Agent({ model: { id: "scripted" }, transport, extensions, tools: [ping] });
for await (const event of agent.prompt("Is the server up?")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
console.log(`model requests: ${transport.requests.length}`);
```

It prints `pong` four times, then `Loop detected: the same ping call was repeated 5 times. …`, then `model requests: 5`: the other five scripted replies were never asked for.

## Exports

| Export | What it is |
| --- | --- |
| `createLoopDetectionExtension()` | The extension. Options: `repetitions` (default 5), `warnAfter` (default 3; 0 sends no reminder), `disabled` (start switched off; a function is read at each call) |
| `LoopDetectionOptions` | The type of those options |
| `endsInLoop()` | The check itself: whether a list of call keys ends in a cycle of one to five entries repeated `repetitions` times |
| `stableStringify()` | JSON with object keys sorted, so the same arguments give the same key whatever their order |
| `LOOP_WARNING_TYPE` | `"loop_detection_warning"`, the `customType` of the reminder message, for a host that renders or filters it |
| `LOOP_REPETITIONS`, `LOOP_WARN_REPETITIONS`, `LOOP_MAX_CYCLE` | The defaults: 5, 3, and the longest cycle looked for, 5 |

## Documentation

- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [Extension events](../../docs/en/extensions/events.md): `tool_call`, the event this extension blocks on
- [Reliability](../../docs/en/embed/reliability.md): retries and how a host reads the final result of a run
- [All packages](../../docs/en/reference/packages.md)
