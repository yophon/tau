# tau kernel walkthrough

[Project home](../../../README.md) · [Architecture reference](architecture.md) · [Design decisions](../../decisions.md) (Chinese) · [Kernel source](../../../packages/kernel/src/)

Suppose you ask tau in the terminal: "Read `package.json` and `README.md` and check whether the start command in the docs still works." The model decides to read the two files first and answer based on what it finds. Which of the two reads finishes first? What happens if you say "only look at Windows" halfway through? After you close the terminal, how does the next request pick up the earlier conversation?

These questions involve tool scheduling, the message queues, and the session log. Following this one request through the kernel shows what `@yophon/tau-kernel` is responsible for, and what you need to provide when you connect a new host.

## From application to kernel

```mermaid
flowchart TD
    CLI["tau CLI"] --> A["tau-assembly"]
    App["An application embedding tau"] --> A
    App --> K["tau-kernel · Agent"]
    A -->|creates and configures| K
    A -->|registers in order| E["Extensions · compaction, permissions, retry"]
    K -->|lifecycle events| E
    K -->|ChatTransport| M["Transport · tau-providers or a custom implementation"]
    K -->|Tool.execute| T["Tools · tau-tools or custom tools"]
    K -->|SessionRecorder| S["Session log · in memory or storage from the host"]
    M --> P["Platform · network, decoding, random numbers, waiting"]
    T --> H["File system, shell, and other capabilities from the host"]
```

In the [CLI workspace](../../../packages/cli/src/workspace.ts), the host chooses the model, reads configuration, and prepares the available tools and the permission policy. The [assembly package](../../../packages/assembly/src/index.ts) combines these options. What the kernel receives is the model information, a function that streams back replies, and the tools and extensions available for this run.

If you only need a chat window, you can construct an `Agent` directly and pass `model` and `transport`. Without file tools registered, the model cannot read the workspace through them. To edit files in a browser, pass in a file system the way the [browser example](../../../examples/browser/src/app.ts) does, and expose only the tools you need.

## The steps of a prompt

[agent.ts](../../../packages/kernel/src/agent.ts) selects the standard loop when it is constructed. `prompt()` in [AgentCore](../../../packages/kernel/src/agent-core.ts) calls the driver's `prompt()` inside the run slot. For the standard driver, see `prompt()`, `runLoop()`, and `runTurns()` in [turn-loop.ts](../../../packages/kernel/src/turn-loop.ts). Swapping the driver does not change who owns the run slot, cancellation, and settling.

| Concept | Boundary | In this example |
| --- | --- | --- |
| Prompt | From the host submitting one input until all related runs have finished | "Check the start command in the docs" |
| Run | One continuous run from `agent_start` to `agent_end` | Read the files, compare the contents, give a conclusion |
| Turn | One model request and the whole batch of tool calls it triggers | The first turn asks for two reads; the second turn answers based on the results |

A prompt usually contains one run. If an `agent_end` handler queues another message, or `agent_before_settle` adds context and asks to continue, the same prompt can start another run. If `maxTurnsPerPrompt` is set, these runs share the turn budget.

```mermaid
sequenceDiagram
    participant U as Host
    participant A as Agent
    participant L as Session log
    participant M as Transport
    participant T as Read tool
    U->>A: prompt("Check the start command")
    A->>L: Record the prompt, tool declarations, and user message
    A->>M: Turn 1, send the current context
    M-->>A: Ask to read package.json and README.md in order
    A->>L: Record the assistant message with two tool calls
    A->>T: Preflight one by one, run in parallel when allowed
    T-->>A: README.md finishes first
    T-->>A: package.json finishes second
    A->>L: Record the results of package.json, then README.md
    A->>M: Turn 2, send the context with both results
    M-->>A: Stream the answer and emit response_end
    A->>L: Record the final reply
    A-->>U: agent_end, then agent_settled
```

### How the first turn prepares the request

1. `input` handlers can rewrite or take over the input. `before_agent_start` can change the system prompt and inject messages. The agent records the prompt and tool declarations used for this prompt.
2. `turn_start` gives extensions such as compaction a chance to work on the context. The agent commits the messages pending for this turn, fixes a snapshot of the tools available for this turn, and waits for queued log writes to finish.
3. The agent builds the request from the messages on the current branch. `context` handlers can adjust what this request sends, and `prepare_request` can choose the model and transport for this request.
4. [turn-stream.ts](../../../packages/kernel/src/turn-stream.ts) passes events such as text deltas to the host. When `response_end` arrives it closes the iterator and keeps the final message. After the `message_end` handlers have run, the agent records the message in the log.

The host consumes `AgentEvent` with `for await`, for example using `text_delta` to update the chat window. Extensions subscribe to lifecycle events through `api.on(...)`, for example using `turn_end` to inspect the result of a turn. The two interfaces serve different purposes and have different event sets.

### Which of the two tools runs first

[tool-batch.ts](../../../packages/kernel/src/tool-batch.ts) splits a batch of calls into three steps. Slots, timeouts, and the progress relay are in [tool-scheduling.ts](../../../packages/kernel/src/tool-scheduling.ts).

| Step | Order | Why |
| --- | --- | --- |
| Preflight | One at a time, in the order the model declared them | Extensions can rewrite, reject, or require approval, and approval dialogs should appear one at a time |
| Execution | When concurrency is allowed, both files can be read at once | Progress is shown in the order it actually arrives. When execution is globally serial or any tool requires serial execution, the whole batch runs serially |
| Commit | Results are recorded in the order the model declared them | Even if README finishes first, the next turn still sees the two results in the original order |

The turn uses the snapshot of tools taken before the request was sent. Tools registered during execution take effect from the next request. If the output limit truncates a reply that contains tool calls, the kernel records error results for those calls so that possibly incomplete arguments are never executed.

A failing extension does not change what a tool has done. Errors thrown by `tool_execution_*` handlers and progress callbacks are only reported, and the call's result stands. When a `tool_result` handler throws, the model sees an error result saying "the tool ran, processing its output failed so the output is hidden, and there is no need to call it again to see the output". It does not see the unprocessed output or the exception text, and the tool is not rerun.

The same goes for other events that only observe: errors thrown by handlers for `agent_start`, `turn_start`, `turn_end`, `agent_end`, `agent_settled`, and so on are only reported, and the run continues. The host receives these diagnostics with `registry.setErrorSink(sink)`; without a sink they are kept in `registry.unhandledErrors` (the most recent 100). Installing a sink or not does not change how the run proceeds. Events that need the handler's return value to continue (the `input` of `prompt()` itself, `before_agent_start`, `context`, `prepare_request`, `message_end`) throw from `prompt()` when a handler throws. For input queued during a run, a throwing `input` handler only rejects that one message and is reported; the run is not affected. For the full classification, see "Error isolation" in the [architecture reference](architecture.md).

The host can set limits through `AgentOptions.toolScheduling`. By default the existing parallel behavior is kept.

| Option | Effect |
|---|---|
| `maxConcurrency` | Sets how many top-level tools in a batch can run at the same time. Nested calls do not queue for the parent call to release its slot |
| `resourceKey` | Returns a resource key from the tool name and the arguments after preflight. Calls with the same key in a batch run one after another; returning `undefined` means no mutual exclusion is needed |
| `timeoutMs` | Uses `Platform.sleep` to put a time limit on each execution. On timeout the tool is told to cancel, and its resources are released only after it exits |
| `maxPendingUpdates` | Limits the number of unread tool progress updates. When they pile up, older progress is dropped and the final result kept. `tool_execution_update` handlers for the same call also run one update at a time, and when the queue exceeds the limit the oldest progress is merged away |

### When the host can stop listening

When you read events one by one with `prompt()` or `resume()`, leaving the iteration early is the same as calling `abort()`. A half-streamed reply is recorded in the session as `aborted`, and extensions get `turn_end`, `agent_end`, and `agent_settled` as usual. If a tool batch has already started, the kernel cancels the tools that have not started yet, waits for running tools to exit, writes all results in call order, and then releases the agent. Tools need to respond to the abort signal, especially long-running ones.

When the run has to keep going after a window closes, use `startPrompt()` or `startResume()`. Both start immediately and return an `AgentRun`. Call `subscribe(listener)` to receive later events, and call the returned function to stop listening. The host can call `abort()` on its own to cancel the run, and wait for `done` to confirm it has wrapped up. A listener that throws synchronously or returns a rejected Promise is removed, and the other listeners keep receiving events. The run does not wait for listeners. `done` waits until all returned Promises have settled, then reports the run error or the first listener error. An async listener that never settles keeps `done` waiting forever.

### Steering and follow-up tasks midway

| Operation | What happens next |
| --- | --- |
| `agent.steer("only look at Windows")` | Taken out the next time the steering queue is checked. If tools are running, the current batch finishes first. While idle it rejects with `not_running`, and so does `followUp()` |
| `agent.followUp("also check the test command")` | Taken out when the current task would otherwise stop, and the model is asked again |
| `agent.abort()` | Tells the running operation to cancel. Queued messages that were not committed stay in their original queue |
| `agent.clearQueue()` | Takes back and empties both queues, so the host can put text that was not sent back into the editor |

To withdraw only one kind of message, use `clearSteeringQueue()` or `clearFollowUpQueue()`; they return the messages they withdrew. The difference between steering and follow-up messages also affects automatic continuation. When the CLI has continuation enabled and a text-only answer is truncated, existing steering messages go to the model first, while ordinary follow-up tasks wait until the continuation is done.

## What the model sees next time

[session.ts](../../../packages/kernel/src/session.ts) records session entries, and [projection.ts](../../../packages/kernel/src/projection.ts) rebuilds the messages from the current branch, compaction records, and context edits. This process is called **projection**. `agent.messages` gives the current projection, and extensions can still adjust the context of a request before it is sent.

```text
A user question
└─ B assistant asks to read two files
   └─ C, D two tool results
      ├─ E answer covering all platforms
      └─ F user adds "only look at Windows"
         └─ G answer for Windows  ← current node
```

When the current node is G, the projection is built along the path A, B, C, D, F, G. E is still stored on another branch. Compaction can also change what the model sees while keeping the original entries. Ordinary appends update the projection incrementally; switching branches, compaction, and context edits rebuild it.

An agent created directly uses an in-memory log by default. Resuming across processes needs persistent storage from the host, such as `JsonlSessionRepo` from [tau-sessions](../../../packages/sessions/src/). Continuing to run after the terminal closes relies on the [CLI resident server](../cli/daemon.md) holding the running session. Keeping history and keeping a run alive are two separate capabilities.

The process may exit after a tool has changed a file but before its result is written. Reopening a session only reads the log. Before the next prompt or resume, the kernel checks the last batch of tool calls on the current branch and marks only the missing results as "execution state unknown". Recovery never executes these calls automatically. Before retrying, check the actual state of the files or external services.

## Assembly and reloading

| Entry point | When to use it |
| --- | --- |
| `@yophon/tau-kernel` | The default Agent, with the standard loop, log, and tool execution |
| `@yophon/tau-kernel/loop`, `/loop/tools` | The lightweight loop. The host keeps the messages itself; `runLoop` runs one question and answer or one stretch of tool loop, and `fixedTools` provides a fixed set of tools. The bundle contains no AgentCore, session log, or extension registry |
| `@yophon/tau-kernel/testing` | For tests. `scriptedTransport` is a scripted model transport that can drive `Agent` and `runLoop` without an API key |
| `@yophon/tau-kernel/compose` | `new AgentCore(options, { loop })` uses the standard session log and disables tools by default. `session` and `tools` can be specified separately |
| `@yophon/tau-kernel/standard` | Picks the standard loop or the batch tool executor on its own |
| `@yophon/tau-assembly` | Orders extension dependencies and wires in permissions, compaction, retry, and subtasks |

The [assembly plan](../../../packages/assembly/src/plan.ts) first validates dependencies and order, then builds a candidate registry. Extensions organize their children with `api.plugin`. When the registry is busy, it returns an error immediately, and the host appends serially. Each group is published when it is ready, and a failing required child withdraws the whole group. Resource cleanup goes to `api.onDispose`, and the host can await `unload(name)` or `dispose()`.

A custom tool executor that returns `runsTools: true` must bring compose's `createNestedCalls`. The built-in `batchToolExecution` already provides it. A tool-free assembly can leave out nested calls, batches, and the scheduler. See [P110 size measurements and comparison with pi](../../specs/phase-110-embedding.md) (Chinese).

**One registry serves one agent at a time.** Parallel sessions are assembled separately. To switch sequentially, the host calls `registry.handover(build)`, which pauses old writes, waits for the old log to drain, and then constructs the new agent synchronously. Doing this during a run, or binding a second agent directly, reports `busy`. If construction fails, the old binding is restored.

| What a plugin needs to do | Entry point and guarantee |
| --- | --- |
| Write to the session, adjust the model or tools | Take `ctx.writer` inside a handler. After a handover, the old writer and host actions captured by the factory report `stale_extension`, and new events use the new context |
| See the tools the model can use | `ctx.declaredTools()` gives the declarations, without the execute functions |
| Track background tasks | Register first with `ctx.tasks.register(label, cancel)` and call `finish()` once when done. After cancellation the result is discarded; a normal completion must still use the original writer |
| Close the instance | `registry.close()` stops new writes, requests cancellation, waits for tasks to finish, and releases in reverse order. A timeout or failed cleanup returns `degraded`; a drain timeout lists the unfinished tasks and skips release |

A custom loop can declare events, tools, and two kinds of input in `LoopFactory.capabilities`. The host passes the same declaration to the assembly plan, where `PlanEntry.driver` lists a plugin's requirements and `needs` names providers and shared service keys. A missing required item blocks assembly; a missing optional item is skipped with a reason. Both sides use the same type, `LoopCapabilities`, exported from the compose entry point. Only declared members count: when the driver does not declare a capability, or the host does not pass a declaration, the plan lets that item through and the entry loads as usual. To make the plan reject it, the driver must declare `false` explicitly, or give an `events` list that does not include the event. The driver receives a frozen set of hooks. Inputs that are explicitly unsupported are rejected before they are queued, and passing tools explicitly when tools are disabled is also an error.

**Message ownership.** History is used as a read-only snapshot. The standard loop and `nextRequest()` each create their own request list. When there are context handlers, they edit the same copy in turn. Without handlers, only deeply frozen plain data can be reused, and a transport that wants to edit these messages must copy them first. Streaming `message_update` events are a live preview: read-only and not meant to be kept.

Subtasks inherit their ancestors' guards, and the final arguments are fixed after validation. Ordinary extensions can require asking, only the voters the host names in `allowVotesFrom` can relax risk-based asks, and explicit denials and forced asks still apply.

The CLI reloads only when idle. If preparation fails, the old registry, workspace, and completions are kept. On switch-over, exclusive resources are handed over first, and the old scope is reclaimed only after that succeeds. See [reload boundaries](../../specs/phase-99-idle-reload.md) for details.

### Replacing the session log

A host that only wants to store entries somewhere else passes `AgentOptions.session`: a `SessionRecorder` wrapping its own `SessionStore`, while the log itself stays the standard implementation. To replace the log itself, pass a `session` factory to the compose entry point that returns an `AgentLog`.

Only three members are required, and they are enough to run prompts, replies, tool results, and cancellation.

| Required member | Semantics |
| --- | --- |
| `messages` | The conversation the model can see, read-only. Once `record` resolves, it contains that message |
| `record(message, onRecorded?)` | Writes one message in call order, and resolves to the entry id once the message is stored and in `messages`. `onRecorded` may be left uncalled; the kernel treats a resolved `record()` as written. You only need to call it when the message is stored but `record()` may still reject, so that the same queued input is not delivered twice |
| `flushWrites()` | Waits for all writes to land. Failures of writes handed to `background` are thrown here |

The other 11 members are optional. When a member is absent, the entry points that depend on it throw or reject with `TauError("unsupported")`, and the message names the missing member, so writes are never dropped silently. The few entry points that do not raise an error are listed separately in the table.

| Optional member | When absent |
| --- | --- |
| `background(write)`, takes over a write nobody waits for | `api.sendMessage`, `api.appendEntry`, and `api.setLabel` while idle or during navigation throw `unsupported`. `sendMessage` during a run goes through the queue and is unaffected |
| `appendEntry(draft)`, writes non-message entries | `setSessionName`, `setLabel`, `appendUsage`, `api.appendEntry`, and a custom loop's `appendCustom` throw or reject with `unsupported`. `ctx.appendUsage` does not appear on the context |
| `sessionManager()`, `entryIdOf(message)` | `Agent.sessionManager()`, `setLabel`, and `api.setLabel` throw or reject with `unsupported`, and `ctx.sessionManager` does not appear. `api.getSessionName()` and `Agent.entryIdOf()` return `undefined` |
| `sessionUsage` | `Agent.getSessionUsage()` throws `unsupported` |
| `appendCompaction`, `appendContextEdit` | The methods of the same name on `Agent` reject with `unsupported`. The matching members do not appear on `ctx`, and extensions degrade on their own based on the capability |
| `moveLeaf(plan, signal)`, `activePath` | `Agent.moveLeaf()` rejects with `unsupported` without taking the run slot. When the log does not call `onBranchLoaded`, tools are not restored from the transcript and the tools the host gave are kept |
| `assertTranscriptMatchesLog()` | `verifyTranscript` defaults to off. Passing `true` explicitly makes the `Agent` constructor throw `unsupported` |
| `recoverInterruptedBatch()` | No error. The kernel uses `messages` to find the last batch of tool calls missing results, and uses `record` to add the same "execution state unknown" error results. If `messages` may hide a result, implement this member yourself |

There is one more place that does not raise an error. When the log lacks `appendEntry` or `background`, `setModel` and `setThinkingLevel` still take effect; they just do not write `model_change` and `thinking_level_change` entries. Those two entries are records the log uses for its own recovery, and a host that stores only messages still needs to be able to switch models.

The standard log `createSessionLog` implements every member, and the default `Agent` keeps the same behavior and event order. The [minimal log test](../../../packages/kernel/test/session-log.test.ts) uses three members to run a question and answer with tools, cancellation, and resuming after an interruption.

### Calls between plugins

Providers and consumers import a key created with `createServiceKey<T>(name)` from the same contract module. The name is for diagnostics; matching uses the key object. The provider calls `api.provide(key, value)` during setup. A registry has only one provider per key; it can be looked up only after the whole group is published, and it is withdrawn on failure and on unload.

Consumers call `api.service(key)` before each use, and the host uses `registry.service(key)`. `undefined` means there is no provider right now. When you must depend on a particular extension, declare the provider's install name in `requires` and check the services you actually need in the factory. When unloading individually, unload the dependents first. A service value can be a plain function; values already taken out are not rewritten or withdrawn by the kernel.

For example, [stopping a subtask](../../../packages/ext-subagents/src/index.ts) is used both by a model tool and by a user command, and background commands are checked only when the service is absent or does not match. Task progress still uses broadcasts. File systems, models, and storage whose source is known are simply passed in directly. See [P101](../../specs/phase-101-scoped-services.md) for details.

## Optional context extensions

### Letting the model tidy its own context

[Context tools](../../../packages/ext-compaction/src/context-tools.ts) are an optional extension in `@yophon/tau-ext-compaction`, not registered by default. Once the host adds `createContextTools().extension` to the registry, the model gets four more tools. `context_inspect` lists the recent tool results on the current branch with their size and state, `context_prune` replaces results that are no longer needed with placeholder text, `context_compact` replaces a group of results with a summary the model writes itself, and `context_recall` retrieves the original text in pages.

All these changes are written as `context_edit` entries. The original log stays unchanged, the edits persist after the session is reopened, and they apply only to the current branch. The placeholder text is only for the model; ownership is decided by a structured record inside the replacement content. Results edited by the host or another extension can no longer be pruned or recalled, and results it has not handled cannot be recalled by default either; the host can allow trusted tools through `recallableTools`. `maxRecallChars`, `maxSummaryChars`, and `maxTargets` limit how much a single call can use. Registering it means allowing the model to reread tool output it has seen. After P89 it can still be used on its own, handles only tool output, and suits hosts that only want to prune old results.

### Letting the model rewrite its whole working history

The [editable working context](../../../packages/ext-compaction/src/editable-context.ts) is also off by default; neither the assembly package nor the CLI registers it. `createEditableContext()` returns `extension` and `store`. Once registered, every request sends a working copy in place of the log projection. The model can delete, shorten, and reorder this copy, the session log keeps appending as usual, and the system prompt and tool declarations are still decided by the host. It takes over the context exclusively, so do not register it together with `createCompaction()` or the context tools. Use one instance per agent; its state is kept in the instance by session id.

When a file-based host gives a `path`, the system prompt includes the file location and a format description, and the model edits it with the existing file tools. The example below runs on Node; `path` must be an absolute path, one per session.

```ts
import { join } from "node:path";
import { Agent, defaultPlatform, ExtensionRegistry } from "@yophon/tau-kernel";
import { createEditableContext } from "@yophon/tau-ext-compaction";
import { NodeFileSystem } from "@yophon/tau-host-node";
import { createOpenAICompatTransport } from "@yophon/tau-providers";
import { createEditTool, createReadTool, createWriteTool } from "@yophon/tau-tools";

const platform = defaultPlatform();
const fs = new NodeFileSystem(process.cwd());
const editable = createEditableContext({ fs, path: join(process.cwd(), ".tau", "s1", "transcript.json") });
const agent = new Agent({
	model: { id: "my-model", contextWindow: 128_000 },
	transport: createOpenAICompatTransport(
		{ baseUrl: "https://api.example.com/v1", apiKey: process.env.API_KEY, model: "my-model" },
		platform,
	),
	platform,
	tools: [createReadTool(fs), createWriteTool(fs), createEditTool(fs)],
	extensions: await ExtensionRegistry.load([editable.extension]),
});
for await (const event of agent.prompt("Tidy up the workspace")) if (event.type === "text_delta") process.stdout.write(event.delta);
```

Without `path` and `store`, the copy stays in memory, the model gets no editing instructions, and only the host can change it. The host reads and writes `editable.store` between two runs, and the change takes effect on the next request.

```ts
import { createEditableContext, serializeItems } from "@yophon/tau-ext-compaction";

const editable = createEditableContext();
// after constructing the agent with editable.extension
const id = agent.sessionManager().getSessionId();
const { items } = JSON.parse((await editable.store.read(id)) ?? '{"items":[]}');
await editable.store.write(id, serializeItems(items.slice(-20)));
```

Database or browser storage can implement `EditableContextStore` and pass it as `store`. The file store writes a `.checkpoint.json` next to the copy, recording the copy, the last accepted copy, and pending edits incrementally by anchors on the session tree; with normal appends, each entry is stored roughly once. The host should restrict the model's file tools to the working copy and keep them away from the checkpoint. The file tools in the example do no path isolation and are meant for trusted environments. When you need to keep them apart, use `createFileStore(fs, path, checkpointPath)` to choose a protected location.

| When | What happens |
| --- | --- |
| Before each request (`context`) | Appends new messages from the log, adopts edits and appends the messages that came after them, repairs tool pairs, previews oversized tool output, summarizes by budget when needed, and writes the copy back |
| End of a turn (`turn_end`) | Adopts edits made during the turn. For a tool turn, adds a usage line after the last tool result in the copy |
| A normal reply arrives | The edits used by this request become accepted |
| The service rejects pending edits | On HTTP 400, 413, or 422 that is not an overflow, restores the last accepted copy, keeps the messages after the edit, drops the failed reply, and reruns once |
| Context overflow | Summarizes the working copy as a fallback and reruns once |
| Network failure, retryable error, or abort | The copy is unchanged and handling is left to the retry extension or the host |

When an edit cannot be parsed, the original copy is kept, the file is rewritten, and the model is told why in a note starting with `[tau]`. System messages and failed replies do not go into the copy.

**Branches and checkpoints.** When you switch to another branch or back to the original one, the copy is restored from the nearest saved ancestor on that branch and the messages added to the log after it are appended; pending edits and the last accepted copy are restored too, and messages from other branches do not get mixed in. Switching overwrites edits in the working file that have not been adopted yet. Each record carries a hash of the projection at its anchor; when the host rewrites or compacts messages already in the copy, the affected records are invalidated and the projection takes priority. A fork point that was never saved (for example, a tool result in the middle of a turn) replays the log from an earlier saved record, and when no valid record is found the copy is rebuilt from the current branch. P89 checkpoints are still read as before.

**Limits and trust.** Only the user, assistant, toolResult, and custom roles are accepted. The system role and fields that declare prompts or tools are rejected, and duplicate tool call ids within one reply are an error, although ids can be reused across turns. Both the model's edits and the messages that come into the copy from the log are rebuilt from known fields only: tool results' `details`, `usage`, and `nestedCalls`, and custom messages' `details`, stay in the log and are not passed to the model. The model can still write replies or tool results that never happened, so enable this only when the host is willing to let the model rewrite the conversation. The copy may contain user data, so keep its path separate from other sessions, execution logs, and host configuration.

**Usage and budget.** `meter` is on by default; the usage line shows the turn, the context estimate, cumulative tokens, cost, and elapsed time. The context estimate is computed from the copy plus the current system message, while cumulative tokens and cost are computed over the session branch, so history the model deleted still counts. `budget` defaults to `{}` and only summarizes the older part of the copy when a known window is nearly used up or the service reports an overflow. The summary reads only the working copy, not the log, so content the model deleted does not come back. The latest user message is always kept verbatim. The part before it is summarized first; when the tool loop of a single request gets too long, the older completed loops after it are summarized into a second summary, and the latest loop and every pair of tool call and result stay intact. A mid-run summary counts as pending just like an edit, and is restored when rejected. When the user message alone exceeds the window it is not truncated, and the overflow goes to the host as usual. `reserveTokens` and `keepRecentTokens` keep pi's defaults scaled down to the window, `thresholdTokens` turns on regular rolling summaries, `summarize` swaps in the host's summary function, and `false` turns off the fallback. The default summary is sent through the agent's transport; when the older part does not fit in one request, it is split into chunks in order and several summary requests are sent, each recorded as `editable_summary` usage. When a single entry does not fit in one request, the summary fails rather than silently dropping content.

**Oversized tool output.** Text-only tool results over the threshold are replaced in the copy by a head-and-tail preview, and the original can be retrieved from the session log. The preview names the entry id, and the model calls `read_tool_result` to read it in pages by `offset`. The threshold is `results.thresholdTokens`; otherwise it is 1/20 of the known window and at least 1000 tokens; when neither is available there is no preview. Each page holds at most `maxPageChars` (default 8000) characters. Every call looks the entry up in the projection of the current branch, and can only read results that would have been previewed anyway and are unchanged in the projection; results changed by the host or the context tools, and results on other branches or in other sessions, cannot be read. Entries the model changed are not swapped back to the log original. After switching models or changing the threshold, if a previewed result is now below the new threshold, the paging tool refuses to read it. `results: false` turns off previews and the paging tool, and `budget: false` also turns off the fallback summary.

## Who decides to retry on failure

| Result from the transport | What the kernel does |
| --- | --- |
| A normal `response_end` arrives | The final message wins; errors while cleaning up the stream do not overwrite the reply |
| The iteration throws, or the stream ends without a final message | Records the failure as an assistant message; `turn_end.failure` carries the error |
| The final message is marked `error` | The turn ends as failed and tool calls are skipped. An error reported only by the message has no separate `failure` |
| The final message is marked `aborted` | Keeps queued input and ends the run; `agent_settled.aborted` is reported even if the external signal never fired |

The [retry extension](../../../packages/ext-retry/src/control.ts) decides from the error the transport threw whether to back off, retry, or switch to a fallback model. The [compaction extension](../../../packages/ext-compaction/src/) can handle context overflow. Failed and cancelled replies stay in the conversation, but the kernel leaves them out when it builds a request. When an extension asks through `turn_end` to rerun a failed turn, the rerun must not repeat the request that just failed: either append a message, or first remove the failed reply with a context edit, which says that it really should be sent again. An approved rerun does not use up additional turn budget.

To check these boundaries, run the [failure and cancellation tests](../../../packages/kernel/test/turn-outcomes.test.ts) and the [request routing tests](../../../packages/kernel/test/retry-seams.test.ts).

```bash
node --test packages/kernel/test/turn-outcomes.test.ts packages/kernel/test/retry-seams.test.ts
```

## Tracing a prompt

Tracing is off by default. The host creates a tracer with `createTracer({ sink })` and attaches it to the extension registry with `registry.setTracer(tracer)` before constructing the agent. An agent without extensions can pass `ExtensionRegistry.load([])` to attach a tracer. After that, every prompt, run, turn, model request, tool call (including nested calls), and extension handler call produces a span, which is handed to the sink when it ends.

A span carries a traceId, its parent span, its duration, and its outcome; the outcome is `ok`, `error`, `cancelled`, or `incomplete`. Attributes hold only low-cardinality values such as the model name, tool name, turn, and usage. They never contain prompts, arguments, results, credentials, or error messages; for errors only the code or name is kept. A sink that throws or returns a rejected Promise does not affect the agent. On early exit, a parent span closes the child spans still open, and `tracer.close()` closes everything.

One tracer serves only one registry and one agent; subagents are not linked to the parent's tool. Requests outside the loop, such as compaction summaries and `nextRequest()`, are not traced automatically; the host can wrap the transport with `tracer.request()`. The spans of `input` and `before_agent_start` handlers belong to the prompt. A call that did not run (unknown tool, bad arguments, blocked) has a span too, with the outcome `error`. The [tracing test](../../../packages/kernel/test/tracing.test.ts) shows the full hierarchy.

## Choosing how to integrate

The kernel package has three kinds of entry points. First decide who stores the conversation, then whether you need to replace parts of the kernel.

| Entry point | For whom | What you get, and what you don't | Minified size |
| --- | --- | --- | ---: |
| The lightweight loop `@yophon/tau-kernel/loop` | Hosts that already have message storage, such as their own database or business backend, and only want tau to run one question and answer or one stretch of tool loop | The same turn loop and events as the default Agent. No session log, extensions, approval, nested calls, dynamic tool sets, or steering and follow-up queues | 23,227 (36,056 with fixed tools) |
| The default `Agent` `@yophon/tau-kernel` | Hosts that let tau manage sessions, such as chat windows, coding assistants, and applications that install extensions | Session log and branches, extensions, tool scheduling, message queues, recovery after interruption | 80,033 |
| Advanced entry points `@yophon/tau-kernel/compose`, `/standard` | Hosts that need to replace the loop driver, the session log, or the tool executor | Parts you choose; whatever you don't choose stays out of the bundle. The driver is trusted host code, and you test the assembly yourself | From 52,922 (custom loop, no tools) |

The sizes are byte counts from 2026-12-22, bundled with esbuild as neutral ESM, ES2020, minified. With gzip level 9 they are 8,204, 25,241, and 16,555 bytes respectively. See [`kernel-size.mjs`](../../../scripts/review/kernel-size.mjs) for how they are measured.

**Using the lightweight loop.** Every call to `runLoop` gets the history, model, and transport from the host. Omitting `input` means continuing a history that has not been answered yet. When the history contains tool calls without results, `runLoop` refuses to run with `invalid_options` and does not fill them in. The host first finds these calls with `inspectHistory()` (`pending`), checks the external state, records the results with `toolResultMessage()`, and then continues. When the `ended` it returns is true, the history already ends with a complete reply and there is nothing to continue.

Each message is passed to `append(message, { final })` before its events are published and before tools start; if the callback rejects, the run stops there. `final` being true means that once this message is stored, the run will not request the model again. The host writes it in the same transaction as the message, so after a restart, reading `final` tells it that the run had ended. `final` describes the history, not how the run ended: when every tool in the batch asks to end, the last result is still final even if the run was cancelled at the same time. In every other case the last message is not final and the history can be continued, for example after hitting the turn limit, after a rejected write, or when a cancelled batch leaves abort error results.

With tools, import `fixedTools()` from `@yophon/tau-kernel/loop/tools`; it takes a fixed set of tools exposed directly to the model. Without tools, calls the model sends get paired error results. Idempotency keys and receipt lookups for external side effects are the host's responsibility. The kernel only guarantees in-order commits, detection of unpaired calls, and refusing to continue blindly. The [entry point tests](../../../packages/kernel/test/loop-entry.test.ts) and the [SQLite host fixture](../../../test-fixtures/loop-host/host.ts) show the full usage.

Once you have chosen the default `Agent`, decide where to start.

| Need | Starting point | The host is responsible for |
| --- | --- | --- |
| Controlling the model, tools, and events yourself | [`new Agent()`](../embed/index.md) | Providing `model` and `transport`, and registering tools and extensions as needed |
| Reusing the CLI's assembly rules | [`createAssembly()`](../../../packages/assembly/src/index.ts) | Choosing which capabilities to enable, and passing in host tools, session storage, the permission policy, and the interaction style |
| Extending the existing CLI | [Extension example](../../../examples/extensions/guard.ts) | Registering tools or subscribing to events; the CLI manages the lifecycle |
| Connecting an editor or a standalone client | [RPC and ACP](../cli/automation.md) · [Session protocol](../cli/daemon.md) | Handling interaction, approval, and event display |

`createAssembly()` enables compaction, model events, tree navigation, and retry by default. `assembly.load([...])` puts compaction first and retry last. `assembly.createAgent(...)` shares the preflight lock between parent and child agents, and child agents have their own compaction and retry state. When a permission policy is configured, a child agent's permissions are narrowed further according to its mode. The [assembly tests](../../../packages/assembly/test/assembly.test.ts) show both a full and a minimal configuration.

**Decide on tool permissions before integrating.** The bare kernel has no default approval policy, and the assembly package also needs the host to provide `permissions` explicitly. If you allow writing files or running commands, configure a [permission policy](../cli/permissions.md) and the approval interaction first. The CLI's default `supervised` mode is configured by the CLI.

## Source map

The files in `packages/kernel/src` fall into five groups by responsibility. The table lists which files to read first in each group; for each file's responsibility and exports, the [code map in the architecture reference](architecture.md#code-map) is authoritative. It is not repeated here, and line counts are not recorded.

| Module | Responsibility | Start with |
| --- | --- | --- |
| Running | The lifecycle of a prompt, the turn loop, reading the model stream, steering and follow-up messages, cancellation and wrap-up | [`agent-core.ts`](../../../packages/kernel/src/agent-core.ts), [`turn-loop.ts`](../../../packages/kernel/src/turn-loop.ts), [`turn-stream.ts`](../../../packages/kernel/src/turn-stream.ts), [`run-lifecycle.ts`](../../../packages/kernel/src/run-lifecycle.ts), [`loop-input.ts`](../../../packages/kernel/src/loop-input.ts), [`loop-commit.ts`](../../../packages/kernel/src/loop-commit.ts) |
| Sessions | Recording entries, branches, rebuilding the context the model sees from the log, recovery after interruption | [`session.ts`](../../../packages/kernel/src/session.ts), [`projection.ts`](../../../packages/kernel/src/projection.ts), [`session-coordinator.ts`](../../../packages/kernel/src/session-coordinator.ts), [`agent-log.ts`](../../../packages/kernel/src/agent-log.ts), [`messages.ts`](../../../packages/kernel/src/messages.ts) |
| Tools | Tool snapshots, serial preflight, concurrent execution, in-order commit, slots and timeouts, nested calls | [`tools.ts`](../../../packages/kernel/src/tools.ts), [`tool-batch.ts`](../../../packages/kernel/src/tool-batch.ts), [`tool-scheduling.ts`](../../../packages/kernel/src/tool-scheduling.ts), [`nested-calls.ts`](../../../packages/kernel/src/nested-calls.ts), [`tool-state.ts`](../../../packages/kernel/src/tool-state.ts) |
| Extensions | Registration and dispatch, per-extension scopes, services, background tasks, handover of write access, tracing | [`extensions.ts`](../../../packages/kernel/src/extensions.ts), [`extension-events.ts`](../../../packages/kernel/src/extension-events.ts), [`extension-types.ts`](../../../packages/kernel/src/extension-types.ts), [`extension-scope.ts`](../../../packages/kernel/src/extension-scope.ts), [`services.ts`](../../../packages/kernel/src/services.ts), [`extension-tasks.ts`](../../../packages/kernel/src/extension-tasks.ts), [`agent-binding.ts`](../../../packages/kernel/src/agent-binding.ts), [`tracing.ts`](../../../packages/kernel/src/tracing.ts), [`message-delivery.ts`](../../../packages/kernel/src/message-delivery.ts) |
| Platform and basics | The host interface, the transport interface, capability interfaces, errors, encoding and decoding | [`platform.ts`](../../../packages/kernel/src/platform.ts), [`transport.ts`](../../../packages/kernel/src/transport.ts), [`capabilities.ts`](../../../packages/kernel/src/capabilities.ts), [`errors.ts`](../../../packages/kernel/src/errors.ts), [`sse.ts`](../../../packages/kernel/src/sse.ts), [`abort.ts`](../../../packages/kernel/src/abort.ts) |

Each entry file corresponds to one package entry point: [`index.ts`](../../../packages/kernel/src/index.ts) (the default `Agent`), [`loop.ts`](../../../packages/kernel/src/loop.ts) and [`loop-tools.ts`](../../../packages/kernel/src/loop-tools.ts) (the lightweight loop), [`compose.ts`](../../../packages/kernel/src/compose.ts) and [`standard.ts`](../../../packages/kernel/src/standard.ts) (composing your own parts), and [`testing.ts`](../../../packages/kernel/src/testing.ts) (a fake model for tests).

The core of the platform interface is `fetch`, `createUtf8Decoder`, and `randomBytes`. The optional `sleep` supports interruptible waits. Node.js and modern browsers can use `defaultPlatform()`; for other environments, see the [WeChat mini-program](../../../packages/host-weapp/src/) and [React Native](../../../packages/host-rn/src/) adapters. `npm run check:purity` checks the kernel and the portable packages for dependencies on host APIs.

Continue with the [architecture reference](architecture.md) to find where each package is implemented, the event order, and terminology. Design trade-offs are recorded in the [decision log](../../decisions.md), and later plans are in the [roadmap](../../roadmap.md) (Chinese).
