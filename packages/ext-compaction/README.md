# @yophon/tau-ext-compaction

An extension that keeps a long conversation inside the model's context window: it replaces the older part with a summary before the window fills up, and after a request that overflowed.

English · [简体中文](README.zh-CN.md)

## When to use it

The tau kernel sends the whole conversation with every request and never shortens it, so a long session ends with the model rejecting a request that is too large. Install this extension to compact automatically: before a turn it estimates how full the context is and, near the limit, asks the model for a summary of the older messages and keeps the recent ones as they are. When a request still fails with a context overflow, it compacts and runs the turn once more. The host can also compact on demand and read how full the context is.

You install it next to [`@yophon/tau-kernel`](../kernel/README.md). [`@yophon/tau-assembly`](../assembly/README.md) already includes it, so with the standard assembly you do not install it yourself. The package also has two other extensions, each opt-in: tools with which the model inspects and trims its own tool outputs, and a mode in which the model edits the history its requests send.

## Runs on

Pure ECMAScript: it runs wherever the kernel runs. Automatic compaction needs to know the model's window, which is `model.contextWindow` in the options of the `Agent`; without it only compaction on demand and overflow recovery work.

Runtime dependencies: `@yophon/tau-kernel`, `@yophon/tau-providers`, `@yophon/tau-sessions` and `@yophon/tau-tools`.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-compaction
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-ext-compaction
```

## Usage

Two exchanges with long questions, then a compaction on demand. The model is scripted, so this runs without an API key; the low `keepRecentTokens` only makes this short conversation worth compacting.

```ts
import { createCompaction } from "@yophon/tau-ext-compaction";
import { Agent, defaultPlatform, ExtensionRegistry } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A scripted model: two short answers, then the summary the compaction asks it for.
const transport = scriptedTransport(["Noted.", "Noted as well.", "The user pasted a long note."]);
const compaction = createCompaction({ settings: { keepRecentTokens: 100 } });
const extensions = await ExtensionRegistry.load([compaction.extension], { strict: true });
const model = { id: "scripted", contextWindow: 32_000 };
const agent = new Agent({ platform: defaultPlatform(), model, transport, extensions });

for (const word of ["first ", "second "]) for await (const _ of agent.prompt(word.repeat(300)));
console.log(compaction.usage(agent).tokens); // an estimate of the tokens the next request would send
const result = await compaction.compact(agent); // what a host calls for a "compact now" command
console.log(result?.summary, compaction.usage(agent).tokens);
```

It prints `981`, then `The user pasted a long note. 536`: the first exchange is now a summary and the second is kept. The numbers are estimated from the length of the text, because a scripted model reports no token usage. With other extensions in the registry, put `compaction.extension` first.

## Exports

| Export | What it is |
| --- | --- |
| `createCompaction()` | Builds compaction for one agent and returns `{ extension, compact, request, usage, summarizer }` |
| `CompactionOptions` | `settings` (`enabled`, `reserveTokens`, `keepRecentTokens`; defaults `true`, 16384, 20000), `auto` (`false` leaves only compaction on demand), `summaryModel` (another model for the summaries), `onEvent` (progress for the host) |
| `Compaction` | The returned object: `compact(agent)` compacts now (its own `onEvent` option gets the events of that compaction), `request()` compacts before the next request, `usage(agent)` reads how full the context is, `summarizer(agent)` writes the summary of a branch that a session tree navigation leaves |
| `CompactionEvent` | What `onEvent` receives: `compaction`, `compaction_failed` and the retries of the summary requests |
| `SessionBeforeCompactEvent`, `SessionCompactEvent`, `SessionCompactFailedEvent` | The three events this extension defines for other extensions: `session_before_compact` (a handler may cancel), `session_compact`, `session_compact_failed` |
| `createCompactor()`, `Compactor` | The default policy (when to compact, where to cut, how to summarize) and the interface of a policy of your own, passed as `policy` |
| `contextUsage()`, `ContextUsage` | The context estimate on its own, without the extension |
| `createContextTools()` | A separate extension with four tools for the model: `context_inspect`, `context_prune`, `context_compact`, `context_recall` |
| `createEditableContext()` | A separate extension in which the model edits a working copy of its history. It cannot be installed together with `createCompaction()` |

## Documentation

- [Retries, compaction and the final outcome](../../docs/en/embed/reliability.md)
- [The standard assembly](../../docs/en/embed/standard-assembly.md)
- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [All packages](../../docs/en/reference/packages.md)
