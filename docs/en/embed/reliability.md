# Retries and compaction

Model services rate-limit, time out and drop connections, and conversations grow until they exceed the model's context window. The kernel itself neither retries nor compacts; each of these is the job of an extension. This page explains how to install them, what options each one has, and, once retries are installed, **how the host should determine the final outcome of a prompt**. That last point is the easiest to get wrong, so it comes first.

With the [standard assembly](standard-assembly.md), both extensions are installed by default. To install them yourself, write the following, taken from `examples/embed/reliability-retry.ts`. `createRetry` and the type `RetryEvent` come from `@yophon/tau-ext-retry`; `Agent`, `ExtensionRegistry`, `defaultPlatform` and the type `ChatTransport` come from `@yophon/tau-kernel`. `trace` is an array of strings in the example that records what happens, in order:

<!-- snippet: examples/embed/reliability-retry.ts#install -->
```ts
// The retry events reach the host through this callback. They are not in the agent's event stream.
const onEvent = (event: RetryEvent): void => {
	if (event.type === "auto_retry_start") {
		trace.push(`retry ${event.attempt}/${event.maxAttempts} in ${event.delayMs} ms: ${event.errorMessage}`);
	} else {
		trace.push(`retry end: ${event.success ? "recovered" : `gave up (${event.finalError})`}`);
	}
};

async function agentWith(transport: ChatTransport, fallback?: { transport: ChatTransport; model: string }) {
	const retry = createRetry({
		// Up to 3 retries; the first waits baseDelayMs, each later one twice as long. The waits are
		// real (Platform.sleep), so this example shortens the default of 2000 ms.
		retry: { maxRetries: 3, baseDelayMs: 10 },
		// Optional: the models to move to once the retries on the current one are spent.
		...(fallback
			? {
					fallback: {
						routes: [{ ...fallback, label: `backup/${fallback.model}` }],
						onSwitch: (event) => trace.push(`switch ${event.from} -> ${event.to} (${event.reason})`),
					},
				}
			: {}),
		onEvent,
	});
	// createRetry() returns an object; the extension is its `extension` member. It goes last in
	// the list, after every other extension.
	const registry = await ExtensionRegistry.load([retry.extension], { strict: true });
	return new Agent({ platform: defaultPlatform(), model: { id: "main" }, transport, extensions: registry });
}
```

## How the host reads the final outcome

When a model request fails while its reply is being read, the kernel does not throw. It records the failure as a reply whose `stopReason` is `"error"` and hands it to the host in an `assistant_message` event. **With the retry extension installed, that failed reply is not necessarily the final outcome**: the extension removes it from the context, waits a while, and runs the turn again. So the host first receives a failed reply, and only later the result of the retry.

The right way is to remember only the last reply inside the event loop and decide after the loop ends. The wrong way is to draw a conclusion as soon as a failed reply appears.

<!-- snippet: examples/embed/reliability-retry.ts#outcome -->
```ts
type Outcome = { status: "answered"; text: string } | { status: "failed"; error: string } | { status: "cancelled" };

/** Right: follow the run to its end, then read the last reply the model gave. */
async function ask(agent: Agent, input: string): Promise<Outcome> {
	// The text of the replies that stand, and the text of the reply being streamed right now.
	let text = "";
	let streaming = "";
	let last: AssistantMessage | undefined;
	let aborted = false;
	for await (const event of agent.prompt(input)) {
		trace.push(describe(event));
		if (event.type === "text_delta") streaming += event.delta;
		if (event.type === "assistant_message") {
			// Remember the reply and decide nothing yet: a failed attempt may be run again.
			last = event.message;
			// What a failed attempt streamed before it failed is not part of the answer: only the
			// text of a reply that did not fail is kept.
			if (event.message.stopReason !== "error") text += streaming;
			streaming = "";
		}
		if (event.type === "agent_settled") aborted = event.aborted;
	}
	// The run is over. Cancelled or not is agent_settled's flag; failed or not is the last reply's stopReason.
	if (aborted) return { status: "cancelled" };
	if (last?.stopReason === "error") return { status: "failed", error: last.errorMessage ?? "Model request failed" };
	return { status: "answered", text };
}

/** Wrong: treat the first failed attempt as the result. Leaving the loop cancels the run, so no retry happens. */
async function askAndGiveUpEarly(agent: Agent, input: string): Promise<Outcome> {
	for await (const event of agent.prompt(input)) {
		if (event.type === "assistant_message" && event.message.stopReason === "error") {
			return { status: "failed", error: event.message.errorMessage ?? "Model request failed" };
		}
	}
	return { status: "answered", text: "" };
}
```

The rules:

- **Whether it failed**: after the loop ends, look at the `stopReason` of the message in the last `assistant_message` event. If it is `"error"`, the prompt failed, and `errorMessage` gives the reason.
- **Whether it was cancelled**: look at `aborted` on the `agent_settled` event.
- **Do not throw or break out inside the loop.** Leaving the `for await` cancels the run, and no retry happens at all.

Here is the full sequence of events for a reply that breaks off halfway through streaming and then succeeds on retry. Among the indented lines, those starting with `retry` come from the retry extension's callback; the rest are host events:

```text
A reply that breaks off, then succeeds
  text_delta "The capital of Fr"
  assistant_message stopReason=error (stream was interrupted)
  retry 1/3 in 10 ms: stream was interrupted
  text_delta "The capital of France is Paris."
  retry end: recovered
  assistant_message stopReason=stop
  agent_end, last message: assistant
  agent_settled aborted=false
  => answered: "The capital of France is Paris."
```

Reading the same kind of failure the wrong way reports a failure after a single request:

```text
The same kind of failure, read the wrong way
  => failed: HTTP 429: rate limit exceeded
  model requests: 1
```

This rule holds for every way a run can end, including those that do not finish with a model reply (a tool asks to end the run, or an extension takes over the input). What each `stopReason` means, why you should not read the last message in `agent_end`, and when `prompt()` throws directly are covered in [When things fail](errors.md) and not repeated here.

### Partial text from a failed attempt

Replies arrive as a stream. An attempt can fail after it has already produced some text, and that text has already reached the host through `text_delta` events; on retry, the model answers again from the start. The host has to deal with this partial text itself:

- Hosts that collect text in a buffer before showing it: keep "the reply being streamed" separate from "the replies that stand". When `assistant_message` arrives, merge the reply into the latter if it did not fail, and discard it if it did. The `ask()` above does exactly this. Do not clear all the text on a failure: a prompt can have several turns, and the text of earlier turns that stand should be kept, as in the output at the end of [Which failures are retried](#which-failures-are-retried).
- Hosts that append text directly to a terminal or UI: what has been shown cannot be taken back. When the retry-start callback arrives, you can start a new line saying a retry is under way. The notes assistant example (`examples/embed/assistant.ts`) does this.

The failed reply that was retried stays in the session record, but no longer appears in the context sent to the model.

### Which failures are retried

| Failure | Retried |
|---|---|
| Rate limiting (HTTP 429), server errors (500, 502, 503, 504 and so on), service overloaded | Yes |
| Network request failed, connection refused, timeout, reply stream interrupted | Yes |
| Invalid key or no permission (401, 403) | No |
| Quota used up, account in arrears | No |
| Request exceeds the context window | No; the compaction extension handles it, see below |
| Other errors (a malformed request returning 400, for example) | No |

This table is a summary. The actual decision has two steps: if the transport attaches a classification to the failure, that is used; if not, the error text is matched against a fixed set of patterns (such as `rate limit`, `overloaded`, `fetch failed`, `timeout`, `ECONNRESET`, and a standalone `429` or `503`). So an error thrown by a transport you wrote is retried only if its text matches one of these patterns. For the full set of patterns, see [`packages/providers/src/shared/retry.ts`](../../../packages/providers/src/shared/retry.ts).

**A failure that cannot be retried does not start retrying.** If it is the first failure of the prompt, the host normally receives no retry events (the exception is a service that asks for too long a wait; see below): it gets a failed reply directly, and the run ends (or, with a fallback model configured, the agent may switch models instead; see below). If it comes after some retries, the host receives an `auto_retry_end` with `success` set to `false`.

```text
A failure that is not transient: no retry and no retry event
  assistant_message stopReason=error (HTTP 401: invalid API key)
  agent_end, last message: assistant
  agent_settled aborted=false
  => failed: HTTP 401: invalid API key

A request that keeps failing: the retries run out
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 1/3 in 10 ms: HTTP 429: rate limit exceeded
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 2/3 in 20 ms: HTTP 429: rate limit exceeded
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 3/3 in 40 ms: HTTP 429: rate limit exceeded
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry end: gave up (HTTP 429: rate limit exceeded)
  agent_end, last message: assistant
  agent_settled aborted=false
  => failed: HTTP 429: rate limit exceeded
```

The first part is a failure that cannot be retried; the second is a request whose retries run out. In the next one, the first turn (the model says something and calls a tool) succeeds, and the second turn fails once and then succeeds on retry. The final text includes what the model said in the first turn:

```text
The second turn of a run fails once: the first turn's text is kept
  text_delta "Let me look that up. "
  assistant_message stopReason=toolUse
  tool_start look_up
  tool_result look_up
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 1/3 in 10 ms: HTTP 429: rate limit exceeded
  text_delta "It is Paris."
  retry end: recovered
  assistant_message stopReason=stop
  agent_end, last message: assistant
  agent_settled aborted=false
  => answered: "Let me look that up. It is Paris."
```

## Retry extension options

`createRetry(options)` comes from `@yophon/tau-ext-retry`. It returns an object, `{ extension }`. What goes into the registry is `.extension`, not the return value itself.

| Option | Default | Meaning |
|---|---|---|
| `retry.enabled` | `true` | Whether to retry. With `false`, nothing is retried, but the fallback models below still apply |
| `retry.maxRetries` | `3` | The most retries for one failure. This counts retries, not including the first request |
| `retry.baseDelayMs` | `2000` | Milliseconds to wait before the first retry. Each later wait doubles: 2 s, 4 s, 8 s |
| `retry.maxAgentDelayMs` | `60000` | The cap on a single wait |
| `fallback.routes` | None | The list of fallback models, each `{ transport, model, label }`; see below. A switch happens only while this run has received no stream event from any model: once the model has answered one turn (by calling a tool, for example), a later failure never sends a single request to a fallback model |
| `fallback.on` | All five | Which failure reasons switch to a fallback model: `"rate_limit"`, `"overloaded"`, `"network"`, `"auth"`, `"billing"`. A failure whose reason is not recognized never switches, for example `HTTP 400` |
| `fallback.onSwitch(event)` | None | Called on a switch; `event` is `{ from, to, reason, message }`. `from` is `<provider>/<model>`, for example `openai-compat/main-model`; `to` is the `label` of the fallback route |
| `onEvent(event)` | None | Receives retry events; see below |

`options` can also be a function, called each time the options are needed. This suits hosts whose settings change between runs.

A few rules:

- **The waits are real time.** They go through the platform's `sleep` and start at 2 seconds by default. In tests, set `baseDelayMs` low.
- **No `sleep` on the platform, no retries.** `defaultPlatform()` provides it. If a platform you wrote does not provide `sleep`, the retry extension installs but never retries (fallback models still work).
- **When the service says how long to wait, follow it.** If the response has a `retry-after-ms` or `Retry-After` header (the former takes precedence), it replaces the backoff delay. If it exceeds `maxAgentDelayMs`, there are no more retries, and the `finalError` of `auto_retry_end` is `Server requested <N>s retry delay (max: <M>s)`. When this is the first failure, the event has `attempt` 0 and no `auto_retry_start` came before it. This check applies only when `maxAgentDelayMs` is greater than 0.
- **A wait can be cancelled.** When the user cancels the run, the wait ends at once and the run ends as cancelled.
- **It must go last in the registry.** It decides whether to redo a turn after the other extensions have handled it. With the compaction extension, compaction comes first and retries last.
- **Only failures thrown from the reply stream are retried.** A transport is a function that returns an async iterator. If you write your own, throw failures during iteration (in a transport written as an `async function*`, a `throw` in the function body does this). If the transport function throws synchronously at the moment it is called, before it returns an iterator, the error is thrown from `agent.prompt()`. It neither becomes a failed reply nor gets retried.

### Retry events

Retry events are not among the events `agent.prompt()` yields; you receive them through the `onEvent` callback. The callback is called synchronously during the run, and its order relative to host events is the order shown in the output above.

| Event | Fields | When |
|---|---|---|
| `auto_retry_start` | `attempt` (which retry, starting at 1), `maxAttempts`, `delayMs`, `errorMessage` | After deciding to retry, before the wait begins |
| `auto_retry_end` | `success`, `attempt`, `finalError?` | When this group of retries ends: success, retries used up, or cancelled; `attempt` 0 means the service asked for too long a wait and nothing was retried |

Note when `auto_retry_end` arrives: on success, it comes only after the retried answer has finished streaming, immediately followed by that answer's `assistant_message`. So do not use it to decide that the answer can start showing. When cancelled, `finalError` is `Retry cancelled`.

With the standard assembly, this callback goes in `createAssembly({ retry: { retry: { … }, onEvent } })`. Note the two levels of `retry`: the outer one is the standard assembly's option name, the inner one holds the backoff parameters.

### Fallback models

`fallback.routes` lists the models to try, in order, after the main model. A switch happens when the retries on the current model are used up (or the failure is not retried in the first place), the failure reason is in `fallback.on`, and no stream event has been received from any model during this run yet. The last condition keeps two models from taking over each other's tool calls within one run. It counts "the transport delivered an event", not "text appeared in the UI": if the model streams only reasoning content or an empty text chunk and then breaks off, that counts as output, and no switch happens after that.

That last condition rules out the most common kind of failure midway: the model first calls a tool in one turn, and only the later requests start to fail (a series of 503s, say). By then the first turn's reply has streamed from the main model, so once the retries are used up the run fails, and the fallback model is never asked even once:

```text
A later turn fails: the fallback model is not asked
  assistant_message stopReason=toolUse
  tool_start look_up
  tool_result look_up
  assistant_message stopReason=error (HTTP 503: service unavailable)
  retry 1/3 in 10 ms: HTTP 503: service unavailable
  assistant_message stopReason=error (HTTP 503: service unavailable)
  retry 2/3 in 20 ms: HTTP 503: service unavailable
  assistant_message stopReason=error (HTTP 503: service unavailable)
  retry 3/3 in 40 ms: HTTP 503: service unavailable
  assistant_message stopReason=error (HTTP 503: service unavailable)
  retry end: gave up (HTTP 503: service unavailable)
  agent_end, last message: assistant
  agent_settled aborted=false
  => failed: HTTP 503: service unavailable
  requests to the fallback model: 0
```

The reason for the failure must also be recognized. The transport may attach it; otherwise the HTTP status code decides: 401 and 403 are `"auth"`, 402 is `"billing"`, 429 is `"rate_limit"` (`"billing"` when the body talks about billing), 500, 502, 503, 504, 520, 524 and 529 are `"overloaded"`, and any other status does not switch. Without a status code the error text decides, using the same table as retries: every text that is retried has a reason, with failed connections and timeouts being `"network"`; in addition, wording about an invalid key is `"auth"`, and wording about billing is `"billing"`.

```text
The same, with a fallback model
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 1/3 in 10 ms: HTTP 429: rate limit exceeded
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 2/3 in 20 ms: HTTP 429: rate limit exceeded
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 3/3 in 40 ms: HTTP 429: rate limit exceeded
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry end: gave up (HTTP 429: rate limit exceeded)
  switch scripted/main -> backup/backup (rate_limit)
  text_delta "Hello from the backup model."
  assistant_message stopReason=stop
  agent_end, last message: assistant
  agent_settled aborted=false
  => answered: "Hello from the backup model."
```

Each run starts again from the main model; a switch does not carry over to the next prompt. Because the default switch reasons include `"auth"` and `"billing"`, once a fallback model is configured, an invalid key on the main model also causes a switch.

### Continuing on another model after a failure midway

To let another model carry on after a run fails midway, the host does it itself: an extension changes where a single request goes in the `prepare_request` event, and then the host calls `agent.resume()`. `prepare_request` fires before each model request. When a handler returns `{ transport?, model? }`, this one request goes to the given transport and model name; when it returns `undefined`, nothing changes. The agent's own model and transport stay as they are, and the next request starts from them again. The following comes from `examples/embed/reliability-retry.ts`; `ask()` is the function from earlier on this page that reads the outcome, and `withFallback()` returns the retry extension with a fallback model shown above, `failsAfterTool()` is a script that calls a tool once and then answers every request with a 503, and `trace` and `describe()` record the events. The snippet sits inside a function of the example, hence the `return`:

<!-- snippet: examples/embed/reliability-retry.ts#continue-elsewhere -->
```ts
// Where the next requests go, while the host wants them somewhere else.
let reroute: { transport: ChatTransport; model: string } | undefined;
// A prepare_request handler may send one request to another transport and model. The agent's own
// model and transport stay as they are. Register it before the retry extension.
const routing: Extension = (api) => {
	api.on("prepare_request", () => reroute);
};
const registry = await ExtensionRegistry.load([routing, withFallback().extension], { strict: true });
const agent = new Agent({
	model: { id: "main" },
	transport: failsAfterTool(),
	tools: [lookUp],
	extensions: registry,
});

const outcome = await ask(agent, "What is the capital of France?");
if (outcome.status !== "failed") return outcome;
// The run failed after its tool call. resume() runs the loop again on the conversation as it
// stands, without a new user message; while `reroute` is set its requests go to the backup model.
reroute = { transport: backup, model: "backup" };
try {
	for await (const event of agent.resume()) trace.push(describe(event));
} finally {
	reroute = undefined;
}
```

`resume()` submits no new user message and continues requesting the model on the existing conversation. The failed reply at the end of the conversation stays in the record, and the kernel leaves it out when it builds a request. With the standard assembly, put this extension in `assembly.load([routing])`; it is then placed before the retry extension. The example first fails as in the previous section, and then the backup model carries on:

```text
Continuing the failed run on another model
  (the first run fails as above)
  text_delta "It is Paris, says the backup model."
  assistant_message stopReason=stop
  agent_end, last message: assistant
  agent_settled aborted=false
  => answered: "It is Paris, says the backup model."
  the backup model was asked for: backup
```

To use another model from now on rather than only for this continuation, call `agent.setModel(model, { transport })`.

## Context compaction

As a conversation keeps growing, it eventually exceeds the model's context window. When the context nears that limit, the compaction extension hands the older messages to the model to be condensed into a summary, and later requests use the summary in place of those messages. The original entries stay in the session; they are just no longer sent to the model.

The example below triggers compaction with a very small window. It comes from `examples/embed/reliability-compaction.ts` and uses two fake models, one to answer questions and one to write summaries:

<!-- snippet: examples/embed/reliability-compaction.ts#models -->
```ts
/** A reply of about 300 tokens, so that two of them nearly fill the small context window below. */
const longAnswer = (topic: string): string => `${topic}: ${"details ".repeat(150)}end.`;

// The agent's model: one reply for each of the five questions asked below.
const transport = scriptedTransport([
	longAnswer("Paris"),
	longAnswer("Lyon"),
	"Marseille is on the Mediterranean.",
	longAnswer("Nice"),
	"Lille is in the north.",
]);
// Summaries are requests to a model too. Here they go to a model of their own, which answers
// every request with the same text. One compaction can make more than one summary request.
const summaries = scriptedTransport(Array.from({ length: 8 }, () => "The user asked about French cities."));
```

Install the compaction extension (`createCompaction` and the type `CompactionEvent` come from `@yophon/tau-ext-compaction`):

<!-- snippet: examples/embed/reliability-compaction.ts#install -->
```ts
// What the compactions of a run report: called inside the run, in order with the agent's events.
const onEvent = (event: CompactionEvent): void => {
	if (event.type === "compaction") {
		console.log(`[compaction: ${event.reason}] ${event.result.tokensBefore} tokens before`);
	} else if (event.type === "compaction_failed") {
		console.log(`[compaction failed: ${event.reason}] ${event.errorMessage ?? "cancelled"}`);
	}
};

const compaction = createCompaction({
	onEvent,
	// Optional. Without it the summary requests go to the agent's own model and transport.
	summaryModel: { transport: summaries, model: "scripted-small" },
});
// Like createRetry(), createCompaction() returns an object whose `extension` member is the extension.
const registry = await ExtensionRegistry.load([compaction.extension], { strict: true });
const agent = new Agent({
	// Automatic compaction needs the context window: the kernel has no model database, so the host
	// states it. This one is tiny so that the example compacts after two answers.
	model: { id: "scripted", contextWindow: 700 },
	transport,
	extensions: registry,
});
```

The example then asks five questions, compacts once by hand along the way, and prints how full the context is after each step:

```text
Paris: details details details details d... (1211 characters)
Lyon: details details details details de... (1210 characters)
context: about 616 of 700 tokens (compacts above 525); messages: user, assistant, user, assistant
[compaction: threshold] 620 tokens before
Marseille is on the Mediterranean.
context: about 344 of 700 tokens (compacts above 525); messages: compactionSummary, assistant, user, assistant
summary starts: The user asked about French cities.
entries in the session: 7
Nice: details details details details de... (1210 characters)
context: about 652 of 700 tokens (compacts above 525); messages: compactionSummary, assistant, user, assistant, user, assistant
manual compaction: done, 652 tokens before
context: about 331 of 700 tokens (compacts above 525); messages: compactionSummary, assistant
Lille is in the north.
requests: 5 to the model, 4 for summaries
```

Before the third question is sent, the context is estimated at 620 tokens, above the threshold of 525, so the agent compacts first and then sends the request. After compaction, `agent.messages` starts with a summary message whose `role` is `"compactionSummary"`. The 4 summary requests on the last line come from two compactions (one automatic, one manual), each of which sent two requests: when the cut point falls in the middle of a question-and-answer turn, the first half of that turn, which is cut off, is summarized separately.

### When compaction happens

| When | Condition |
|---|---|
| Automatic: before each model request | The estimated token count of the context exceeds `contextWindow - reserveTokens` |
| Overflow recovery: after a request fails because it exceeded the context window | The failed reply is first removed from the context, then compaction runs. The turn runs again only if compaction succeeds; if there is nothing to compact or compaction fails, the turn is not rerun and the run ends with that failure. Tried only once until a request succeeds |
| Manual: the host calls `compaction.compact(agent)` or `compaction.request()` | When there is something to compact |

**Automatic compaction needs the window size.** The kernel has no model database, so the host states the window size in `AgentOptions.model.contextWindow`. Without it, automatic compaction never happens; only overflow recovery and manual compaction remain.

The token count is an estimate: the usage the service reported in the most recent reply, plus a character-based estimate of what has been added since.

### Compaction extension options

`createCompaction(options)` comes from `@yophon/tau-ext-compaction`. It also returns an object, and the extension is its `.extension`.

| Option | Default | Meaning |
|---|---|---|
| `settings.enabled` | `true` | Whether to compact automatically |
| `settings.reserveTokens` | `16384` | Tokens set aside for the summary request and the model's output. Compaction runs when the context exceeds the window minus this |
| `settings.keepRecentTokens` | `20000` | Roughly how many tokens of recent content compaction leaves untouched |
| `auto` | `true` | With `false`, no automatic compaction before requests; overflow recovery and manual compaction are unaffected |
| `summaryModel` | None | Writes summaries with another model: `{ transport, model, maxOutputTokens? }`. Without it, the agent's own model is used |
| `retry` | The retry extension's defaults | Retry parameters for the summary requests themselves; the same fields as the four `retry.enabled` and so on |
| `branchSummary.reserveTokens` | Same as `settings.reserveTokens` | Tokens set aside when writing a branch summary |
| `policy` | Built-in policy | Replaces the whole policy for when to compact, where to cut, and how to write the summary |
| `onEvent(event)` | None | Receives compaction events; see below |

When the window is very small, `reserveTokens` and `keepRecentTokens` are both capped at a quarter of the window. The example above has a window of 700, so both are 175 and the threshold is 525.

### Methods on the returned object

| Member | What it does |
|---|---|
| `extension` | The extension that goes into the registry |
| `compact(agent, options?)` | Compacts now. Returns the compaction result, or `undefined` when there is nothing to compact. `options` can carry `customInstructions` (extra instructions for the summary), `signal`, and `onEvent` (the events of this compaction; see below) |
| `request(customInstructions?)` | Compacts once before the agent's next request |
| `usage(agent)` | How full the context is: `{ tokens, contextWindow?, reserveTokens? }`. You can use it to show what percentage of the context is used |
| `summarizer(agent)` | Returns a function that writes branch summaries, for [session navigation](sessions.md#branches-and-going-back-to-an-earlier-entry). Returns `undefined` when you replaced `policy` and the new policy does not write branch summaries |

<!-- snippet: examples/embed/reliability-compaction.ts#manual -->
```ts
// Compact now, between runs. Resolves to the result, or to undefined when there is nothing to
// compact yet; rejects when the compaction fails. The `onEvent` of createCompaction() reports the
// compactions the agent's runs make; to get the events of this one, pass an `onEvent` here.
const result = await compaction.compact(agent, { customInstructions: "Keep it to one sentence." });
console.log(`manual compaction: ${result ? `done, ${result.tokensBefore} tokens before` : "nothing to compact"}`);
```

When `compact()` fails, it throws a `TauError`, distinguished by `code`: `"busy"` (the agent is running; manual compaction can only happen between prompts), `"aborted"` (the `signal` fired), `"cancelled"` (an extension cancelled it), or `"compaction_failed"` (the summary request failed, or another reason).

### Compaction events

As with retries, compaction events arrive through the `onEvent` callback, not among the events of `agent.prompt()`. `onEvent` reports compactions that happen during a run (automatic, requested with `request()`, and overflow recovery). A manual call to `compact()` reports the same events to the `onEvent` in its own `options`, before it returns or throws; the return value and the error carry the same outcome.

| Event | Fields | Meaning |
|---|---|---|
| `compaction` | `result` (with `summary`, `tokensBefore`, `firstKeptEntryId`), `reason` | Compaction finished. `reason` is `"threshold"`, `"manual"` or `"overflow"` |
| `compaction_failed` | `reason`, `errorMessage?`, `aborted` | Compaction failed or was cancelled. When automatic compaction fails, the turn continues as usual, just without compaction. Having nothing to compact is not a failure, and no event is sent then |
| `summarization_retry_scheduled` | `attempt`, `maxAttempts`, `delayMs`, `errorMessage` | A summary request failed and is about to be retried |
| `summarization_retry_attempt_start` | `source` | One retry of a summary request starts |
| `summarization_retry_finished` | None | The retries of a summary request are over |

Compaction takes one or more extra model requests, and during that time the host receives no new events. How long it takes depends on the model service and on how much there is to summarize. The host can tell the user the context has been condensed when it receives a `compaction` event.

## Installing both

The order is fixed: compaction first, retries last, and your own extensions and the approval step in between.

```ts
const registry = await ExtensionRegistry.load([
	compaction.extension,
	// your own extensions, then the approval step
	retry.extension,
]);
```

The [standard assembly](standard-assembly.md) puts them in this order for you, and also connects the transports of the summary model and the fallback models to its provider events. Unless you need only one of the two, use it.

## Related

- [When things fail](errors.md)
- [The standard assembly](standard-assembly.md)
- [Saving and resuming sessions](sessions.md)
- [Testing your host without a key](testing.md)
- [Built-in extension packages](../extensions/built-in.md)
