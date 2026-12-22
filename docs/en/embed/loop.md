# The lightweight loop: the host keeps the messages

This page covers `runLoop()` from `@yophon/tau-kernel/loop`. It suits a host (the program you write that embeds tau) that already has its own message storage, for example when the messages already live in your application database. On each call you hand it the history; it sends requests to the model, runs tools, and hands every new message back to you to store. There is no `Agent` object, no session log, and no extensions.

<!-- snippet: examples/loop/main.ts#memory -->
```ts
// The host owns the conversation: here it is just an array.
const history: AgentMessage[] = [];

// `append` is called once for each new message, in order: the question, then every reply and tool
// result. The first run also stores a system message, which records the system prompt and the tools
// the model was told about: keep it with the rest. runLoop() works on a private copy of `history`,
// so pushing to the same array while it runs is safe.
const remember = (message: AgentMessage): void => {
	history.push(message);
};

console.log("> What is the capital of France?");
await show(
	runLoop({
		...channel(["The capital of France is Paris."]),
		systemPrompt: SYSTEM_PROMPT,
		history,
		input: "What is the capital of France?",
		append: remember,
	}),
);

// The second call passes what the first one stored, so the model sees the whole conversation.
console.log("> And of Italy?");
await show(
	runLoop({
		...channel([(request) => `Rome. (This request carried ${request.messages.length} messages.)`]),
		systemPrompt: SYSTEM_PROMPT,
		history,
		input: "And of Italy?",
		append: remember,
	}),
);
console.log(`stored: ${history.map((message) => message.role).join(", ")}`);
```

Output:

```text
> What is the capital of France?
The capital of France is Paris.
> And of Italy?
Rome. (This request carried 4 messages.)
stored: system, user, assistant, user, assistant
```

`runLoop` is imported from `@yophon/tau-kernel/loop`, the `AgentMessage` type from `@yophon/tau-kernel`, and `SYSTEM_PROMPT` is an ordinary string constant. `channel(replies)` returns the `{ model, transport }` for one call; by default the transport is a scripted model, so no key is needed. `show(run)` prints the events. The code of both functions is further down this page. The complete script is [`examples/loop/main.ts`](../../../examples/loop/main.ts); run it from the repository root:

```bash
node examples/loop/main.ts
```

## When to use it

| | The lightweight loop, `runLoop()` | The default `Agent` |
| --- | --- | --- |
| Where the conversation is stored | In the host's own storage. `runLoop` records nothing and keeps no state between calls | In the Agent's session log, which can go to a file or to your storage |
| What one call does | Answers one input, or continues a history that was not finished | The same, and it can also take steering messages and queue follow-up messages |
| Tools and extensions | A fixed set of tools, run when the model calls them; no extensions. For the full list, see "What it does not have" below | Tools can be added and removed while it runs, and you can install extensions such as approvals, retries, and compaction |
| Bundle size | About a third of the default `Agent` without tools, about half with tools | For the numbers, see [Choosing an entry point](../guide/entry-points.md#bundle-size-of-each-entry-point) |

The turn loop itself is the same code: how the model's stream is read, how tools have their arguments checked and run in parallel, and in what order results are committed are identical on both sides. If you are unsure, start with `Agent`; see [Choosing an entry point](../guide/entry-points.md).

## Options

```ts
function runLoop(options: LoopOptions): AsyncGenerator<AgentEvent>;
```

| Option | Type | Description |
| --- | --- | --- |
| `model` | `string` | Required. The model name in the request |
| `transport` | `ChatTransport` | Required. The transport, the function that sends a request to the model and streams back the reply. `@yophon/tau-providers` provides implementations for four protocols |
| `input` | `UserContent`: a string, or an array of text and image blocks | The user input for this call. Leave it out to add no new input and continue `history` |
| `history` | `readonly AgentMessage[]` | The messages stored earlier, in order. Leaving it out means an empty history |
| `systemPrompt` | `string` | The system prompt |
| `tools` | `LoopTools` | Only a value returned by `fixedTools()`. Anything else, `null` included, throws `invalid_options`. Leave it out to declare no tools to the model |
| `append` | `(message, info) => void \| Promise<void>` | Called once for each new message; the host stores it here. See below |
| `signal` | Abort signal | Cancels this run when it fires. You can pass a standard `AbortSignal` |
| `maxTurns` | `number` | The maximum number of model requests, at least 1. Leave it out for no limit |
| `thinkingLevel` | `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | The thinking level sent to the transport with each request. When it is left out, the request has no such field and the transport's own configuration applies |

`runLoop()` returns an async iterator. The call itself does nothing; the run starts at the first read. Errors such as invalid options or an inconsistent history are also thrown at the first read.

The function in the example that builds `model` and `transport`:

<!-- snippet: examples/loop/main.ts#channel -->
```ts
/**
 * The model channel of one run. With --live it is the endpoint TAU_BASE_URL and TAU_MODEL name; otherwise
 * a scripted one that answers the n-th request with the n-th reply, so the example runs offline and
 * prints the same text every time.
 */
function channel(replies: ScriptedReply[]): { model: string; transport: ChatTransport } {
	if (!process.argv.includes("--live")) return { model: "scripted", transport: scriptedTransport(replies) };
	const { TAU_BASE_URL: baseUrl, TAU_MODEL: model, TAU_API_KEY: apiKey } = process.env;
	if (!baseUrl || !model) throw new Error("--live needs TAU_BASE_URL and TAU_MODEL");
	return { model, transport: createOpenAICompatTransport({ baseUrl, apiKey, model }, defaultPlatform()) };
}
```

## Events

The events `runLoop` yields have the same type, `AgentEvent`, as the host events of the default `Agent`. For their fields, see [the event reference](../reference/events.md).

<!-- snippet: examples/loop/main.ts#show -->
```ts
/**
 * Print a run as it happens. The events are for display only: the messages themselves arrive
 * through `append`, also when the run throws or this loop is left early.
 */
async function show(run: AsyncIterable<AgentEvent>): Promise<void> {
	let reply: AssistantMessage | undefined;
	for await (const event of run) {
		if (event.type === "text_delta") process.stdout.write(event.delta);
		else if (event.type === "tool_start") {
			console.log(`[tool] ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
		} else if (event.type === "tool_result") {
			console.log(`[tool ${event.result.isError ? "error" : "result"}] ${toolResultText(event.result)}`);
		} else if (event.type === "assistant_message") {
			reply = event.message;
		}
	}
	// The last reply tells how the run ended. A failed request does not throw: it is a reply with
	// stopReason "error".
	if (reply?.stopReason === "error") console.log(`[failed] ${reply.errorMessage}`);
	else console.log();
}
```

- When a run ends normally, the last two events are `agent_end` (carrying the whole history) and `agent_settled`. The lightweight loop has no queue and no extensions, so one call produces only one `agent_end`.
- Events are for display only. Messages are stored through `append`: when the run throws or the host leaves the loop early there is no `agent_end`, but every message produced so far has gone through `append`.
- A model request that fails while streaming does not throw. It becomes a reply with `stopReason` `"error"`; see "Failures, cancellation, and limits" below.

## Tools

<!-- snippet: examples/loop/main.ts#tools -->
```ts
const FORECASTS: Record<string, string> = { Paris: "light rain, 18 C", Rome: "sunny, 27 C" };

const getWeather: Tool = {
	name: "get_weather",
	description: "Today's weather in a city.",
	// A JSON Schema object. Arguments are checked against it before execute() runs.
	parameters: {
		type: "object",
		properties: { city: { type: "string", description: "City name, e.g. Paris" } },
		required: ["city"],
	},
	async execute(args) {
		const forecast = FORECASTS[String(args.city)];
		// An error result goes back to the model like any other result, so it can correct itself.
		return forecast ? textResult(forecast) : errorResult(`No forecast for ${String(args.city)}`);
	},
};

// fixedTools() turns a list of tools into what runLoop() accepts. These tools run as soon as the
// model calls them: the lightweight loop has no approval step.
const tools = fixedTools([getWeather]);
```

`fixedTools` is imported from `@yophon/tau-kernel/loop/tools`. Its signature:

```ts
function fixedTools(tools: readonly Tool[], options?: { timeoutMs?: number; sleep?: Platform["sleep"] }): LoopTools;
```

It has an entry point of its own so that a host that uses no tools does not bundle the tool scheduling code.

- Tools are written the same way as for `Agent`; see [Custom tools](tools.md). Arguments are checked against `parameters` first, then `execute` is called.
- **There is no approval step.** A tool runs as soon as the model calls it. For a tool that needs to ask the user first, either ask inside `execute` or switch to `Agent` with [approvals](approvals.md).
- The tool set is fixed and accepts only tools declared directly to the model. When names repeat, or a tool has `prepareLoadout`, `defaultActive: false`, or an `exposure` other than `"direct"`, `fixedTools()` throws a `TauError` with `code` `"unsupported"`. When `parameters` is not a JSON Schema object, `code` is `"invalid_tool"`.
- `timeoutMs` sets a time limit for each run of a tool and requires `sleep` as well (usually `defaultPlatform().sleep`). On timeout the tool receives the abort signal, and once it returns, its result becomes a timeout error that keeps only the usage it reported.
- The fourth argument of `execute` has only three members: `model`, `signal`, and `messages`. There is no `executeTool` for calling a tool from another tool, no `writer` for writing to the session, and no `tasks` for registering background tasks.
- When no `tools` are passed and the model still sends a tool call, the call gets the error result `This agent runs no tools: <tool name>`, and the run continues.

## Storing messages: `append`

The code below appends each message, together with `final`, to a JSONL file: one JSON object `{ message, final }` per line, parsed line by line when read. `chatFile` is the path of that file, and the file is read and written with the synchronous functions of `node:fs`.

<!-- snippet: examples/loop/main.ts#file-store -->
```ts
/** One line of the file: a message, and whether it ended its run. */
interface Row {
	message: AgentMessage;
	final: boolean;
}

function readRows(file: string): Row[] {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Row);
}

/**
 * `final` is true when, with this message stored, the history asks the model nothing more: normally
 * a reply that calls no tool. Writing it in the same line as the message means a restart can tell a
 * finished run from one that was cut off, whatever the moment the process died.
 */
function appendRow(file: string, message: AgentMessage, final: boolean): void {
	appendFileSync(file, `${JSON.stringify({ message, final })}\n`);
}
```

<!-- snippet: examples/loop/main.ts#file-run -->
```ts
await show(
	runLoop({
		...channel([
			{ toolCalls: [{ name: "get_weather", arguments: { city: "Paris" } }] },
			"Yes, take one: Paris has light rain today.",
		]),
		systemPrompt: SYSTEM_PROMPT,
		tools,
		history: readRows(chatFile).map((row) => row.message),
		input: "Do I need an umbrella in Paris today?",
		// When append throws or rejects, the run stops before the message is published or its tool starts.
		append: (message, { final }) => appendRow(chatFile, message, final),
	}),
);
```

Output:

```text
> Do I need an umbrella in Paris today?
[tool] get_weather({"city":"Paris"})
[tool result] light rain, 18 C
Yes, take one: Paris has light rain today.
stored: system
stored: user
stored: assistant
stored: toolResult
stored: assistant (final)
```

The contract of `append(message, { final })`:

- **It is called once for each new message, in order.** That includes the user input, every reply, and every tool result.
- **Store first, then run.** `append` is called before the message's own event (`assistant_message`, `tool_result`, `user_message`) is emitted and before the tools in a reply start running, and the kernel waits for it to return. So once a tool starts running, the reply that called it is already stored. The reply's text deltas (`text_delta` and so on) were emitted before this, so when storing fails, the UI may already show the reply.
- **When `append` throws or returns a rejected Promise, the run stops there**, and `runLoop` throws that error to the host. The message does not count as stored, and its tools do not run.
- The messages you receive are frozen and cannot be modified.

**The first message may be a system message.** When `systemPrompt` or `tools` is passed, the first message the first call hands to `append` has `role` `"system"` and records the prompt and the tools declared to the model. Store it with the other messages and pass it back with them. Later calls produce no further system message as long as the prompt and tools stay the same; when they change, an extra system message records only the difference. If you drop it when storing, the next call generates a new one.

### What `final` means

`final` being `true` means that once this message is stored, the history is complete and no further request to the model is needed. Write it in the same write as the message, and after the process restarts, read `final` on the last **non-system** message to know whether the previous call finished or was interrupted. System messages are skipped because one is stored on its own when the prompt or tools change, and nothing that needs continuing necessarily follows it.

| Last stored message | `final` | The history |
| --- | --- | --- |
| A reply without tool calls | `true` | Complete. This includes a reply cut off by the output limit |
| A failed reply (`stopReason` is `"error"`) | `true` | Complete. A failed reply runs no tools, so there is nothing to wait for |
| A cancelled reply (`stopReason` is `"aborted"`) | `true` | Complete, for the same reason |
| The last result of a batch of tools, where every result in the batch carries `terminate: true` | `true` | Complete: the tools asked to stop here |
| A reply with tool calls | `false` | Waiting for tool results |
| Any other tool result | `false` | Waiting for the reply after the model reads the results. A run that is cancelled or hits `maxTurns` usually stops here |
| A user message | `false` | Waiting for a reply |
| A system message | `false` | Says nothing; look at the message before it |

`final` describes the history, not how this call ended. Failed and cancelled replies are also `final: true`; to tell them apart, look at the message's `stopReason`. They can also be resumed; see "Failures, cancellation, and limits" below.

### `history` is copied

When reading starts, `runLoop` makes its own copy of the messages in `history` (messages that are already deeply frozen are shared as they are; the messages `append` hands you are frozen). So appending to the same array during the run is safe and has no effect on this run.

## After a restart: `inspectHistory`

The process can exit at any moment. If it exits after a reply is stored but before its tool results are, the storage holds a tool call with no result. `runLoop` refuses such a history (`TauError` with `code` `"invalid_options"`, message `Invalid history: missing tool result`), and it **does not rerun the tool for you**: only the host can find out whether the tool ran and how far it got.

```ts
function inspectHistory(history: readonly AgentMessage[]): HistoryState;
function toolResultMessage(
	call: ToolCall,
	content: string | ToolResultMessage["content"],
	options?: { isError?: boolean },
): ToolResultMessage;

interface HistoryState { last?: AgentMessage; pending: ToolCall[]; ended: boolean }
```

`pending` holds the tool calls that still lack a result, in call order; `last` is the last non-system message; `ended` is `true` when `last` is a complete reply (not failed or cancelled) and no call lacks a result. The host decides about each call in `pending`, builds a result for it with `toolResultMessage()`, stores it, and then continues:

<!-- snippet: examples/loop/main.ts#resume -->
```ts
/**
 * What a restarted process does before it asks anything: read the file and settle what a crash left
 * behind. Returns true when the stored history is still waiting for the model.
 */
function recover(file: string): boolean {
	const rows = readRows(file);
	// inspectHistory() pairs tool calls with their results. `pending` lists the calls whose result never
	// reached the file. runLoop() refuses such a history, so the host stores a result for each first.
	const { pending } = inspectHistory(rows.map((row) => row.message));
	for (const call of pending) {
		console.log(`[recover] ${call.name} (${call.id}) has no stored result; storing an error result`);
		// Whether the tool ran is unknown here. This tool only reads, so asking the model to call it again
		// is harmless. For a tool with side effects, find out what happened before you answer for it.
		const text = "Interrupted before the result was stored. Call the tool again.";
		appendRow(file, toolResultMessage(call, text, { isError: true }), false);
	}
	// A system message can be stored on its own (the prompt or the tools changed), so skip those.
	const last = rows.findLast((row) => row.message.role !== "system");
	return pending.length > 0 || (last !== undefined && !last.final);
}

/** Continue the conversation in `file` with one more question. */
async function continueChat(file: string, replies: ScriptedReply[], input: string): Promise<void> {
	// One channel for both runs below: the resumed run and the new question take their replies from
	// the same script, in order.
	const model = channel(replies);
	const run = (question?: string) =>
		show(
			runLoop({
				...model,
				systemPrompt: SYSTEM_PROMPT,
				tools,
				history: readRows(file).map((row) => row.message),
				// Without `input` the loop answers the history as it stands.
				input: question,
				append: (message, { final }) => appendRow(file, message, final),
			}),
		);
	if (recover(file)) {
		console.log("[recover] the last run did not finish; resuming it");
		await run();
	}
	console.log(`> ${input}`);
	await run(input);
}
```

After filling in the results, `continueChat` first continues the interrupted run (`run()`) and then asks the new question (`run(input)`). Both calls use the same `channel`, so they take replies from the script in turn. The script simulates a crash like this:

```text
the file ends with: assistant calling get_weather
[recover] get_weather (call_1) has no stored result; storing an error result
[recover] the last run did not finish; resuming it
[tool] get_weather({"city":"Paris"})
[tool result] light rain, 18 C
Yes, take one: Paris has light rain today.
> And in Rome?
[tool] get_weather({"city":"Rome"})
[tool result] sunny, 27 C
No: Rome is sunny.
needs recovery now: false
```

Points to note:

- `toolResultMessage(call, content, { isError })` builds the result message from a call in `pending`. `content` is a string or an array of content blocks. `isError` defaults to `false`.
- For a read-only tool you can tell the model to "call it again", as the example does. For a tool with side effects (a payment, sending a message), first find out what actually happened, then write that into the result.
- If you did not store `final`, `ended` tells you whether the previous call got a complete answer. The two differ in two places: for a failed or cancelled reply `final` is `true` and `ended` is `false`; the same goes for a batch of tools whose every result carries `terminate: true`, because the history does not show that the tools asked to stop.
- `pending` contains only the calls still lacking a result in the batch at the **end** of the history. If a call that lacks a result is already followed by another user or assistant message, the history cannot be repaired, and `inspectHistory` itself throws `invalid_options` with the message `Invalid history: missing tool result`.
- Calling `runLoop` without `input` continues the history. When the history is empty, or `ended` is `true`, there is nothing to continue, and it throws `invalid_state` with a message that starts with `Nothing to resume`.
- When the history has a result with no matching call (`unpaired tool result`), or two calls still waiting for results use the same id (`duplicate tool call`), both `inspectHistory` and `runLoop` throw `invalid_options`. A call id that has already been paired can appear again in a later turn.

## Failures, cancellation, and limits

| Situation | What the host sees | Last stored message |
| --- | --- | --- |
| A model request fails while streaming | No throw. The reply has `stopReason` `"error"`, followed by `agent_end` and `agent_settled` | That failed reply, `final: true` |
| The transport throws as soon as it is called, before it returns a stream | The transport's error is thrown, with no failed reply and no closing events. See [When things fail](errors.md#when-prompt-throws) | The last message stored before the throw (the user message when the first turn throws) |
| `signal` fires while the model is answering | No throw. `aborted` on `agent_settled` is `true` | The part that had streamed, with `stopReason` `"aborted"`, `final: true` |
| `signal` fires while a tool is running | No throw. The tool receives the signal, and the kernel waits for it to return and stores the result | The tool result, usually `final: false`. Still `true` when every result in the batch carries `terminate: true` |
| The host leaves the `for await` early | Cancelled just as when `signal` fires, except that the host receives none of the later events | If the model was answering: the part that had streamed, with `stopReason` `"aborted"`, `final: true`. If a tool was running: the tool result |
| Two tool calls in one reply of the model use the same id | A `TauError` with `code` `"invalid_response"` is thrown. The tools do not run | The message stored before this reply |
| `maxTurns` is exceeded | A `TauError` with `code` `"max_turns"` is thrown | A tool result, `final: false`; you can continue |
| `append` fails | `append`'s error is thrown | The last message stored successfully |
| `maxTurns` is not a number of at least 1, or `tools` is not a value returned by `fixedTools()` | A `TauError` with `code` `"invalid_options"` is thrown | None |

The lightweight loop has no error sink. When a listener that a tool registered on the cancel signal throws, the other listeners and the run are not affected, and the error is dropped; handle it inside the listener if you need to know.

The lightweight loop does not retry. To retry, call again with the whole history and without `input`, and the model answers again. This works whether the history ends with a failed or a cancelled reply; you do not need to remove that reply first.

Failed and cancelled replies are not sent to the model, so you can keep them in storage for display. See [When things fail](errors.md#the-model-does-not-see-failed-or-cancelled-replies).

## What it does not have

Everything below requires the default `Agent`:

| Missing | Consequence |
| --- | --- |
| Extensions | No automatic retries, context compaction, approvals, or other features that come as extensions |
| Approvals | A tool runs as soon as it is called |
| Calling tools from tools | The `execute` context has no `executeTool` |
| A changing tool set | The tools are fixed within one call. You can switch to another set between calls, and the difference is recorded as a system message |
| Steering and follow-up messages | There is no `steer()` or `followUp()`. To add something, wait for this call to end and call again |
| Session log and branches | No entry ids, branches, or session names. The history is the array you pass in |
| Automatic recording after an interruption | `Agent` fills in an "execution status unknown" result for interrupted tool calls; the lightweight loop leaves that decision to the host |
| Automatic continuation after a cutoff | There is no `continueAfterLength`: when the output limit cuts off a text-only reply, the call ends there |

## Related

- [Choosing an entry point](../guide/entry-points.md)
- [Custom tools](tools.md): tool arguments, return values, progress, and cancellation
- [Testing your host without a key](testing.md): `scriptedTransport` drives `runLoop` too
- [Composing your own parts](compose.md): combinations between the lightweight loop and the default `Agent`
- [The event reference](../reference/events.md)
