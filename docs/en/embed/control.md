# Run control: cancelling, steering and background runs

This page covers what the host (the program you write that embeds tau) can do once a prompt is sent: read events while the run is going, cancel it partway, add messages during the run, and keep the run going after the UI closes. It also covers two limits: only one run at a time, and the cap on turns. It is about the default `Agent`; for the lightweight loop, which keeps its own messages, see [The lightweight loop](loop.md).

`agent.prompt()` returns an async iterator. The host reads it with `for await` and draws a bit of the UI for each event it reads:

<!-- snippet: examples/embed/control-runs.ts#read -->
```ts
const { agent } = newAgent([crawlDocs, "The docs have 3 pages."]);
// prompt() returns an async iterator and starts nothing by itself: the run begins with the
// first read, and the loop takes its next step only when you ask for the next event.
for await (const event of agent.prompt("How many pages do the docs have?")) {
	print(event);
}
// The loop is over: the agent is idle and takes the next prompt.
console.log(`idle: ${agent.isIdle}`);
```

```text
assistant_message stopReason: toolUse
tool_start        crawl
tool_update       docs: page 1 of 3
tool_update       docs: page 2 of 3
tool_update       docs: page 3 of 3
tool_result       3 pages fetched.
text_delta        "The docs hav"
text_delta        "e 3 pages."
assistant_message stopReason: stop
agent_end         5 messages
agent_settled     aborted: false
idle: true
```

`newAgent` and `print` in the example are the two functions below. The model is a `scriptedTransport` that replies from a script and needs no key (see [Testing your host without a key](testing.md)). The tool `crawl` fetches in three pages, reports progress once per page, and returns when it receives the abort signal; for how to write such a tool, see [Custom tools](tools.md#reporting-progress-and-responding-to-cancellation).

<!-- snippet: examples/embed/control-runs.ts#helpers -->
```ts
/** The scripted model's first reply in most parts below: one call of the tool. */
const crawlDocs = { toolCalls: [{ name: "crawl", arguments: { site: "docs" } }] };

/** An agent with the tool above and a model that follows `replies`, its text sent 12 characters at a time. */
function newAgent(replies: ScriptedReply[], options: Partial<AgentOptions> = {}) {
	const transport = scriptedTransport(replies, { chunkSize: 12 });
	const agent = new Agent({
		platform: defaultPlatform(),
		model: { id: "scripted" },
		transport,
		tools: [crawl],
		...options,
	});
	return { agent, transport };
}

/** One line for each event of these runs. */
function print(event: AgentEvent): void {
	const name = event.type.padEnd(18);
	if (event.type === "text_delta") console.log(`${name}${JSON.stringify(event.delta)}`);
	else if (event.type === "assistant_message") console.log(`${name}stopReason: ${event.message.stopReason}`);
	else if (event.type === "tool_start") console.log(`${name}${event.toolCall.name}`);
	else if (event.type === "tool_update") console.log(`${name}${event.partialOutput}`);
	else if (event.type === "tool_result") console.log(`${name}${toolResultText(event.result)}`);
	else if (event.type === "agent_end") console.log(`${name}${event.messages.length} messages`);
	else if (event.type === "agent_settled") console.log(`${name}aborted: ${event.aborted}`);
}
```

All the examples on this page come from two scripts you can run directly:

```bash
node examples/embed/control-runs.ts
node examples/embed/control-queues.ts
```

Three things to know about `prompt()` first:

- **Calling `prompt()` starts nothing by itself.** The run begins with the first read. If you call it without iterating, no model request goes out and the agent stays idle.
- **The loop moves at the pace of your reads.** After the kernel hands over an event, it waits for the host to take the next one before taking its next step: it sends no further model request and starts no further batch of tools. Tools that have already started are not affected and keep running. Awaiting a slow operation inside the loop body slows the whole run down.
- **When iteration ends, the agent is already idle.** More precisely, the kernel releases the agent before it yields the last event, `agent_settled`, so by the time `agent_settled` arrives, `agent.isIdle` is already `true`.

`print` covers every event these examples produce. The other host events are `reasoning_delta`, `tool_call_delta` and `user_message`; for their fields, see the [event reference](../reference/events.md).

## Prompts, runs and turns

These three words come up again and again in the rest of this page and in event names, and they mean different things.

| Concept | Scope | Boundary the host sees |
| --- | --- | --- |
| Prompt | One call to `prompt()` or `resume()`, until all the work it leads to is over | `agent_settled`, the last event of the iteration |
| Run | A continuous stretch of work within a prompt, ending with `agent_end` | `agent_end` |
| Turn | One model request, plus the whole batch of tool calls that reply asks for | One `assistant_message`, followed by that batch's `tool_start` and `tool_result` events |

A prompt usually has one run, and a run has one or more turns: each time the model calls a batch of tools, the kernel sends another request with the results, until the model stops calling tools.

A prompt can also have several runs. If the queue has messages again at the moment a run ends (the host called `followUp()` when it received `agent_end`, for example, or an extension sent a message at that point), the kernel starts the next run within the same prompt. So the host may receive more than one `agent_end` in a prompt. There is exactly one `agent_settled`: as long as the iteration does not throw, it is the last event. That also holds when an extension's `input` handler takes over the input; the host then receives only `agent_end` and `agent_settled`. For how to determine the outcome of a prompt from this, see [When things fail](errors.md).

## Leaving the loop early cancels the run

A `break`, `return` or thrown exception inside `for await` tells the kernel that nobody wants the result any more, and it cancels the run:

<!-- snippet: examples/embed/control-runs.ts#early-exit -->
```ts
const { agent, transport } = newAgent([crawlDocs, "never requested"]);
for await (const event of agent.prompt("How many pages do the docs have?")) {
	print(event);
	// `break`, `return` and a throw inside the loop all cancel the run.
	if (event.type === "tool_update") break;
}
// The loop is left only after the tool returned and its result was recorded.
console.log(`idle: ${agent.isIdle}, requests sent: ${transport.requests.length}`);
console.log(`conversation: ${transcript(agent)}`);
```

```text
assistant_message stopReason: toolUse
tool_start        crawl
tool_update       docs: page 1 of 3
idle: true, requests sent: 1
conversation: user, assistant, toolResult "Stopped at page 1 of 3."
```

The tool `crawl` receives the abort signal after the first page and returns. Its return value is recorded as the result of the call as usual, and only then does the `for await` statement end. By the time the loop exits, the wrap-up is done and the agent is idle. The second model request is never sent.

Leaving this way has the same effect as calling `agent.abort()`:

- If the model's reply is streaming when you leave, the part already streamed stays in the conversation as a reply with `stopReason` `"aborted"`.
- Extensions receive `turn_end`, `agent_end` and `agent_settled` as usual and can finish their own cleanup.

The only difference is that the host receives none of the later events, because it is no longer reading. If you need the wrap-up events, call `agent.abort()` and keep reading until iteration ends.

Tools must respond to the abort signal themselves. A tool that ignores the signal makes the `for await` wait until the tool finishes on its own.

## Continuing after the UI closes

A run started with `prompt()` depends on someone reading it. To make a run independent of any reader, use `startPrompt()`: it starts the run immediately and returns a handle. Whoever wants to watch subscribes, and unsubscribes when no longer interested.

<!-- snippet: examples/embed/control-runs.ts#start-prompt -->
```ts
const { agent } = newAgent([crawlDocs, "The docs have 3 pages."]);
// startPrompt() starts the run right away and returns a handle instead of an iterator.
const run = agent.startPrompt("How many pages do the docs have?");
// A listener receives the events from now on. Events that fired before it subscribed are not replayed.
const unsubscribe = run.subscribe((event) => {
	print(event);
	if (event.type === "tool_update") {
		// The window closes: stop listening. Unlike leaving a for-await loop, this cancels nothing.
		unsubscribe();
		console.log("(unsubscribed)");
	}
});
// `done` resolves once the run is over. It rejects when the run threw.
await run.done;
console.log(`idle: ${agent.isIdle}`);
console.log(`answer: ${messageText(agent.messages.at(-1)!)}`);
```

```text
assistant_message stopReason: toolUse
tool_start        crawl
tool_update       docs: page 1 of 3
(unsubscribed)
idle: true
answer: The docs have 3 pages.
```

After unsubscribing, the tool keeps running and the model keeps answering; the result is in `agent.messages`. `startResume()` is the counterpart for `resume()`.

The handle's type is `AgentRun`:

| Member | Behavior |
| --- | --- |
| `done` | A `Promise<void>` that resolves once the run is over. If the run threw an error (exceeding the turn limit, for example), it rejects with that error. Being cancelled is not an error, and `done` resolves as usual |
| `subscribe(listener)` | Registers a listener and returns an unsubscribe function. A listener receives only events after it registered; earlier ones are not replayed. A listener registered after the run is over receives nothing |
| `abort(reason?)` | Cancels the run, with the same effect as `agent.abort()`. Has no effect once the run is over |

Listeners follow different rules from `for await`:

- The run does not wait for listeners. A listener that returns a Promise does not slow the run down.
- With no listener, events are dropped; the kernel does not buffer them. A host that reopens its UI draws the existing conversation from `agent.messages`, then subscribes to later events.
- If a listener throws synchronously or its returned Promise rejects, that listener is removed; the run and the other listeners are unaffected. If the run itself had no error, `done` rejects with the first listener error.
- `done` waits for every Promise returned by listeners to settle, so it can come later than the agent becoming idle: when `agent.isIdle` is already `true` and a new prompt can start, the previous `done` may still be waiting for a slow listener. An async listener that never settles keeps `done` waiting forever.

"Continuing" here is limited to the current process. When the process exits, the run is gone. To save the conversation to disk and pick it up next time, see [Saving and resuming sessions](sessions.md).

## Cancelling: `abort()`

`agent.abort()` only sends the abort signal; it does not wait and does not throw. The run still wraps up normally through `agent_end` and `agent_settled`, so the host reads until iteration ends as usual.

In the example below, the model asks for two tool calls at once. The host cancels while the first call reports progress:

<!-- snippet: examples/embed/control-runs.ts#abort -->
```ts
const twoCalls = {
	toolCalls: [
		{ name: "crawl", arguments: { site: "docs" } },
		{ name: "crawl", arguments: { site: "blog" } },
	],
};
// Tools of one reply run in parallel by default. "sequential" runs them one after the other, so
// the second call has not started when the run is cancelled.
const { agent, transport } = newAgent([twoCalls, "never requested"], { toolExecution: "sequential" });
for await (const event of agent.prompt("Crawl the docs and the blog.")) {
	print(event);
	// abort() only signals. The run still ends through agent_end and agent_settled.
	if (event.type === "tool_update") agent.abort();
}
console.log(`idle: ${agent.isIdle}, requests sent: ${transport.requests.length}`);
```

```text
assistant_message stopReason: toolUse
tool_start        crawl
tool_update       docs: page 1 of 3
tool_result       Stopped at page 1 of 3.
tool_start        crawl
tool_result       Operation aborted
agent_end         5 messages
agent_settled     aborted: true
idle: true, requests sent: 1
```

Where each part ends up after cancelling:

| State at cancellation | Result |
| --- | --- |
| A model request is in progress | The transport (the function that sends a request to the model and streams the reply back) receives the signal. The transports in `@yophon/tau-providers` and `scriptedTransport` stop there and report that the request was cancelled; the kernel keeps what has already streamed as a reply with `stopReason` `"aborted"`. If a transport you wrote ignores the signal and returns a complete reply as usual, that reply is recorded as returned, and `aborted` on `agent_settled` is still `true` |
| A tool is running | The tool receives the signal through the second argument of `execute`. The kernel waits for it to return and records whatever it returns. The kernel never forcibly stops a tool |
| A tool call has not started yet | It is not run. The host still receives its `tool_start`, followed by an error result, usually `Operation aborted`. Calls that would not have run anyway (the tool does not exist, the arguments cannot be parsed, an extension blocked it) still get their own error results |
| An approval question is waiting for the user's answer | The ask function receives the signal through its second argument, and the host uses it to withdraw the prompt. See [Approvals](approvals.md) |
| Queued steering and follow-up messages | They stay in the queue and do not enter the conversation. See [The queues after cancelling](#the-queues-after-cancelling) below |

Three more points:

- Every tool call in a reply that completed normally has a result, written in the order the model issued the calls. Cancelled or failed replies are the exception: even if they already contain tool calls, those calls are not run and have no results.
- After cancelling, no further model request is sent.
- `aborted` on `agent_settled` is `true`. Check this field, not the `stopReason` of the last reply, to tell whether the prompt was cancelled.

Calling `abort()` while the agent is idle has no effect.

You can also use your own signal: the last argument of `prompt()`, `resume()`, `startPrompt()` and `startResume()` is an abort signal. You can pass a standard `AbortSignal` directly, and firing it has the same effect as calling `agent.abort()`.

The cancelled partial reply stays in `agent.messages`, and the host can show it as usual. The kernel leaves it out of the next request, so the model does not see it; see [When things fail](errors.md#the-model-does-not-see-failed-or-cancelled-replies).

## Adding messages during a run: `steer()` and `followUp()`

The run is not over yet, and the user types another line. There are two ways to send that line:

| | `agent.steer(content)`: steering message | `agent.followUp(content)`: follow-up message |
| --- | --- | --- |
| When it enters the conversation | After the current turn ends, before the next model request | When the model stops calling tools and the run would otherwise end |
| Use | Correct what is being done: "Only look at Windows" | Queue the next thing: "When you're done, check the test command too" |

Neither interrupts what is in progress. The reply of the current turn is written in full and the whole batch of tools finishes before a steering message gets its turn.

<!-- snippet: examples/embed/control-queues.ts#steer-followup -->
```ts
const agent = newAgent([read("package.json"), read("README.md"), echo("Answer"), echo("Second answer")]);
let sent = false;
for await (const event of agent.prompt("Does the README's start command still work?")) {
	print(event);
	// The first tool reports progress: it is running. The user types two more messages now.
	if (event.type === "tool_update" && !sent) {
		sent = true;
		// A follow-up waits until the model has nothing left to do for the current question.
		await agent.followUp("Then check the test command too.");
		// Steering does not wait that long: it is delivered before the model's next request.
		await agent.steer("Only look at Windows.");
	}
}
```

In the script, the model reads one file in each of two turns and then answers; each text reply quotes the last message it received. Both messages are sent while the first tool is running (when it reports progress). In the output, `[tool]` is the tool's progress, `[delivered]` is a `user_message` event, and `[model]` is the model's text reply:

```text
[tool] reading package.json
[delivered] Only look at Windows.
[tool] reading README.md
[model] Answer, after reading "(contents of README.md)".
[delivered] Then check the test command too.
[model] Second answer, after reading "Then check the test command too.".
[agent_end]
[agent_settled] aborted: false
```

The steering message is delivered as soon as the first tool finishes, so when the model reads the second file it already knows to look only at Windows. The follow-up message waits until the model has given its answer, and the model then answers it. The whole thing is one run, with a single `agent_end`.

What the two methods have in common:

- They take the same input as `prompt()`: a string, or an array of text and image blocks.
- They return `Promise<"queued" | "handled">`. `"queued"` means the message was queued; `"handled"` means an extension's `input` handler took over the input and it was not queued.
- When a message actually enters the conversation, the host receives a `user_message` event. Queuing produces no event.
- They only work while a run is in progress. Called while the agent is idle, or just as the run has ended, they reject with a `TauError` whose `code` is `"not_running"`, and nothing is queued. Use `prompt()` instead.
- If an extension's `input` handler throws, only that one call rejects with the error; the run in progress is not affected.
- A message that enters the conversation carries an `origin` field with the value `"steer"` or `"followUp"`; a message submitted by `prompt()` has `"prompt"`. It is stored in the session with the message and is not sent to the model.
- When both queues have messages, steering messages go first.
- You can also queue while a prompt's input is still passing the `input` handlers. If a handler then takes that input over, there is no run to deliver the queue, and the messages wait for the next prompt.

How many queued messages are delivered at once is set by two constructor options:

| Option | Value | Behavior |
| --- | --- | --- |
| `steeringMode` | `"one-at-a-time"` (default) | Delivers only one steering message after each turn; the model responds to them one by one |
| | `"all"` | Delivers all queued steering messages at once; the model responds to them together |
| `followUpMode` | `"one-at-a-time"` (default), `"all"` | The same, for follow-up messages |

## The queues after cancelling

Cancelling does not clear the queues. Messages that were not delivered stay where they are, and if you do nothing, they enter the conversation during the next `prompt()`, when the user has most likely forgotten sending them. The usual approach is to take them back when the run ends and put them back in the input box:

<!-- snippet: examples/embed/control-queues.ts#clear-queue -->
```ts
const agent = newAgent([read("package.json"), "never requested"]);
for await (const event of agent.prompt("Does the README's start command still work?")) {
	print(event);
	if (event.type === "tool_update") {
		await agent.steer("Only look at Windows.");
		await agent.followUp("Then check the test command too.");
		agent.abort();
	}
}
// Neither message was delivered. Left alone, both would enter the conversation during the next
// prompt. clearQueue() empties the queues and returns what was in them, for the host to put back
// into its input box.
console.log(`queued: ${agent.hasQueuedMessages()}`);
const { steering, followUp } = agent.clearQueue();
console.log(`steering: ${steering.map(messageText).join(" | ")}`);
console.log(`followUp: ${followUp.map(messageText).join(" | ")}`);
console.log(`queued: ${agent.hasQueuedMessages()}`);
```

```text
[tool] reading package.json
[agent_end]
[agent_settled] aborted: true
queued: true
steering: Only look at Windows.
followUp: Then check the test command too.
queued: false
```

| Method | Behavior |
| --- | --- |
| `agent.hasQueuedMessages()` | Whether either queue still has messages |
| `agent.clearQueue(take?)` | Empties both queues and returns `{ steering, followUp }`, each an array of messages. Given `take` (a predicate), it takes out only the messages `take` accepts; the rest stay queued in their original order |
| `agent.clearSteeringQueue()` | Empties only the steering queue and returns the removed messages as an array |
| `agent.clearFollowUpQueue()` | Empties only the follow-up queue and returns the removed messages as an array |

Besides the user's steering and follow-up messages, the queues may hold custom messages an extension queued (`role: "custom"`), such as the result of a background task that ended during the run. The user did not type them, so do not put them back in the input box, and do not drop them either: first take out only the user's with `agent.clearQueue((message) => message.role === "user")`; once the run has ended, take out the rest with `agent.clearQueue()` and write each one into the session as it is with `await agent.appendMessage(message)`, so the model sees them in the next run. While a run is still going, leave them queued for that run. When the host takes out a message an extension queued with `trySendMessage` and does not write it back before the next prompt, the extension gets `TauError("cancelled")`; the same happens to one taken out with the last two methods.

## Only one run at a time

An agent is held by only one operation at a time. If you prompt again before the previous prompt has ended, the kernel refuses the second one rather than queuing it:

<!-- snippet: examples/embed/control-runs.ts#busy -->
```ts
const { agent } = newAgent(["First answer.", "Second answer."]);
const first = agent.startPrompt("First question.");
// The first run holds the agent. A second one is refused, not queued.
const second = agent.startPrompt("Second question.");
try {
	await second.done;
} catch (error) {
	if (error instanceof TauError) console.log(`second run: ${error.code}: ${error.message}`);
}
// To add to a run in progress use steer() or followUp(); to ask next, wait for the run to end.
await first.done;
await agent.startPrompt("Second question.").done;
console.log(`answers: ${agent.messages.filter((message) => message.role === "assistant").length}`);
```

```text
second run: busy: prompt() while prompt holds the agent
answers: 2
```

- The error is a `TauError` with `code` `"busy"`. With `startPrompt()` it makes `done` reject; with `prompt()` it is thrown on the first read.
- The run in progress is unaffected and still holds the agent.
- Three operations hold the agent: `prompt()`, `resume()`, and `moveLeaf()`, which switches session branches. While any one of them is in progress, the other two also get `busy`.
- You can prompt when `agent.isIdle` is `true`. To add to a run in progress, use `steer()` or `followUp()`.

To handle several conversations in parallel, give each conversation its own agent.

## Turn limit: `maxTurnsPerPrompt`

By default there is no limit, and the model can keep calling tools. Pass `maxTurnsPerPrompt` when constructing the agent: once the turns completed in a prompt reach that number and the model needs to be requested again, the kernel sends no request and throws a `TauError` with `code` `"max_turns"` instead:

<!-- snippet: examples/embed/control-runs.ts#max-turns -->
```ts
// The scripted model calls the tool in each of its first two replies. With a cap of two turns
// the third request, which would bring the answer, is never sent.
const { agent, transport } = newAgent([crawlDocs, crawlDocs, "The docs have 3 pages."], { maxTurnsPerPrompt: 2 });
try {
	for await (const _event of agent.prompt("How many pages do the docs have?")) {
		// Two turns run here.
	}
} catch (error) {
	if (error instanceof TauError) console.log(`${error.code}: ${error.message}`);
}
// Everything up to the limit is in the conversation, and the agent is idle.
console.log(`idle: ${agent.isIdle}, requests sent: ${transport.requests.length}`);
console.log(`conversation: ${transcript(agent)}`);
// resume() runs the loop on the conversation as it stands, with a fresh budget of turns.
for await (const _event of agent.resume()) {
	// The model answers the last tool result.
}
console.log(`answer: ${messageText(agent.messages.at(-1)!)}`);
```

```text
max_turns: Prompt exceeded 2 turns without completing
idle: true, requests sent: 2
conversation: user, assistant, toolResult "3 pages fetched.", assistant, toolResult "3 pages fetched."
answer: The docs have 3 pages.
```

- The error is thrown from `for await` (with `startPrompt()`, `done` rejects). The host receives neither `agent_end` nor `agent_settled` for this run; extensions receive both, with this error in the event's `error`.
- The messages produced before the limit are all in the conversation, and the agent is idle again.
- Queued steering and follow-up messages stay in the queue.
- When a prompt has several runs, they share this limit.
- It counts turns, not requests. A turn that an extension reruns after a failure (retries, compaction after overflow) is not counted again, so the actual number of model requests can exceed the limit.

`agent.resume()` submits no new user message and requests the model again on the existing conversation, with the turn count starting from zero. It suits a conversation that ends in a state waiting for the model to answer: a tool result cut off by the limit, as above, or retrying after a failed or cancelled request. When the conversation is empty, or its last reply finished normally, and no message is queued either, there is nothing to resume: it throws a `TauError` with `code` `"invalid_state"` and sends no request.

## Ctrl+C in a command-line program

In a Node command-line program, Ctrl+C usually means one of two things: during a run, cancel this answer; while idle, quit the program. The notes assistant example handles it in two places. The terminal (`examples/embed/terminal.ts`) passes the key press to the host:

<!-- snippet: examples/embed/terminal.ts#sigint -->
```ts
// Ctrl+C reaches the process as SIGINT because this readline interface has no `output` and so
// is not in terminal mode. With `output: process.stdout` on a terminal, readline reads the keys
// itself: Ctrl+C then fires the interface's own "SIGINT" event (listen with input.on("SIGINT")),
// and without a listener there readline closes the input.
onInterrupt: (handler) => {
	process.on("SIGINT", handler);
},
```

The host (`examples/embed/assistant.ts`) decides what to do:

<!-- snippet: examples/embed/assistant.ts#cancel -->
```ts
terminal.onInterrupt(() => {
	// abort() cancels the run in progress: the model request, the running tools and an open approval
	// question all receive the signal. The run then ends normally (agent_settled says `aborted`),
	// and the agent is ready for the next question.
	if (!agent.isIdle) agent.abort();
	else terminal.close();
});
```

Some notes:

- Once the process has a `SIGINT` listener, Node no longer exits on Ctrl+C by itself, so the host must end the program while idle. The example closes the readline input; the waiting `readLine()` then gets `undefined`, the main loop ends, and the program closes the registry and ends on its own. See [the standard assembly](standard-assembly.md#closing).
- **readline may intercept Ctrl+C.** The example creates its readline interface with only `input`, so the interface is not in terminal mode, and the operating system turns Ctrl+C into a `SIGINT` for the process. If you pass `output: process.stdout` and it is a terminal, or set `terminal: true`, readline enters terminal mode and reads the keys itself: Ctrl+C no longer reaches `process.on("SIGINT")`. Instead it fires the interface's own `"SIGINT"` event, and when the interface has no listener for that event, readline closes the input. In that setup use `rl.on("SIGINT", handler)` instead.
- If Ctrl+C comes while an approval question is open, `abort()` sends the abort signal to the question function, which should take the prompt back; see [Approvals](approvals.md).

## Where a line of input goes in a command-line host

A command-line host reads one line at a time, and the same line means different things at different moments. While an approval question is open, it is the answer. While a run is in progress, it is a steering message. Otherwise it is a new prompt. The following comes from `examples/embed/control-cli.ts`, where the user is a script that "types" at chosen moments:

<!-- snippet: examples/embed/control-cli.ts#route -->
```ts
/** Set while an approval question waits for its answer. */
let answerApproval: ((line: string) => void) | undefined;
/** The prompt being shown, until its event loop has ended. */
let running: Promise<void> | undefined;

const ask: ApprovalHandler = (request, signal) =>
	new Promise((resolve) => {
		process.stdout.write(`[approval] Allow ${request.toolName}(${JSON.stringify(request.args)})? (y/n) `);
		answerApproval = (line) => {
			answerApproval = undefined;
			resolve(line.trim().toLowerCase() === "y");
		};
		// Cancelled while the question is open: take it back, so the next line is not read as an answer.
		signal?.addEventListener("abort", () => {
			answerApproval = undefined;
			resolve(false);
		});
		userTypes("approval");
	});

/** The run may be over while its last events are still being shown: the line is then the next prompt. */
async function steer(line: string, shown: Promise<void>): Promise<void> {
	try {
		await agent.steer(line);
	} catch (error) {
		if (!(error instanceof TauError && error.code === "not_running")) throw error;
		await shown;
		onLine(line);
	}
}

/** Called with every line the user enters. */
function onLine(line: string): void {
	// An open approval question takes the line as its answer.
	if (answerApproval) answerApproval(line);
	// During a run the line steers it: the model reads it before its next request.
	else if (running) void steer(line, running);
	// Otherwise it is a new prompt. Do not await the run here: lines keep coming while it runs.
	else running = show(agent.prompt(line)).finally(() => (running = undefined));
}
```

Three things to note:

- To tell whether a run is in progress, use the host's own `running`, which is cleared only after the event loop has been read to the end. `agent.isIdle` is already `true` before the last event, `agent_settled`, is emitted. If you check that instead, a line that arrives before the event loop has been read to the end is taken as a new prompt and interleaves with the prompt that is still finishing.
- For a line that arrives after the run has ended but before `running` is cleared, `steer()` rejects with `not_running`. The `steer` function waits until the event loop has been read to the end and then hands the line back to `onLine`, which makes it the next prompt.
- Do not `await` the new prompt inside `onLine`. The loop that reads input has to keep going, so that what the user types during a run can become steering messages.

When a run ends, the queue may still hold steering and follow-up messages that were never sent: when the run was cancelled, they do not enter the conversation (see "The queues after cancelling" above). After the event loop of each prompt has been read to the end, the example takes them out and shows them to the user, who decides whether to type them again:

<!-- snippet: examples/embed/control-cli.ts#leftover -->
```ts
// The run is over. A cancelled run leaves undelivered messages in the queue, and the
// next prompt would send them. Take them out and show them, so the user can type them again.
const { steering, followUp } = agent.clearQueue();
for (const message of [...steering, ...followUp]) console.log(`[not sent] ${messageText(message)}`);
```

In the output, the user adds a remark while the first prompt runs; the model reads it before its next request, and the deletion that follows asks the user first. While the second prompt runs, the user adds a remark and then presses Ctrl+C. That remark is never sent, and it is shown after the run ends:

```text
> Clean up the build folder.
[tool] listing build
(typed) Keep the log files.
[steering delivered] Keep the log files.
Noted: "Keep the log files."
[approval] Allow delete_files({"paths":["build/app.js"]})? (y/n) y
Deleted build/app.js and kept the log.
> Now the cache folder.
[tool] listing cache
(typed) Skip hidden files.
^C
[cancelled]
[not sent] Skip hidden files.
```

## Related

- [When things fail](errors.md): how the host determines the outcome of a prompt after a request fails, is cut off or is cancelled
- [Custom tools](tools.md): how a tool responds to the abort signal and reports progress
- [Approvals](approvals.md): how to withdraw a question that is waiting when the run is cancelled
- [Testing your host without a key](testing.md): testing cancellation and steering with a script
- [Event reference](../reference/events.md): the fields and order of each event
