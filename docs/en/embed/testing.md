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

type ScriptedMessage = string | { text?: string; toolCalls?: readonly ScriptedToolCall[] } | { error: string };
type ScriptedReply = ScriptedMessage | ((request: TransportRequest) => ScriptedReply | Promise<ScriptedReply>);

interface ScriptedToolCall { name: string; arguments?: Record<string, unknown>; id?: string }
interface ScriptedTransportOptions { chunkSize?: number }
```

The n-th model request gets the n-th item of `replies`. Each item takes one of four forms:

| Form | The model's reply |
| --- | --- |
| `"some text"` | A text reply with `stopReason` `"stop"` |
| `{ toolCalls: [{ name, arguments?, id? }] }`, optionally with `text` | Calls tools, with `stopReason` `"toolUse"`. With `text`, the text comes before the calls. Without `arguments`, the arguments are an empty object. Calls without an `id` get `call_1`, `call_2`, and so on, from one counter shared by the whole script; calls with an `id` of their own do not use up a number |
| `{ error: "…" }` | This request fails. The kernel records it as a reply with `stopReason` `"error"`, and `errorMessage` is this text |
| `(request) => any of the above` | Computed when the request arrives. It can be an async function, and it can return another function |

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

`{ error }` makes a request fail. `prompt()` does not throw; the outcome is in the last reply:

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
	// The scripted channel is handed the conversation as the kernel keeps it, the failed reply
	// included. A real channel drops failed and cancelled replies when it converts the request, so
	// this shows what was stored, not what a model would read.
	const sent = transport.requests[1].messages;
	assert.ok(sent.some((message) => message.role === "assistant" && message.stopReason === "error"));
});
```

Two things matter when you test retries. First, a failure produced by the script is only a piece of text, and the retry extension decides from that text whether the failure is worth retrying, so make the text look real, for example `HTTP 429: rate limit exceeded`. Second, **the wait before a retry is real**: the extension calls `platform.sleep`, and by default waits 2 seconds the first time and doubles the wait each time after that. In tests, set `baseDelayMs` to 1.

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

The second is writing your own transport that returns replies a script cannot express. A `scriptedTransport` reply only ever ends with `"stop"` or `"toolUse"`, so to test "a reply cut off by the output limit" you have to supply the whole message yourself.

The type of a transport is `ChatTransport` (imported from `@yophon/tau-kernel`): a function that receives a request and returns an async generator. The generator yields **transport events**, which are not the same set as the events the host reads from `agent.prompt()`: `text_delta`, `reasoning_delta`, `tool_call_delta`, and `tool_call` carry the content as it streams, and there must be a final `response_end` carrying the whole `AssistantMessage`. The simplest transport yields only a `response_end`:

<!-- snippet: examples/embed/errors-outcomes.ts#whole-messages -->
```ts
/**
 * A channel that answers with whole messages. scriptedTransport() always ends a reply with "stop"
 * or "toolUse"; this one can return any stopReason. assistantMessage() fills in the required fields.
 */
function replyWith(...replies: AssistantMessage[]): ChatTransport {
	let next = 0;
	return async function* () {
		yield { type: "response_end", message: replies[next++] };
	};
}

const cutOffText: AssistantMessage = { ...assistantMessage("The release brings faster"), stopReason: "length" };
const cutOffCall: AssistantMessage = {
	...assistantMessage({ toolCalls: [{ id: "c1", name: "read_notes", arguments: {} }] }),
	stopReason: "length",
};
```

## Differences from a real transport

`scriptedTransport` replaces the model and network layer. The points below differ from a run against a real model, and you need to know them when you write assertions:

- **It sees failed and cancelled replies.** The transports in `@yophon/tau-providers` drop assistant messages whose `stopReason` is `"error"` or `"aborted"` when they convert the conversation to each provider's format, so the model does not see them. `scriptedTransport` does no format conversion: the `request.messages` it receives are exactly the messages the kernel is about to send (already processed by extensions' `context` handlers), and they include these replies. The exception is a failed attempt that a retry extension ran again, which the extension has already taken out of the context. When you assert what the model saw, do not count failed and cancelled replies.
- **An exception thrown in a reply function is a failed request.** That includes a failed assertion. The kernel records it as a failed reply, the run ends normally, and the test still passes:

<!-- snippet: examples/embed/testing-host.test.ts#test-assert-in-reply -->
```ts
test("an assertion inside a reply function does not fail the test", async () => {
	const { agent } = start([
		(request) => {
			// This assertion fails. What a reply function throws is the request's failure, so the
			// kernel records it as a reply with stopReason "error" and the run ends normally.
			assert.equal(request.messages.length, 99);
			return "not reached";
		},
	]);

	await ask(agent, "Where is order 1001?");

	const last = agent.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "error");
	assert.match(last.errorMessage ?? "", /Expected values to be strictly equal/);
	// Assert on transport.requests after the run instead, as the tests above do.
});
```

- **Usage is all zeros.** Logic that depends on real token usage (cost tracking, for example) gets no meaningful numbers in tests.
- **It skips the wire format.** How the request body is built, how the stream is parsed, and what each service's errors look like are not tested.

To test the wire format layer, use a real transport from `@yophon/tau-providers` and point it at a fake HTTP server started on your machine, or give it a `Platform` whose `fetch` is replaced. Neither needs a real key; where `apiKey` is a required field in the transport configuration, fill in any string.

## Related

- [When things fail](errors.md): the outcome of a failure, a cut-off reply, and a cancel, and how to tell them apart
- [Run control](control.md): cancellation, steering messages, follow-up messages
- [Approvals](approvals.md) · [Retries and compaction](reliability.md)
- [Testing extensions](../extensions/testing.md): the same tools, used to test extensions you write
