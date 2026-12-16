# Testing extensions

This page shows how to write automated tests for your own extensions. The tests need no API key and no network: `scriptedTransport` from `@yophon/tau-kernel/testing` plays the model and replies according to a script you write, one reply per request. You install your extension in a real `Agent`, prompt it, and then assert what the model saw in each request and what was left in the session.

The extension under test is a to-do list: a tool `todo_add`, a `context` handler that attaches the current list to every request, and a save step when a run ends and when the extension is released.

<!-- snippet: examples/extension/testing-extension.ts#extension -->
```ts
export function createTodoExtension(options: TodoOptions = {}): Extension {
	const limit = options.limit ?? 20;
	return (api) => {
		if (limit < 1) throw new Error("limit must be at least 1");
		const items: string[] = [];

		api.registerTool({
			name: "todo_add",
			description: "Add an item to the to-do list.",
			parameters: {
				type: "object",
				properties: { item: { type: "string", description: "What to do." } },
				required: ["item"],
			},
			execute: async (args) => {
				const item = String(args.item).trim();
				if (item === "") return errorResult("item must not be empty");
				if (items.length >= limit) return errorResult(`The list is full (${limit} items).`);
				items.push(item);
				return textResult(`Added. ${items.length} open.`);
			},
		});

		// Every request carries the current list; the line is not written to the session.
		api.on("context", (event) => {
			if (items.length === 0) return undefined;
			const content = `Open to-dos: ${items.join("; ")}`;
			return {
				messages: [
					...event.messages,
					{ role: "custom", customType: "todo", content, display: false, timestamp: Date.now() },
				],
			};
		});

		// A new session starts with an empty list.
		api.on("session_start", () => {
			items.length = 0;
		});

		api.on("agent_end", async () => {
			await options.save?.([...items]);
		});
		api.onDispose(async () => {
			await options.save?.([...items]);
		}, "to-do list");
	};
}
```

The imports and setup code at the top of the test file, then the first test:

<!-- snippet: examples/extension/testing-example.test.ts#setup -->
```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	ExtensionRegistry,
	messageText,
	TauError,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { createTodoExtension, type TodoOptions } from "./testing-extension.ts";

/** An agent with the extension loaded and a model that follows `replies`. */
async function setup(replies: ScriptedReply[], options: TodoOptions = {}) {
	// strict: a setup that throws fails the test here instead of leaving an agent without the extension.
	const registry = await ExtensionRegistry.load([{ name: "todo", factory: createTodoExtension(options) }], {
		strict: true,
	});
	const transport = scriptedTransport(replies);
	const agent = new Agent({ model: { id: "scripted" }, transport, extensions: registry });
	return { registry, transport, agent };
}

/** Run one prompt to its end and return what the host would have received. */
async function ask(agent: Agent, prompt: string): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt(prompt)) events.push(event);
	return events;
}

const addTodo = (item: unknown) => ({ toolCalls: [{ name: "todo_add", arguments: { item } }] });
const lastText = (messages: readonly AgentMessage[]) => messageText(messages.at(-1) as AgentMessage);
```

<!-- snippet: examples/extension/testing-example.test.ts#test-tool -->
```ts
test("the model calls the tool and reads its result", async () => {
	const { agent, transport, registry } = await setup([addTodo("buy milk"), "Noted."]);
	const events = await ask(agent, "Remind me to buy milk.");

	// What the host saw: the tool's result as an event.
	const result = events.find((event) => event.type === "tool_result");
	assert.equal(result?.type === "tool_result" && result.result.isError, false);

	// What the model saw: the second request carries the result as a toolResult message.
	const toolResults = transport.requests[1].messages.filter((message) => message.role === "toolResult");
	assert.deepEqual(toolResults.map(messageText), ["Added. 1 open."]);

	// The whole script was used, and no handler failed along the way.
	assert.equal(transport.remaining, 0);
	assert.deepEqual(registry.unhandledErrors, []);
});
```

The full test file is [`examples/extension/testing-example.test.ts`](../../../examples/extension/testing-example.test.ts). Run it from the repository root:

```bash
node --test examples/extension/testing-example.test.ts
```

## Running tests in your own project

The tests use Node's built-in test runner (`node:test`) and assertion library (`node:assert/strict`); no extra test framework is needed. Node 22.19 and later can run `.ts` files directly.

`package.json` needs these two entries:

```json
{
  "type": "module",
  "scripts": { "test": "node --test" }
}
```

- `"type": "module"` is required. tau's packages ship only ES modules, and the top-level `await` and `import` in the examples need it too.
- `node --test` with no arguments runs every `*.test.ts`, `*.test.js`, and similar file in the project. To run a single file, add its path.
- Other test frameworks (Vitest and so on) work too; `scriptedTransport` does not depend on `node:test`.

## Writing the script

```ts
function scriptedTransport(replies: readonly ScriptedReply[], options?: { chunkSize?: number }): ScriptedTransport;
```

The nth request gets the nth item of `replies`. Each item can be:

| Form | The model's reply |
| --- | --- |
| `"some text"` | A text reply; the run ends here (`stopReason` is `"stop"`) |
| `{ toolCalls: [{ name, arguments?, id? }] }` | Calls tools. Without `id`, calls are numbered `call_1`, `call_2`, … in order of appearance |
| `{ text: "…", toolCalls: [...] }` | Says something first, then calls tools |
| `{ error: "…" }` | This request fails. The run ends with a reply whose `stopReason` is `"error"` |
| `(request) => any of the above` | Computed from the request it receives; can be an async function |

When the model calls a tool, the kernel usually sends another request with the tool results, so one tool call usually takes two items: the call itself, and the reply after seeing the result. The exception is a run that ends once the tools have run: every tool result in the batch carries `terminate`, or the `finishTurn` the host configured on the Agent decides to stop. Then there is no next request.

The returned transport has two properties for tests:

| Property | Meaning |
| --- | --- |
| `transport.requests` | Every request received so far, in order. The `messages` of each item is the full content sent to the model in that request |
| `transport.remaining` | How many script items are not used yet. Asserting it is 0 at the end of a test catches a run that ended earlier than expected |

`chunkSize` splits text into several `text_delta` deltas of the given number of characters, for testing extensions that depend on `message_update`. Without it, each piece of text is one delta, and empty text has no delta. Tool calls are not affected: each call is one `tool_call` stream event.

When the script runs out and another request comes, `prompt()` throws instead of passing quietly:

<!-- snippet: examples/extension/testing-example.test.ts#test-script-end -->
```ts
test("a script that is too short rejects the run instead of passing quietly", async () => {
	const { agent } = await setup([addTodo("buy milk")]);
	await assert.rejects(ask(agent, "Remind me to buy milk."), /request 2 has no scripted reply \(the script has 1\)/);
});
```

## Asserting what the model saw

Most of what an extension does ends up as "what the model's next request gained or lost". `transport.requests[n].messages` is the content of request n+1, an array of messages:

<!-- snippet: examples/extension/testing-example.test.ts#test-request -->
```ts
test("the next request tells the model what is on the list", async () => {
	const { agent, transport } = await setup([addTodo("buy milk"), "Noted.", "You have one item."]);
	await ask(agent, "Remind me to buy milk.");
	await ask(agent, "What is on my list?");

	// requests[0]: nothing on the list yet, so the request ends with the user's message.
	assert.equal(lastText(transport.requests[0].messages), "Remind me to buy milk.");
	// requests[1] and requests[2]: the handler's line is the last message.
	assert.equal(lastText(transport.requests[1].messages), "Open to-dos: buy milk");
	assert.equal(lastText(transport.requests[2].messages), "Open to-dos: buy milk");
	// The line was sent, not stored: the conversation has no custom message.
	assert.equal(
		agent.messages.some((message) => message.role === "custom"),
		false,
	);
});
```

Functions commonly used to read request content, all imported from `@yophon/tau-kernel`:

| What you want to see | How |
| --- | --- |
| The text of a message | `messageText(message)` |
| Tool results | `request.messages.filter((m) => m.role === "toolResult")` |
| The system prompt | `getCurrentSystemPrompt(request.messages)` |
| Which tools the model can see | `getCurrentTools(request.messages).map((tool) => tool.name)` |
| Which model this request goes to | `request.model` |

Before you assert, keep three places apart. The same thing looks different in each:

| Where you look | What it is |
| --- | --- |
| `transport.requests[n].messages` | What one request actually sent to the model |
| `agent.messages` | The current conversation: the messages in the session that the model can see |
| `agent.sessionManager().getEntries()` | Every entry in the session log, including those the model cannot see |

- What a `context` handler adds appears only in requests. It is not in the conversation or in the log.
- Messages injected by `before_agent_start` and `custom_message` entries appended by `turn_end` are written to the session, so you can see them in `agent.messages`. Whether they appear in a given request depends on whether a request followed the write.
- `{ type: "custom" }` entries appended by `turn_end` and data written with `api.appendEntry()` are only in the log, not in the other two places.
- A message removed from the context with `ctx.appendContextEdit(id, null)` is still in the log, but it is not in `agent.messages` and is no longer sent to the model.

A script item can also be a function that checks the request the moment it arrives:

<!-- snippet: examples/extension/testing-example.test.ts#test-reply-function -->
```ts
test("a reply can be a function that checks the request it answers", async () => {
	const { agent } = await setup([
		addTodo("buy milk"),
		(request) => {
			assert.equal(lastText(request.messages), "Open to-dos: buy milk");
			return "Noted.";
		},
	]);
	const events = await ask(agent, "Remind me to buy milk.");
	// A failed assertion inside a reply fails that request: the run ends with an error reply, so check
	// the last reply the host received.
	const last = events.filter((event) => event.type === "assistant_message").at(-1);
	assert.equal(last?.message.stopReason, "stop");
});
```

An exception thrown in the function (including a failed assertion) is treated as this request failing: the run ends normally with an error reply, and the test does not fail because of it. So when you use this form, also assert, as above, that the `stopReason` of the last `assistant_message` the host received is not `"error"`. Checking `transport.requests` afterwards does not have this problem, and you should usually prefer it.

## Testing tools

Tools have two layers of checks, so tests see two kinds of error result. When the arguments do not match the JSON Schema in `parameters`, the kernel rejects them and `execute` is never called. When the arguments are valid but the tool itself decides they will not do, the tool returns `errorResult()`.

<!-- snippet: examples/extension/testing-example.test.ts#test-tool-errors -->
```ts
test("bad arguments: the kernel rejects what the schema forbids, the tool what it checks itself", async () => {
	const { agent, transport } = await setup([
		{ toolCalls: [{ name: "todo_add", arguments: {} }] },
		addTodo("   "),
		"Sorry.",
	]);
	await ask(agent, "Add nothing.");
	const toolResults = transport.requests[2].messages.filter((message) => message.role === "toolResult");
	assert.deepEqual(toolResults.map(messageText), [
		// The schema requires `item`: execute() was never called.
		'Invalid arguments for todo_add: arguments: missing required property "item"',
		// The tool's own check, returned with errorResult().
		"item must not be empty",
	]);
});

test("a tool can be called directly, without a model", async () => {
	const { registry } = await setup([], { limit: 1 });
	const tool = registry.tools.get("todo_add");
	assert.ok(tool);
	assert.equal((await tool.execute({ item: "one" })).isError, undefined);
	const full = await tool.execute({ item: "two" });
	assert.equal(full.isError, true);
	assert.deepEqual(full.content, [{ type: "text", text: "The list is full (1 items)." }]);
});
```

The second test does not go through the model: `registry.tools` is the table of tools that loaded extensions registered, and you can take one out and call `execute` directly. This is the fastest way to test edge cases, but it bypasses argument validation and handlers such as `tool_call` and `tool_result`, and if the tool uses `ctx` (the fourth argument of `execute`), you have to provide it yourself. So keep at least one test that goes through the model.

`isError` is an optional field. This tool builds successful results with `textResult()`, which does not set `isError`, so calling `execute` directly reads `undefined`. On an Agent with the extension installed, `isError` is filled in as a boolean before the result reaches the `tool_result` handlers, so a successful result in the `tool_result` event the host receives has `false`. That is why asserting "no error" is written differently in the two places.

## Testing handlers

A handler's return value changes the run, so you test it by letting the run happen and then looking at the result. For each event's return-value effect in [Events](events.md), [`examples/extension/events-effects.test.ts`](../../../examples/extension/events-effects.test.ts) has a matching test you can use as a reference:

| What the handler did | Where to assert |
| --- | --- |
| `context` added or removed content | `transport.requests[n].messages` |
| `before_agent_start` changed the system prompt | `getCurrentSystemPrompt(transport.requests[0].messages)` |
| `tool_call` changed arguments or blocked a call | The arguments the tool actually received; the tool result text in the next request |
| `tool_result` changed the result | The tool result message in the next request |
| `turn_end` asked to continue | `transport.requests.length` |
| Something was written to the session | `agent.messages`, `agent.sessionManager().getEntries()` |

The host fires `session_start` and `session_shutdown`; the kernel never fires them itself. In a test, you are the one who fires them:

<!-- snippet: examples/extension/testing-example.test.ts#test-session -->
```ts
test("session_start empties the list (the host fires it, so the test does)", async () => {
	const { agent, transport, registry } = await setup([addTodo("buy milk"), "Noted.", "Nothing."]);
	await ask(agent, "Remind me to buy milk.");
	await registry.notifySessionStart("startup", agent.extensionContext());
	await ask(agent, "What is on my list?");
	assert.equal(lastText(transport.requests[2].messages), "What is on my list?");
});
```

## Testing session switches and resuming

When an extension's state must be kept per session, or must carry on after the process restarts, test the two cases where the host switches to another session and resumes one. In tests, use the kernel's in-memory session store `InMemorySessionStore`, which writes no files. The code below comes from [`examples/extension/testing-sessions.test.ts`](../../../examples/extension/testing-sessions.test.ts) and still tests the to-do extension above:

<!-- snippet: examples/extension/testing-sessions.test.ts#sessions-setup -->
```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentMessage,
	defaultPlatform,
	ExtensionRegistry,
	InMemorySessionStore,
	messageText,
	SessionRecorder,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { createTodoExtension } from "./testing-extension.ts";

const platform = defaultPlatform();

/** An empty session kept in memory. The metadata and the random source are both required. */
const createSession = (id: string) =>
	new InMemorySessionStore({ id, cwd: "/", timestamp: "2026-01-01T00:00:00.000Z" }, platform.randomBytes);

/** What an agent on `store` needs; the awaiting happens here, before registry.handover(). */
async function optionsOn(registry: ExtensionRegistry, store: InMemorySessionStore, replies: ScriptedReply[]) {
	const transport = scriptedTransport(replies);
	const session = await SessionRecorder.open(store);
	return { transport, options: { platform, model: { id: "scripted" }, transport, extensions: registry, session } };
}

async function ask(agent: Agent, prompt: string): Promise<void> {
	for await (const _event of agent.prompt(prompt)) {
		// drain
	}
}

const addTodo = (item: string) => ({ toolCalls: [{ name: "todo_add", arguments: { item } }] });
const lastText = (messages: readonly AgentMessage[]) => messageText(messages.at(-1) as AgentMessage);
/** The messages a request carried, the system message left out. */
const conversation = (messages: readonly AgentMessage[]) => messages.filter((message) => message.role !== "system");
```

Both constructor arguments of `InMemorySessionStore` are required: the session's metadata (`id`, `cwd`, `timestamp`) and the platform's random source. `SessionRecorder.open(store)` opens a recorder on the store, which you pass as the Agent's `session` option. This extension registers a tool, so each request starts with a system message that holds the tool declarations; `conversation` removes it before the assertions.

Switching sessions: the host switches to another Agent on the same registry with `registry.handover`. The function you pass must build the Agent synchronously; finish the preparation you need to await before the call:

<!-- snippet: examples/extension/testing-sessions.test.ts#test-handover -->
```ts
test("handover: the next session gets a new agent on the same registry", async () => {
	const registry = await ExtensionRegistry.load([{ name: "todo", factory: createTodoExtension() }], { strict: true });
	const first = await optionsOn(registry, createSession("session-a"), [addTodo("buy milk"), "Noted."]);
	let agent = new Agent(first.options);
	await ask(agent, "Remind me to buy milk.");

	const second = await optionsOn(registry, createSession("session-b"), ["Nothing."]);
	// The function must build the agent synchronously: an async one makes handover() reject.
	agent = await registry.handover(() => new Agent(second.options));
	// The session's id is read once the agent has loaded the session: flush() first.
	await agent.flush();
	assert.equal(agent.sessionManager().getSessionId(), "session-b");
	// The kernel does not fire session_start; the host (here, the test) does.
	await registry.notifySessionStart("startup", agent.extensionContext());

	await ask(agent, "What is on my list?");
	// The extension emptied its list in session_start, and session-a's conversation is not sent.
	assert.deepEqual(conversation(second.transport.requests[0].messages).map(messageText), ["What is on my list?"]);
	assert.deepEqual(registry.unhandledErrors, []);
	await registry.close();
});
```

Simulating a process restart: close the old registry, then create a new registry and a new Agent on the same store. The session's id and conversation come back from the store, but the variables in the extension's setup function start fresh:

<!-- snippet: examples/extension/testing-sessions.test.ts#test-restart -->
```ts
test("restart: a new registry and agent on the same store resume the session", async () => {
	const store = createSession("session-a");
	const before = await ExtensionRegistry.load([{ name: "todo", factory: createTodoExtension() }], { strict: true });
	await ask(new Agent((await optionsOn(before, store, [addTodo("buy milk"), "Noted."])).options), "Remind me.");
	// The process ends: close the registry. The store keeps the session.
	await before.close();

	// The process starts again: a new registry, a new agent, the same store.
	const after = await ExtensionRegistry.load([{ name: "todo", factory: createTodoExtension() }], { strict: true });
	const resumed = await optionsOn(after, store, ["You asked me to remember to buy milk."]);
	const agent = new Agent(resumed.options);
	await agent.flush();
	assert.equal(agent.sessionManager().getSessionId(), "session-a");
	await after.notifySessionStart("resume", agent.extensionContext());

	await ask(agent, "What did I ask?");
	const sent = conversation(resumed.transport.requests[0].messages);
	// The earlier conversation comes back from the store...
	assert.equal(messageText(sent[0]), "Remind me.");
	// ...but the extension's list lived in its setup closure and did not survive: no "Open to-dos" line.
	assert.equal(lastText(sent), "What did I ask?");
	await after.close();
});
```

For an extension's state to survive a restart, the extension writes it to the session log and reads it back on resume; see [Writing to the session](session-writes.md#storing-the-extensions-own-data). Test such an extension the same way and assert, after the restart, that the state was read back. For the full description of switching and resuming sessions, see [Lifecycle](lifecycle.md#the-host-switching-sessions).

## Testing cleanup

When the host shuts down, it calls `await registry.close()`. This cancels and awaits the background tasks extensions registered, then runs the cleanup functions each extension registered with `api.onDispose`, and finally returns a report. Neither a task that did not stop nor a cleanup function that threw makes `close()` throw; how the cleanup went is all in the report:

<!-- snippet: examples/extension/testing-example.test.ts#test-close -->
```ts
test("closing the registry runs the cleanup and reports how it went", async () => {
	const saved: string[][] = [];
	const { agent, registry } = await setup([addTodo("buy milk"), "Noted."], {
		save: (items) => void saved.push([...items]),
	});
	await ask(agent, "Remind me to buy milk.");

	const report = await registry.close();
	assert.deepEqual(report, { state: "closed", drain: "completed", pending: [], dispose: "completed", errors: [] });
	// Saved once when the run ended and once by the cleanup.
	assert.deepEqual(saved, [["buy milk"], ["buy milk"]]);
});

test("a cleanup that throws does not reject close(): the report says so", async () => {
	const { registry } = await setup([], {
		save: () => {
			throw new Error("disk full");
		},
	});
	const report = await registry.close();
	assert.equal(report.state, "degraded");
	assert.equal(report.dispose, "failed");
	assert.match(
		report.errors[0].message,
		/Extension "todo" failed to release "to-do list"; it stays unreleased: disk full/,
	);
});
```

The report's fields:

| Field | Values | Meaning |
| --- | --- | --- |
| `state` | `"closed"`, `"degraded"` | `"closed"` when `errors` is empty, otherwise `"degraded"` |
| `drain` | `"completed"`, `"timeout"` | Whether all background tasks ended before the deadline |
| `pending` | array of strings | Labels of background tasks still running when the deadline passed |
| `dispose` | `"completed"`, `"failed"`, `"timeout"`, `"skipped"` | The result of the cleanup functions. `"skipped"` when some background task did not end; the cleanup functions do not run |
| `errors` | array of `Error` | Failed cancel callbacks, timeouts, failed cleanup functions |

After closing, the `api` objects this registry handed out, and the methods on `ctx` that write to the session or register tasks, all throw `stale_extension`. For registering and cancelling background tasks, see [Background tasks](background-tasks.md). `close()` accepts two deadline options (see [Lifecycle](lifecycle.md)), and the deadlines must be Promises. If you pass anything else, `close()` throws `TauError("invalid_options")` synchronously, and by then the registry is already unusable.

When an extension holds timers, child processes, or network connections, `await registry.close()` at the end of every test, or the test process may not exit.

## Testing errors and load failures

What happens after a handler throws depends on the event; the full table is in [When a handler throws](handler-errors.md). In tests, get the isolated errors with `registry.setErrorSink()` or `registry.unhandledErrors`:

<!-- snippet: examples/extension/testing-example.test.ts#test-handler-error -->
```ts
test("a handler that throws: the run still completes and the error is reported", async () => {
	const { agent, registry } = await setup(["Hello."], {
		save: () => {
			throw new Error("disk full");
		},
	});
	const seen: string[] = [];
	registry.setErrorSink(({ event, error }) => seen.push(`${event}: ${error.message}`));

	const events = await ask(agent, "Hi.");
	// agent_end is a notification: its handler's error does not change the run.
	assert.equal(events.at(-1)?.type, "agent_settled");
	assert.equal(lastText(agent.messages), "Hello.");
	assert.deepEqual(seen, ["agent_end: disk full"]);
	// With a sink installed nothing is left in unhandledErrors.
	assert.deepEqual(registry.unhandledErrors, []);
});
```

The other way round, asserting at the end of happy-path tests that `registry.unhandledErrors` is empty (as the first test above does) catches handlers that keep throwing while the run looks perfectly normal.

When a setup function throws, `ExtensionRegistry.load()` does not throw by default; it only records the error in `registry.loadErrors`. Use `strict: true` in the test setup code, so that a broken setup fails the test right away instead of producing a puzzling assertion error on an Agent without the extension:

<!-- snippet: examples/extension/testing-example.test.ts#test-load -->
```ts
test("a setup that throws: strict load rejects, the default load records it", async () => {
	const broken = { name: "todo", factory: createTodoExtension({ limit: 0 }) };
	await assert.rejects(ExtensionRegistry.load([broken], { strict: true }), (error) => {
		assert.ok(error instanceof TauError);
		assert.equal(error.code, "invalid_extension");
		assert.equal(error.message, "1 extension failed to load: todo: limit must be at least 1");
		return true;
	});

	const registry = await ExtensionRegistry.load([broken]);
	assert.equal(registry.loadErrors.length, 1);
	assert.equal(registry.loadErrors[0].extension, "todo");
	assert.equal(registry.tools.has("todo_add"), false);
});
```

## Setting up type checking

When Node runs a `.ts` file, it only strips the type annotations and **does no type checking**. Code with type errors still runs, and the tests may still pass. Type checking needs a separate run of the TypeScript compiler.

Install TypeScript 5.8 or later and the Node type declarations:

```bash
npm install --save-dev typescript @types/node
```

`tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src", "test"]
}
```

| Option | Why it is needed |
| --- | --- |
| `noEmit` | Check only; generate no files. At run time Node reads the `.ts` files directly |
| `allowImportingTsExtensions` | Allows `import "./my-extension.ts"`. When Node runs `.ts` directly, import paths must include the file extension |
| `erasableSyntaxOnly` | Node can only strip type annotations; it cannot transform `enum`, `namespace`, or constructor parameter properties. This option makes the compiler report an error when you use them |
| `verbatimModuleSyntax` | Imports used only as types must be written as `import type` or `import { type X }`; otherwise Node looks for an export that does not exist at run time |

Set `include` to the directories that hold your own source and tests; `src` and `test` above are only examples. Both the test files and the extension under test must be within the checked range.

Then wire the check into your scripts so that type checking runs before the tests:

```json
{
  "scripts": {
    "check": "tsc --noEmit",
    "test": "tsc --noEmit && node --test"
  }
}
```

## Common pitfalls

- **Use a new registry for each test.** State in an extension factory's closure belongs to the registry, not to a prompt. When several tests share one registry, state left by one test affects the next.
- **One tool call usually needs two script items.** If you write only the call and not the reply after it, the run throws at the second request because there is no matching reply.
- **`transport.requests[0].messages[0]` is usually the system message.** Picking messages by position is error-prone; prefer filtering by `role`, or take the last one with `.at(-1)`.
- **Type declarations for custom events apply to the whole project.** An event that a test file adds to `ExtensionEventMap` with `declare module "@yophon/tau-kernel"` is visible to every other file under the same `tsconfig.json`.
- **Do not call a real model in automated tests.** A real model's replies differ every time, and it needs a key and costs money. To see how a real model behaves, write a separate script you run by hand, and do not end its file name with `.test.ts`.

## Related

- [Events](events.md)
- [When a handler throws](handler-errors.md)
- [Background tasks](background-tasks.md)
- [Lifecycle](lifecycle.md)
- [Testing your host without an API key](../embed/testing.md)
