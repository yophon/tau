// P122: agent.steer() refuses while nothing runs, so runSubagent keeps what reaches a child before
// its run starts or as it ends: the child still reads it, as send_message told its sender.
import assert from "node:assert/strict";
import { it } from "node:test";
import { Agent, ExtensionRegistry, messageText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { runSubagent, type SubagentHandle } from "../src/index.ts";

async function setup(replies: string[]) {
	const transport = scriptedTransport(replies);
	const options = { model: { id: "m" }, transport, extensions: await ExtensionRegistry.load([]) };
	const parent = new Agent(options);
	const createAgent = () => new Agent({ ...options, extensions: undefined });
	return { ctx: parent.extensionContext(), createAgent };
}
const asked = (handle: SubagentHandle) =>
	handle.messages().flatMap((message) => (message.role === "user" ? [messageText(message)] : []));

it("a message sent as the child is created reaches its first run", async () => {
	const { ctx, createAgent } = await setup(["one", "two"]);
	let handle!: SubagentHandle;
	const onSpawn = (spawned: SubagentHandle) => {
		handle = spawned;
		handle.steer("and the tests");
	};
	await runSubagent(ctx, "look around", { createAgent, onSpawn });
	assert.deepEqual(asked(handle), ["look around", "and the tests"]);
});

it("a message sent as the child's run ends is its next instruction", async () => {
	const { ctx, createAgent } = await setup(["one", "two"]);
	let handle!: SubagentHandle;
	let sent = false;
	const result = await runSubagent(ctx, "look around", {
		createAgent,
		onSpawn: (spawned) => {
			handle = spawned;
		},
		onEvent: (event) => {
			if (event.type !== "agent_settled" || sent) return;
			sent = true;
			handle.steer("one more thing");
		},
	});
	assert.deepEqual(asked(handle), ["look around", "one more thing"]);
	assert.equal(result.text, "two");
});
