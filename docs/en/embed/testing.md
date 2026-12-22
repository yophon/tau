# Testing your host without a key

This page shows how to write automated tests for a program that embeds tau (called the host below). `scriptedTransport` in `@yophon/tau-kernel/testing` is a scripted model: a transport (the function that sends a request to the model and streams back the reply) that answers from a script. Give it to a real `Agent` and the model layer needs no key and no network, and the replies are the same every time. Everything else is real: your own tools, approvals, session storage, and event handling run as usual, and a tool that goes to the network or reads the clock still does so in the test.

Here is the start of a complete test file. The code under test is a tool that looks up orders:

<!-- snippet: examples/embed/testing-host.test.ts#setup -->
```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentEvent,
	type AssistantMessage,
	type ChatTransport,
	defaultPlatform,
	errorResult,
	messageText,
	type Tool,
	textResult,
} from "@yophon/tau-kernel";
import {
	assistantMessage,
	type ScriptedReply,
	type ScriptedTransportOptions,
	scriptedTransport,
} from "@yophon/tau-kernel/testing";

const ORDERS: Record<string, string> = { "1001": "shipped", "1002": "being packed" };

/** The code under test. In your project it is imported from the application. */
const lookupOrder: Tool = {
	name: "lookup_order",
	description: "The status of an order.",
	parameters: {
		type: "object",
		properties: { id: { type: "string", description: "Order number" } },
		required: ["id"],
	},
	async execute(args) {
		const status = ORDERS[String(args.id)];
		return status ? textResult(status) : errorResult(`There is no order ${String(args.id)}.`);
	},
};

/** An agent whose model follows `replies`: the n-th request gets the n-th reply. */
function start(replies: ScriptedReply[], options?: ScriptedTransportOptions) {
	const transport = scriptedTransport(replies, options);
	const agent = new Agent({
		platform: defaultPlatform(),
		model: { id: "scripted" },
		transport,
		tools: [lookupOrder],
	});
	return { agent, transport };
}

/** Run one prompt to its end and return every event the host received. */
async function ask(agent: Agent, input: string): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt(input)) events.push(event);
	return events;
}

const lookup = (id: unknown): ScriptedReply => ({ toolCalls: [{ name: "lookup_order", arguments: { id } }] });
```

The first test: the model calls the tool, and the kernel runs it and sends the result back to the model.

<!-- snippet: examples/embed/testing-host.test.ts#test-tool -->
```ts
test("a tool call is run and its result is sent back to the model", async () => {
	// Both replies are fixed in advance: the second one does not read the tool's result.
	const { agent, transport } = start([lookup("1001"), "Order 1001 has shipped."]);

	const events = await ask(agent, "Where is order 1001?");

	// What the host received: the answer as text deltas.
	const text = events.map((event) => (event.type === "text_delta" ? event.delta : "")).join("");
	assert.equal(text, "Order 1001 has shipped.");
	// What the model was sent: the second request ends with the tool's result.
	const result = transport.requests[1].messages.at(-1);
	assert.ok(result?.role === "toolResult" && !result.isError);
	assert.equal(messageText(result), "shipped");
	// Every scripted reply was used: the run made exactly the requests the test expected.
	assert.equal(transport.remaining, 0);
});
```

Both replies in the script are written in advance, and the second one does not read the tool result. So the test asserts two separate things: what text the host received, and what tool result the second request carried.

The complete file is [`examples/embed/testing-host.test.ts`](../../../examples/embed/testing-host.test.ts). Run it from the repository root:

```bash
node --test examples/embed/testing-host.test.ts
```

## Running tests in your own project

The example uses Node's built-in test runner (`node:test`) and assertion library (`node:assert/strict`), so you need no other test framework. It needs Node 22.19 or later, which runs `.ts` files directly. For how to install the tau packages in your project, `"type": "module"` in `package.json`, and the `tsconfig.json` used for type checking, see [Quick start](../guide/quickstart.md#using-it-in-your-own-project). On top of that, add one script:

```json
{
  "scripts": { "test": "node --test" }
}
```

- `node --test` with no arguments runs every `*.test.ts`, `*.test.js`, and similar file in the project; with a path, it runs only that file.
- When Node runs a `.ts` file directly, it only strips the type annotations and does no type checking. Passing tests do not mean the types are correct; run `tsc` separately for type checking.
- `scriptedTransport` does not depend on `node:test`, so you can use it with another test framework.

## Writing the script

```ts
function scriptedTransport(replies: readonly ScriptedReply[], options?: ScriptedTransportOptions): ScriptedTransport;

type ScriptedMessage =
	| string
	| { text?: string; toolCalls?: readonly ScriptedToolCall[]; stopReason?: "length" }
	| { error: string | Error };
type ScriptedReply = ScriptedMessage | ((request: TransportRequest) => ScriptedReply | Promise<ScriptedReply>);

interface ScriptedToolCall { name: string; arguments?: Record<string, unknown>; id?: string }
interface ScriptedTransportOptions { chunkSize?: number }
```

The n-th model request gets the n-th item of `replies`. Each item takes one of five forms:

| Form | The model's reply |
| --- | --- |
| `"some text"` | A text reply with `stopReason` `"stop"` |
| `{ toolCalls: [{ name, arguments?, id? }] }`, optionally with `text` | Calls tools, with `stopReason` `"toolUse"`. With `text`, the text comes before the calls. Without `arguments`, the arguments are an empty object. Calls without an `id` get `call_1`, `call_2`, and so on, from one counter shared by the whole script; calls with an `id` of their own do not use up a number |
| `{ text, stopReason: "length" }`, optionally with `toolCalls` | A reply cut off by the output limit, with `stopReason` `"length"`. Tool calls in it are not run |
| `{ error: "…" }` | This request fails. The kernel records it as a reply with `stopReason` `"error"`, and `errorMessage` is this text. You can also give an `Error` object, which the transport throws unchanged, to test logic that looks at error codes |
| `(request) => any of the above` | Computed when the request arrives. It can be an async function, and it can return another function. An error thrown in the function is thrown from `prompt()` unchanged; see "Asserting inside a reply function" below |

Normally, after the model calls a tool, the kernel sends the tool results in another request, so one tool call needs two items: the call itself and the reply after the model sees the result. There is no second request when the run ends right after this batch of tools: **every** result in the batch carries `terminate: true`, or the host's `finishTurn` asks to end, and no steering or follow-up messages are queued. When the number of items in the script does not match the number of requests actually made, the test fails; see "When the script runs out" below.

The returned transport has two properties that an ordinary transport does not:

| Property | Meaning |
| --- | --- |
| `transport.requests` | Every request received so far, in order. The `messages` of each one are all the messages that request sent to the model |
| `transport.remaining` | How many items of the script are still unused. Assert that it is 0 at the end of a test to catch a run that sent fewer requests than expected |

`chunkSize` controls how text is split into `text_delta` events. Without it, each non-empty piece of text is one `text_delta`; with a positive integer, the text is sent in pieces of that many characters, which lets you test streaming display or leaves a moment to cancel. Tool calls are not split: the host receives no `tool_call_delta`, the calls arrive with the whole reply in `assistant_message`, and then comes `tool_start`. When `chunkSize` is not a positive integer, `scriptedTransport()` throws a `TauError` with `code` `"invalid_options"`.

The other fields of a reply are fixed: `provider` and `api` are both `"scripted"`, `model` is the model name in the request, and `usage` is all zeros.

### When the script runs out

When there are more requests than items in the script, the transport throws a `TauError` with `code` `"invalid_state"` the moment it is called. That error is not recorded as a failed reply; it makes `prompt()` throw, so the test fails instead of passing quietly:

<!-- snippet: examples/embed/testing-host.test.ts#test-script-end -->
```ts
test("a script that is too short rejects the run", async () => {
	// The tool call needs a second request, and the script has no reply for it.
	const { agent } = start([lookup("1001")]);

	await assert.rejects(ask(agent, "Where is order 1001?"), /request 2 has no scripted reply \(the script has 1\)/);
});
```

## Asserting what the model saw

Most host behavior ends up as "what is in the model's next request". `transport.requests[n].messages` is the content of request n+1:

<!-- snippet: examples/embed/testing-host.test.ts#test-bad-arguments -->
```ts
test("arguments that do not match the schema never reach the tool", async () => {
	const { agent, transport } = start([lookup(1001), lookup("1001"), "Order 1001 has shipped."]);

	await ask(agent, "Where is order 1001?");

	// The first call passed a number. The model was told, and its second call was run.
	const results = transport.requests[2].messages.filter((message) => message.role === "toolResult");
	assert.match(messageText(results[0]), /^Invalid arguments for lookup_order: /);
	assert.equal(messageText(results[1]), "shipped");
});
```

Functions that help when you read a request, all imported from `@yophon/tau-kernel`:

| What you want to see | How to write it |
| --- | --- |
| The text of a message | `messageText(message)` |
| Tool results | `request.messages.filter((message) => message.role === "toolResult")` |
| The system prompt | `getCurrentSystemPrompt(request.messages)` |
| Which tools the model can see | `getCurrentTools(request.messages).map((tool) => tool.name)` |
| Which model the request goes to | `request.model` |

Keep two places apart: `transport.requests` is **what was sent to the model**, and `agent.messages` is **what stays in the conversation**. When a system prompt or tools are configured, both contain an extra message whose `role` is `"system"`; count it when you count messages. In a new conversation it is the first message; when you start from history given in `initialMessages`, it comes after that history.

When a reply needs to depend on the request, use the function form:

<!-- snippet: examples/embed/testing-host.test.ts#test-request -->
```ts
test("a reply can be computed from the request it answers", async () => {
	const { agent } = start([
		lookup("1002"),
		// A function receives the request and returns any of the other forms.
		(request) => `The order is ${messageText(request.messages.at(-1)!)}.`,
	]);

	await ask(agent, "Where is order 1002?");

	assert.equal(messageText(agent.messages.at(-1)!), "The order is being packed.");
});
```

## Testing cancellation

`scriptedTransport` checks the request's abort signal before it emits each event. If the signal has fired, it ends the request as cancelled, and the kernel records the part that already streamed as a reply with `stopReason` `"aborted"`. Splitting the text into several pieces with `chunkSize` gives you a moment to cancel:

<!-- snippet: examples/embed/testing-host.test.ts#test-cancel -->
```ts
test("cancelling while the model answers keeps what had streamed", async () => {
	// chunkSize splits the text into deltas of 6 characters, so there is a moment to cancel at.
	const { agent } = start(["Order 1001 has shipped."], { chunkSize: 6 });

	const events: AgentEvent[] = [];
	for await (const event of agent.prompt("Where is order 1001?")) {
		events.push(event);
		if (event.type === "text_delta") agent.abort();
	}

	assert.deepEqual(events.at(-1), { type: "agent_settled", aborted: true });
	const last = agent.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "aborted");
	assert.equal(messageText(last), "Order ");
	assert.equal(agent.isIdle, true);
});
```

For cancelling a running tool and for the queue after a cancel, see [Run control](control.md).

## Testing failed requests and retries

`{ error }` makes a request fail. `prompt()` does not throw; the outcome is in the last reply. The failed reply stays in `agent.messages` but does not appear in the next request:

<!-- snippet: examples/embed/testing-host.test.ts#test-failed-request -->
```ts
test("a failed request ends the run with an error reply", async () => {
	const { agent, transport } = start([{ error: "HTTP 500: upstream down" }, "Order 1001 has shipped."]);

	// prompt() does not throw for a failed request.
	await ask(agent, "Where is order 1001?");
	const failed = agent.messages.at(-1);
	assert.ok(failed?.role === "assistant" && failed.stopReason === "error");
	assert.equal(failed.errorMessage, "HTTP 500: upstream down");

	await ask(agent, "Try again.");
	// The failed reply stays in the conversation for the UI to show. The kernel leaves it out of the
	// next request: the model reads the two questions and nothing between them.
	assert.ok(agent.messages.includes(failed));
	const sent = transport.requests[1].messages.map((message) => message.role);
	assert.deepEqual(
		sent.filter((role) => role !== "system"),
		["user", "user"],
	);
});
```

Two things matter when you test retries. First, a failure produced by the script is only a piece of text, and the retry extension decides from that text whether the failure is worth retrying, so make the text look real, for example `HTTP 429: rate limit exceeded`; the table below lists which texts count. Second, **the wait before a retry is real**: the extension calls `platform.sleep`, and by default waits 2 seconds the first time and doubles the wait each time after that. In tests, set `baseDelayMs` to 1.

The next three snippets come from another test file, [`examples/embed/assistant.test.ts`](../../../examples/embed/assistant.test.ts). The code under test is a complete notes assistant that installs approvals and retries through [the standard assembly](standard-assembly.md). This file has its own `start`, a different function from the one above: it builds the assistant by calling the example's `createAssistant`, uses `scriptedTerminal` in place of a real terminal (`keys` are the keys the user presses, in order), and `retryDelayMs` ends up as the retry extension's `baseDelayMs`.

<!-- snippet: examples/embed/assistant.test.ts#test-setup -->
```ts
/** The assistant over a scripted model. `replies` answer the requests in order; `keys` answer the approval questions. */
async function start(t: TestContext, replies: ScriptedReply[], keys: Key[] = []) {
	const dataDir = mkdtempSync(join(tmpdir(), "tau-example-test-"));
	let screen = "";
	const terminal = scriptedTerminal((text) => {
		screen += text;
	});
	terminal.type(...keys);
	const transport = scriptedTransport(replies);
	const assistant = await createAssistant({
		model: "scripted",
		transport,
		platform: defaultPlatform(),
		dataDir,
		terminal,
		// Retries wait for real: keep the test fast.
		retryDelayMs: 1,
	});
	t.after(async () => {
		await assistant.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	return { assistant, transport, screen: () => screen };
}
```

<!-- snippet: examples/embed/assistant.test.ts#test-retry -->
```ts
test("a rate-limited request is retried and the question is answered", async (t) => {
	const { assistant, transport, screen } = await start(t, [
		{ error: "HTTP 429: rate limit exceeded" },
		"You have four notes.",
	]);

	const outcome = await assistant.ask("How many notes do I have?");

	assert.deepEqual(outcome, { status: "answered" });
	assert.equal(transport.requests.length, 2);
	assert.match(screen(), /\[retry 1\/3\] HTTP 429/);
	assert.match(screen(), /You have four notes\./);
});
```

For the retry options and events, and what a failed attempt looks like in the events, see [Retries and compaction](reliability.md).

### Which error texts are retried

The retry extension matches the text of a script's `{ error }` without regard to case. Where a form below has a space, the text may also have an underscore, a hyphen or nothing: `rate limit`, `rate_limit` and `ratelimit` all count. The checks run in this order, and the first match decides:

| Order | The text contains | Result |
| --- | --- | --- |
| 1 | A form that means the context window was exceeded, for example `prompt is too long`, `exceeds the context window`, `maximum context length is 8192 tokens`, `context_length_exceeded`, `too many tokens`, or the text starts with `HTTP 413` | Not retried; the compaction extension handles it. Texts with `rate limit` or `too many requests` are not in this group |
| 2 | Quota and billing: `GoUsageLimitError`, `FreeUsageLimitError`, `Monthly usage limit reached`, `available balance`, `insufficient balance` (likewise `quota`, `credit`, `funds`), `payment required`, `out of budget`, `quota exceeded`, `billing`, `subscription_sharing_usage_limit_exceeded`, `subscription_sharing_workplace_individual_usage_limit_exceeded` | Not retried, even when the text also contains one of the forms below (for example `HTTP 429: insufficient_quota`) |
| 3 | A status code as a separate number: `429`, `500`, `502`, `503`, `504`, `520`, `524`, `529`. For example `HTTP 500: upstream down` or `HTTP 502: bad gateway` | Retried |
| 3 | Rate limits and overload: `rate limit`, `too many requests`, `overloaded`, `server_busy`, `servers are currently busy`, `currently experiencing high demand`, `model is at capacity`, `ResourceExhausted`, `subscription_sharing_usage_unavailable`, `subscription_sharing_user_unavailable` | Retried |
| 3 | Server failures: `unavailable` (in a text that starts with `HTTP 4xx`, only `service unavailable` and `service is temporarily unavailable`), `server error`, `internal error`, `provider returned an error`, `unable to forward upstream`, `upstream request failed`, `upstream_stream_read_error`, `exceeded request buffer limit while retrying upstream` | Retried |
| 3 | Network: `network` (in a text that starts with `HTTP 4xx`, only `network error` and `network request failed`), `upstream connect`, `connection error`, `connection refused`, `connection lost`, `other side closed`, `fetch failed`, `getaddrinfo`, `ECONNRESET`, `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `reset before headers`, `socket hang up`, `socket connection was closed`, `request to <address> failed, reason:` | Retried |
| 3 | Timeouts and broken streams: `timeout`, `timed out`, `terminated`, `stream was interrupted`, `stream read failed`, `ended without`, `stream ended before message_stop`, `stream ended before a terminal response event`, `stream disconnected before completion`, `pending stream has been canceled`, `http2 stream failed`, `http/2 stream failed`, `http2 request did not get a response`, `websocket closed`, `websocket error` | Retried |
| 3 | The service asks for a retry: `retry delay`, `you can retry your request`, `try your request again`, `please retry your request` | Retried |
| 4 | None of these, for example `HTTP 400: bad request`, `HTTP 401: invalid API key`, `HTTP 404: not found` or `HTTP 501: not implemented` | Not retried |

"A separate number" means no letter or digit directly before or after it: `HTTP 500: …` counts, `request id a500b` does not. The full list of group 1 is `OVERFLOW_PATTERNS` in [`packages/providers/src/shared/retry.ts`](../../../packages/providers/src/shared/retry.ts).

With a fallback model configured, whether to switch depends on the reason for the failure; see [Fallback models](reliability.md#fallback-models). A text that starts with `HTTP <status>` is judged by that status, as a real HTTP response is: `HTTP 500: …` and `HTTP 502: …` are `"overloaded"`, while `HTTP 400: …` has no recognized reason and does not switch. Any other text is checked first for group 2 and `402` (`"billing"`), then for `401`, `403`, `unauthorized`, `forbidden`, `invalid api key` and `authentication` (`"auth"`), and last for group 3: `429`, `rate limit`, `too many requests`, `ResourceExhausted` and `retry delay` are `"rate_limit"`, the network, timeout and broken-stream forms are `"network"`, and the rest are `"overloaded"`.

## Testing approvals

The host writes the function that asks for approval, so a test has to make it give predetermined answers. The `start` above does this through the scripted terminal. In this test the user answers `n` to a delete:

<!-- snippet: examples/embed/assistant.test.ts#test-approval -->
```ts
test("a declined delete leaves the note and tells the model why", async (t) => {
	const { assistant, transport } = await start(
		t,
		[{ toolCalls: [{ name: "delete_note", arguments: { id: "n2" } }] }, "I left the note alone."],
		["n"],
	);

	const outcome = await assistant.ask("Delete the dentist note.");

	assert.deepEqual(outcome, { status: "answered" });
	assert.ok(assistant.notes.all().some((note) => note.id === "n2"));
	// `requests` is what the model was sent. The second request ends with the result of the call.
	const result = transport.requests[1].messages.at(-1);
	assert.ok(result?.role === "toolResult" && result.isError);
	assert.match(messageText(result), /approval declined/);
	// Every scripted reply was asked for: the host made no more and no fewer requests than expected.
	assert.equal(transport.remaining, 0);
});
```

A declined call does not run, and the model receives an error result that explains why; that is what the test asserts at the end of the second request. For configuring approvals, see [Approvals](approvals.md).

## Building messages: `assistantMessage`

```ts
function assistantMessage(reply: ScriptedMessage): AssistantMessage;
```

`assistantMessage` builds a complete assistant message from the same forms a script uses, with every required field filled in for you. It has two uses.

The first is preparing an existing conversation for an Agent:

<!-- snippet: examples/embed/testing-host.test.ts#test-seed -->
```ts
test("a conversation can start from earlier messages", async () => {
	const transport = scriptedTransport(["It arrives tomorrow."]);
	const agent = new Agent({
		platform: defaultPlatform(),
		model: { id: "scripted" },
		transport,
		// assistantMessage() builds a complete reply from the same forms a script uses.
		initialMessages: [
			{ role: "user", content: "Where is order 1001?", timestamp: Date.now() },
			assistantMessage("Order 1001 has shipped."),
		],
	});

	await ask(agent, "When does it arrive?");

	const sent = transport.requests[0].messages.map(messageText);
	assert.deepEqual(sent, ["Where is order 1001?", "Order 1001 has shipped.", "When does it arrive?"]);
});
```

The second is writing your own transport that returns replies a script cannot express. The usage of a scripted reply is all zeros, so to test code that reads token usage you have to supply the whole message yourself.

The type of a transport is `ChatTransport` (imported from `@yophon/tau-kernel`): a function that receives a request and returns an async generator. The generator yields **transport events**, which are not the same set as the events the host reads from `agent.prompt()`: `text_delta`, `reasoning_delta`, `tool_call_delta`, and `tool_call` carry the content as it streams, and there must be a final `response_end` carrying the whole `AssistantMessage`. The simplest transport yields only a `response_end`:

<!-- snippet: examples/embed/testing-host.test.ts#test-own-transport -->
```ts
test("a channel of your own can return what a script cannot", async () => {
	// A script reports no token usage. Fill it in on a whole message to test code that reads it.
	const reply: AssistantMessage = assistantMessage("Order 1001 has shipped.");
	reply.usage = { ...reply.usage, input: 1200, output: 34, totalTokens: 1234 };
	const transport: ChatTransport = async function* () {
		yield { type: "response_end", message: reply };
	};
	const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport });

	await ask(agent, "Where is order 1001?");

	const last = agent.messages.at(-1);
	assert.ok(last?.role === "assistant");
	assert.equal(last.usage.totalTokens, 1234);
});
```

Three rules apply when you write a transport:

- Report a failed request by throwing during iteration, or by ending with a reply whose `stopReason` is `"error"`. An error thrown as soon as the transport is called is thrown from `prompt()` and does not become a reply.
- The request carries an abort signal; stop when it fires.
- `request.messages` contains no failed or cancelled replies. The kernel has already left them out, so the transport does not need to filter.

## Asserting inside a reply function

A reply function receives the request and can check it on the spot. An error thrown in the function, a failed assertion included, is thrown from `prompt()` unchanged, so the test fails; it is not taken for a failed request:

<!-- snippet: examples/embed/testing-host.test.ts#test-assert-in-reply -->
```ts
test("an assertion inside a reply function fails the test", async () => {
	const { agent } = start([
		(request) => {
			// This assertion fails. prompt() throws what a reply function throws, unchanged. Without
			// the assert.rejects() below, this test would fail with the assertion's own message.
			assert.equal(messageText(request.messages.at(-1)!), "Where is order 1002?");
			return "not reached";
		},
	]);

	await assert.rejects(ask(agent, "Where is order 1001?"), assert.AssertionError);
});
```

To simulate a failed request, return `{ error }` instead of throwing. When the function returns something that is none of the forms in the table above, `prompt()` throws a `TauError` with `code` `"invalid_options"`.

## Testing the wire format

`scriptedTransport` replaces the model and network layer and skips the wire format: how the request body is built, how the stream is parsed, and what each service's errors look like are not tested.

To test this layer, use a real transport from `@yophon/tau-providers` and point it at a fake HTTP server started on your machine, or give it a `Platform` whose `fetch` is replaced. Neither needs a real key; where `apiKey` is a required field in the transport configuration, fill in any string.

### A fake HTTP server on your machine

The fake server below speaks the OpenAI-compatible Chat Completions streaming format and listens only on `127.0.0.1`. The n-th request gets the n-th item of `answers`: a list of stream chunks, or an HTTP error. `breakAfter` makes it drop the connection after sending a given chunk. It comes from [`examples/embed/testing-http.test.ts`](../../../examples/embed/testing-http.test.ts):

<!-- snippet: examples/embed/testing-http.test.ts#server -->
```ts
/** One answer of the fake model: stream chunks (optionally cut off), or an HTTP error. */
type FakeAnswer = { chunks: unknown[]; breakAfter?: number } | { status: number; body: string };

/** An OpenAI-compatible model server on 127.0.0.1. The n-th request gets the n-th answer. */
async function startFakeModel(answers: FakeAnswer[]) {
	const requests: { path: string | undefined; body: Record<string, unknown> }[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			requests.push({ path: req.url, body: JSON.parse(body) });
			const answer = answers[requests.length - 1] ?? { status: 500, body: "no answer prepared" };
			if ("status" in answer) {
				// Any status other than 2xx fails the request with "HTTP <status>: <body>".
				res.writeHead(answer.status, { "content-type": "application/json" });
				res.end(answer.body);
				return;
			}
			// Server-sent events: one `data:` line per chunk, a blank line after each.
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const [index, chunk] of answer.chunks.entries()) {
				// Drop the connection in the middle of the stream, once this chunk has been sent.
				if (index === answer.breakAfter) {
					res.write(`data: ${JSON.stringify(chunk)}\n\n`, () => setTimeout(() => res.destroy(), 20));
					return;
				}
				res.write(`data: ${JSON.stringify(chunk)}\n\n`);
			}
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		// The transport appends /chat/completions to the base URL itself.
		baseUrl: `http://127.0.0.1:${port}/v1`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
```

Each chunk of the stream is one `data: <JSON>` line followed by a blank line. These three functions build the three kinds of chunk:

<!-- snippet: examples/embed/testing-http.test.ts#chunks -->
```ts
// The chunks of a Chat Completions stream. A reply must end with a chunk that has a finish_reason:
// "stop" after text, "tool_calls" after tool calls.
const text = (content: string) => ({ choices: [{ index: 0, delta: { content } }] });
const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
	choices: [
		{
			index: 0,
			delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
		},
	],
});
const finish = (reason: "stop" | "tool_calls") => ({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
```

What the transport expects of a response:

- A status other than 2xx fails the request, and `errorMessage` is `HTTP <status>: <body>`.
- Text goes in `choices[0].delta.content`. You can split it into as many chunks as you like, and each chunk becomes one `text_delta`.
- Tool calls go in `choices[0].delta.tool_calls`. Chunks with the same `index` belong to the same call, and their `arguments` texts are joined in order.
- The last chunk must carry a `finish_reason`: `"stop"`, `"tool_calls"` or `"length"`. If the stream ends and no chunk had a `finish_reason`, the request fails with `Stream ended without finish_reason`. Any other value fails as well, with the text `Provider finish_reason: <value>`.
- The closing `data: [DONE]` is optional.

Point `createOpenAICompatTransport` from `@yophon/tau-providers` at it. Write `baseUrl` up to the version segment; the transport appends `/chat/completions` itself. `apiKey` can be left out:

<!-- snippet: examples/embed/testing-http.test.ts#agent -->
```ts
/** An agent whose transport is the real OpenAI-compatible one, sending to the fake server. */
function agentFor(baseUrl: string): Agent {
	const platform = defaultPlatform();
	// No API key is needed: the fake server does not check one.
	const transport = createOpenAICompatTransport({ baseUrl, model: "fake-model" }, platform);
	return new Agent({ platform, model: { id: "fake-model" }, transport, tools: [lookupOrder] });
}
```

A tool call, then an answer split into two chunks:

<!-- snippet: examples/embed/testing-http.test.ts#test-stream -->
```ts
test("a streamed answer and a tool call go through the wire format", async (t) => {
	const model = await startFakeModel([
		{ chunks: [toolCall("call_1", "lookup_order", { id: "1001" }), finish("tool_calls")] },
		{ chunks: [text("Order 1001 "), text("has shipped."), finish("stop")] },
	]);
	t.after(model.close);
	const agent = agentFor(model.baseUrl);

	const events = await ask(agent, "Where is order 1001?");

	assert.deepEqual(deltas(events), ["Order 1001 ", "has shipped."]);
	assert.equal(model.requests[0].path, "/v1/chat/completions");
	// The second request body carries the tool's result in the wire format.
	const sent = model.requests[1].body.messages as { role: string; content: unknown }[];
	assert.deepEqual(sent.at(-1), { role: "tool", content: "shipped", tool_call_id: "call_1" });
});
```

A response other than 2xx:

<!-- snippet: examples/embed/testing-http.test.ts#test-http-error -->
```ts
test("a response other than 2xx ends the run with an error reply", async (t) => {
	const model = await startFakeModel([{ status: 500, body: '{"error":"upstream down"}' }]);
	t.after(model.close);
	const agent = agentFor(model.baseUrl);

	await ask(agent, "Where is order 1001?");

	const last = agent.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "error");
	assert.equal(last.errorMessage, 'HTTP 500: {"error":"upstream down"}');
});
```

Close the server in `t.after()` when the test is done. `closeAllConnections()` drops the connections that are still open first; otherwise `close()` waits for them to end on their own.

### A stream that breaks off midway

A script cannot express "the reply stream breaks off halfway": `{ error }` fails the request before anything has streamed. There are two ways to reproduce this case.

The first is to write a transport yourself that yields some text and then throws. The transport below does this on the first request and hands later requests to a script. It comes from `examples/embed/reliability-retry.ts`. Whether a failure is retried depends on its error text, and `stream was interrupted` is one of the retryable forms:

<!-- snippet: examples/embed/reliability-retry.ts#breaks-off -->
```ts
/** A model whose first reply breaks off in the middle of the text. */
function breaksOffOnce(then: ScriptedReply): ChatTransport {
	const rest = scriptedTransport([then]);
	let first = true;
	return (request) => {
		if (!first) return rest(request);
		first = false;
		return (async function* () {
			yield { type: "text_delta" as const, delta: "The capital of Fr" };
			throw new TauError("stream_error", "stream was interrupted");
		})();
	};
}
```

The second is to let the fake server above drop the connection midway. This also tests how the real transport handles it: the text that already streamed stays in the error reply, and `errorMessage` starts with `Stream read failed: ` (on Node it is `Stream read failed: terminated (other side closed)`), a retryable failure:

<!-- snippet: examples/embed/testing-http.test.ts#test-break -->
```ts
test("a stream that breaks off keeps what had arrived", async (t) => {
	const model = await startFakeModel([{ chunks: [text("Order 1001 "), text("has")], breakAfter: 1 }]);
	t.after(model.close);
	const agent = agentFor(model.baseUrl);

	const events = await ask(agent, "Where is order 1001?");

	assert.deepEqual(deltas(events), ["Order 1001 ", "has"]);
	const last = agent.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "error");
	assert.equal(messageText(last), "Order 1001 has");
	// The text the retry extension matches: a dropped connection is a failure worth retrying.
	assert.match(last.errorMessage ?? "", /^Stream read failed: /);
});
```

Drop the connection only after the chunk has actually been sent: the example waits a moment in the callback of `res.write()` before `res.destroy()`. Otherwise the client may receive no chunk at all.

## Related

- [When things fail](errors.md): the outcome of a failure, a cut-off reply, and a cancel, and how to tell them apart
- [Run control](control.md): cancellation, steering messages, follow-up messages
- [Approvals](approvals.md) · [Retries and compaction](reliability.md)
- [Testing extensions](../extensions/testing.md): the same tools, used to test extensions you write
