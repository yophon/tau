// Testing a host without an API key: an agent with one tool of the application, driven by a
// scripted model. Every test says what the model replies and checks what the host did with it.
// Run: node --test examples/embed/testing-host.test.ts
// #region setup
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
// #endregion

// #region test-tool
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
// #endregion

// #region test-bad-arguments
test("arguments that do not match the schema never reach the tool", async () => {
	const { agent, transport } = start([lookup(1001), lookup("1001"), "Order 1001 has shipped."]);

	await ask(agent, "Where is order 1001?");

	// The first call passed a number. The model was told, and its second call was run.
	const results = transport.requests[2].messages.filter((message) => message.role === "toolResult");
	assert.match(messageText(results[0]), /^Invalid arguments for lookup_order: /);
	assert.equal(messageText(results[1]), "shipped");
});
// #endregion

// #region test-request
test("a reply can be computed from the request it answers", async () => {
	const { agent } = start([
		lookup("1002"),
		// A function receives the request and returns any of the other forms.
		(request) => `The order is ${messageText(request.messages.at(-1)!)}.`,
	]);

	await ask(agent, "Where is order 1002?");

	assert.equal(messageText(agent.messages.at(-1)!), "The order is being packed.");
});
// #endregion

// #region test-cancel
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
// #endregion

// #region test-failed-request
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
// #endregion

// #region test-seed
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
// #endregion

// #region test-own-transport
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
// #endregion

// #region test-script-end
test("a script that is too short rejects the run", async () => {
	// The tool call needs a second request, and the script has no reply for it.
	const { agent } = start([lookup("1001")]);

	await assert.rejects(ask(agent, "Where is order 1001?"), /request 2 has no scripted reply \(the script has 1\)/);
});
// #endregion

// #region test-assert-in-reply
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
// #endregion
