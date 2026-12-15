// Tests of an extension (testing-extension.ts) with node's own test runner and a scripted model.
// Run: node --test examples/extension/testing-example.test.ts
// No key and no network: scriptedTransport answers the n-th request with the n-th reply.
// #region setup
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
// #endregion setup

// #region test-tool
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
// #endregion test-tool

// #region test-request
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
// #endregion test-request

// #region test-reply-function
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
// #endregion test-reply-function

// #region test-tool-errors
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
// #endregion test-tool-errors

// #region test-session
test("session_start empties the list (the host fires it, so the test does)", async () => {
	const { agent, transport, registry } = await setup([addTodo("buy milk"), "Noted.", "Nothing."]);
	await ask(agent, "Remind me to buy milk.");
	await registry.notifySessionStart("startup", agent.extensionContext());
	await ask(agent, "What is on my list?");
	assert.equal(lastText(transport.requests[2].messages), "What is on my list?");
});
// #endregion test-session

// #region test-close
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
// #endregion test-close

// #region test-handler-error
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
// #endregion test-handler-error

// #region test-load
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
// #endregion test-load

// #region test-script-end
test("a script that is too short rejects the run instead of passing quietly", async () => {
	const { agent } = await setup([addTodo("buy milk")]);
	await assert.rejects(ask(agent, "Remind me to buy milk."), /request 2 has no scripted reply \(the script has 1\)/);
});
// #endregion test-script-end
