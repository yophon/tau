# @yophon/tau-ext-retry

An extension that waits and sends a failed model request again, and moves the run to a backup model once the retries are used up.

English · [简体中文](README.zh-CN.md)

## When to use it

The tau kernel retries nothing: a request that fails ends the turn with an assistant message whose `stopReason` is `"error"`. Install this extension when rate limits, overloaded servers and network errors should not end a run. It takes the failed reply out of the context, waits (exponential backoff, or the time the server asks for in `Retry-After`), and runs the turn again. Only failures that can pass are retried; a context overflow, for one, is left to [`@yophon/tau-ext-compaction`](../ext-compaction/README.md).

You install it next to [`@yophon/tau-kernel`](../kernel/README.md). [`@yophon/tau-assembly`](../assembly/README.md) already includes it, so with the standard assembly you do not install it yourself.

## Runs on

Pure ECMAScript: it runs wherever the kernel runs. It needs `Platform.sleep` to wait between attempts; `defaultPlatform()` has it. On a platform without `sleep` nothing is retried.

Runtime dependencies: `@yophon/tau-kernel` and `@yophon/tau-providers` (which classifies failures).

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-retry
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-ext-retry
```

## Usage

An agent whose first request fails with a rate limit. The model is scripted, so this runs without an API key.

```ts
import { createRetry } from "@yophon/tau-ext-retry";
import { Agent, type AssistantMessage, defaultPlatform, ExtensionRegistry, messageText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A scripted model: the first request fails with a rate limit, the second answers.
const transport = scriptedTransport([{ error: "HTTP 429: rate limit exceeded" }, "The answer."]);
const retry = createRetry({ retry: { baseDelayMs: 100 }, onEvent: (event) => console.log(event.type) });
// Load the retry extension last, after every other extension.
const extensions = await ExtensionRegistry.load([retry.extension], { strict: true });
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions });
let last: AssistantMessage | undefined;
for await (const event of agent.prompt("question")) {
	// The failed attempt arrives first, as an assistant message with stopReason "error". Keep the latest one.
	if (event.type === "assistant_message") last = event.message;
}
console.log(last?.stopReason, last && messageText(last));
```

It prints `auto_retry_start`, `auto_retry_end` and `stop The answer.` By default a request is retried up to 3 times, the first wait is 2000 ms and doubles each time, and a single wait is at most 60 seconds. A host that throws as soon as it sees an assistant message with `stopReason: "error"` ends the run before any retry happens. Judge the outcome by the last `assistant_message` event, after the stream has ended.

## Exports

| Export | What it is |
| --- | --- |
| `createRetry()` | Builds the retries for one agent and returns `{ extension }`. The options may be a function, which is read each time they are needed |
| `RetryOptions` | `retry` (`enabled`, `maxRetries`, `baseDelayMs`, `maxAgentDelayMs`), `fallback` (the backup models) and `onEvent` |
| `RetryEvent` | What `onEvent` receives: `auto_retry_start` when a wait begins, `auto_retry_end` when the cycle ends in success, exhaustion or cancellation. Other extensions subscribe to the same two events |
| `FallbackRoute` | One backup model: `{ transport, model, label }` |
| `FallbackSwitch` | What `fallback.onSwitch` receives when a run moves to the next model: `from`, `to`, `reason`, `message` |
| `createFallbackChain()` | The route switching on its own, for a host that routes requests itself |

## Documentation

- [Retries, compaction and the final outcome](../../docs/en/embed/reliability.md)
- [The standard assembly](../../docs/en/embed/standard-assembly.md)
- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [All packages](../../docs/en/reference/packages.md)
