// Testing the wire format without an API key: the real OpenAI-compatible transport, pointed at a
// fake model server on this machine. The server answers each request with prepared stream chunks,
// an HTTP error, or a stream that breaks off.
// Run: node --test examples/embed/testing-http.test.ts
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Agent, type AgentEvent, defaultPlatform, messageText, type Tool, textResult } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

// #region server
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
// #endregion

// #region chunks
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
// #endregion

const lookupOrder: Tool = {
	name: "lookup_order",
	description: "The status of an order.",
	parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
	execute: async () => textResult("shipped"),
};

// #region agent
/** An agent whose transport is the real OpenAI-compatible one, sending to the fake server. */
function agentFor(baseUrl: string): Agent {
	const platform = defaultPlatform();
	// No API key is needed: the fake server does not check one.
	const transport = createOpenAICompatTransport({ baseUrl, model: "fake-model" }, platform);
	return new Agent({ platform, model: { id: "fake-model" }, transport, tools: [lookupOrder] });
}
// #endregion

async function ask(agent: Agent, input: string): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt(input)) events.push(event);
	return events;
}

const deltas = (events: AgentEvent[]): string[] =>
	events.flatMap((event) => (event.type === "text_delta" ? [event.delta] : []));

// #region test-stream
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
// #endregion

// #region test-http-error
test("a response other than 2xx ends the run with an error reply", async (t) => {
	const model = await startFakeModel([{ status: 500, body: '{"error":"upstream down"}' }]);
	t.after(model.close);
	const agent = agentFor(model.baseUrl);

	await ask(agent, "Where is order 1001?");

	const last = agent.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "error");
	assert.equal(last.errorMessage, 'HTTP 500: {"error":"upstream down"}');
});
// #endregion

// #region test-break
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
// #endregion

// #region test-no-finish
test("a stream that ends without a finish_reason fails", async (t) => {
	// The server closes the stream normally, but no chunk carried a finish_reason.
	const model = await startFakeModel([{ chunks: [text("Order 1001 has shipped.")] }]);
	t.after(model.close);
	const agent = agentFor(model.baseUrl);

	await ask(agent, "Where is order 1001?");

	const last = agent.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "error");
	assert.equal(last.errorMessage, "Stream ended without finish_reason");
});
// #endregion
