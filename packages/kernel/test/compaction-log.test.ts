// P22d：压缩跑在会话投影上（pi 1.2.0 coding-agent compaction.ts），用量从日志折叠。
// P67：只看算法的用例（切点、拆分轮次、序列化）搬到了 ext-compaction/test/compaction.test.ts；
// P74：占用估算和 /compact 之后的用例搬到了 ext-compaction/test/usage.test.ts。
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, type AgentOptions } from "../src/agent.ts";
import { type AgentMessage, emptyUsage, type Usage } from "../src/messages.ts";
import { buildSessionProjection } from "../src/projection.ts";
import type { SessionEntry } from "../src/session.ts";
import type { ChatTransport } from "../src/transport.ts";
import { runSubagent } from "./child.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform } from "./helpers.ts";

function usage(total: number, cost = 0): Usage {
	return { ...emptyUsage(), input: total, totalTokens: total, cost: { ...emptyUsage().cost, total: cost } };
}

const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });
const assistant = (text: string, u = emptyUsage()): AgentMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-completions",
	provider: "p",
	model: "m",
	usage: u,
	stopReason: "stop",
	timestamp: 1,
});

function chain(items: (AgentMessage | Record<string, unknown>)[]): SessionEntry[] {
	return items.map((item, i) => {
		const base = { id: `e${i + 1}`, parentId: i === 0 ? null : `e${i}`, timestamp: "2026-10-16T00:00:00.000Z" };
		return ("role" in item ? { ...base, type: "message", message: item } : { ...base, ...item }) as SessionEntry;
	});
}

test("a self-referential firstKeptEntryId (pi 0.87.0 retain-none) keeps nothing before the compaction", () => {
	const entries = chain([
		user("old"),
		assistant("old answer"),
		{ type: "compaction", summary: "S1", firstKeptEntryId: "e3", tokensBefore: 10 },
		user("new"),
	]);
	assert.deepEqual(
		buildSessionProjection(entries).messages.map((message) => message.role),
		["compactionSummary", "user"],
	);
});

test("a subagent's usage is billed to the parent session through the tool result", async () => {
	let calls = 0;
	const reply = (content: unknown[], totalTokens: number, stopReason: string) =>
		({ ...assistant(""), content, usage: usage(totalTokens), stopReason }) as Extract<
			AgentMessage,
			{ role: "assistant" }
		>;
	const transport: ChatTransport = async function* () {
		calls++;
		if (calls === 1) {
			yield {
				type: "response_end",
				message: reply([{ type: "toolCall", id: "t1", name: "delegate", arguments: {} }], 10, "toolUse"),
			};
		} else {
			yield { type: "response_end", message: reply([{ type: "text", text: `r${calls}` }], 100, "stop") };
		}
	};
	const options: AgentOptions = withCompat({
		config: { baseUrl: "https://fake.test/v1", model: "fake" },
		platform: fakePlatform([]),
		transport,
		tools: [
			{
				name: "delegate",
				description: "Run a subagent",
				parameters: { type: "object", properties: {} },
				execute: async (_args, signal, _onUpdate, ctx) => {
					const run = ctx ? await runSubagent(() => ({ agent, options }), "child work", {}, signal) : undefined;
					return { content: [{ type: "text", text: run?.text ?? "" }], usage: run?.usage };
				},
			},
		],
	});
	const agent = new Agent(options);
	for await (const _event of agent.prompt("parent work")) {
		// drain
	}
	const result = agent.messages.find((message) => message.role === "toolResult");
	assert.equal(result?.role === "toolResult" ? result.usage?.totalTokens : undefined, 100);
	// parent tool call (10) + child turn (100, via the tool result) + parent final (100)
	assert.equal(agent.getSessionUsage().totalTokens, 210);
});
