// P115: the scenarios every host environment runs (test-fixtures/scenarios), here on Node over the
// in-memory wire. This run is the baseline: the QuickJS, browser and mini-program smokes and the React
// Native e2e compare their own summary with it item by item, so what a summary must say is pinned here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type RunSummary, runScenarios, type ScenarioSummary } from "../../../test-fixtures/scenarios/scenarios.ts";
import { memoryHost } from "../../../test-fixtures/scenarios/wire.ts";

let summary: Promise<ScenarioSummary> | undefined;
const scenarios = () => (summary ??= runScenarios(memoryHost()));

/** What the loop and the Agent must agree on: `stored` is each usage's own (rows, session entries). */
const shared = ({ stored: _stored, ...rest }: RunSummary) => rest;

test("P115: a streamed answer", async () => {
	const { loop, agent } = (await scenarios()).stream;
	assert.deepEqual(shared(loop), {
		requests: 1,
		sent: ["system,user"],
		events: ["text_delta", "text_delta", "assistant_message", "agent_end", "agent_settled"],
		text: "你好，世界 ☀️",
		roles: ["system", "user", "assistant"],
		stop: "stop",
		aborted: false,
		ran: [],
		results: [],
	});
	assert.deepEqual(shared(agent), shared(loop));
	assert.deepEqual(loop.stored, ["system", "user", "assistant!"]);
	assert.deepEqual(agent.stored, ["system", "user", "assistant"]);
});

test("P115: one tool call and the answer after it", async () => {
	const { loop, agent } = (await scenarios()).tool;
	assert.equal(loop.requests, 2);
	assert.deepEqual(loop.sent, ["system,user", "system,user,assistant,toolResult"]);
	assert.deepEqual(loop.ran, ["北京"]);
	assert.deepEqual(loop.results, ["北京：晴，25°C"]);
	assert.equal(loop.text, "北京今天晴，25°C");
	assert.deepEqual(loop.roles, ["system", "user", "assistant", "toolResult", "assistant"]);
	assert.deepEqual(loop.events, [
		"tool_call_delta",
		"assistant_message",
		"tool_start",
		"tool_result",
		"text_delta",
		"text_delta",
		"assistant_message",
		"agent_end",
		"agent_settled",
	]);
	assert.deepEqual(shared(agent), shared(loop));
	assert.deepEqual(loop.stored, ["system", "user", "assistant", "toolResult", "assistant!"]);
	assert.deepEqual(agent.stored, ["system", "user", "assistant", "toolResult", "assistant"]);
});

test("P115: a run cancelled at the model channel's hold", async () => {
	const { loop, agent } = (await scenarios()).cancel;
	assert.deepEqual(shared(loop), {
		requests: 1,
		sent: ["system,user"],
		events: ["text_delta", "text_delta", "assistant_message", "agent_end", "agent_settled"],
		// Everything before the hold was read before the cancellation.
		text: "先说一半",
		roles: ["system", "user", "assistant"],
		stop: "aborted",
		aborted: true,
		ran: [],
		results: [],
	});
	assert.deepEqual(shared(agent), shared(loop));
	// The cancelled reply is stored as the message that ends its run: the history has nothing unanswered.
	assert.deepEqual(loop.stored, ["system", "user", "assistant!"]);
	assert.deepEqual(agent.stored, ["system", "user", "assistant"]);
});

test("P115: a conversation continued from what an earlier run stored", async () => {
	const { loop, agent } = (await scenarios()).continue;
	assert.equal(loop.requests, 1);
	// The earlier question and answer reach the model again, under the one system message.
	assert.deepEqual(loop.sent, ["system,user,assistant,user"]);
	assert.equal(loop.text, "暗号是青柠 🍋");
	assert.deepEqual(loop.roles, ["system", "user", "assistant", "user", "assistant"]);
	assert.equal(loop.stop, "stop");
	assert.deepEqual(shared(agent), shared(loop));
	// The loop appends only what this run added; the resumed session holds both runs.
	assert.deepEqual(loop.stored, ["user", "assistant!"]);
	assert.deepEqual(agent.stored, ["system", "user", "assistant", "user", "assistant"]);
});

test("P123: a value that matches a schema, after one correction", async () => {
	const { loop, agent } = (await scenarios()).output;
	assert.equal(loop.requests, 2);
	assert.deepEqual(loop.ran, ['{"city":"北京","high":25}']);
	assert.match(loop.results[0] ?? "", /high: must be <= 60, got 99/);
	assert.deepEqual(loop.roles, ["system", "user", "assistant", "toolResult", "assistant", "toolResult"]);
	assert.deepEqual(shared(agent), shared(loop));
});
