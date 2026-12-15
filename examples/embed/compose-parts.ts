// Building an agent from parts you pick: the loop, the session log and the tool execution.
// Run: node examples/embed/compose-parts.ts
// The model is scripted, so this needs no API key and prints the same text every time.
import {
	type AgentMessage,
	defaultPlatform,
	TauError,
	type Tool,
	textResult,
	toolResultText,
} from "@yophon/tau-kernel";
import { AgentCore, type AgentLog, type SessionFactory } from "@yophon/tau-kernel/compose";
import { batchToolExecution, createTurnLoop } from "@yophon/tau-kernel/standard";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const platform = defaultPlatform();
const model = { id: "scripted" };

const add: Tool = {
	name: "add",
	description: "Add two numbers.",
	parameters: {
		type: "object",
		properties: { a: { type: "number" }, b: { type: "number" } },
		required: ["a", "b"],
	},
	execute: async (args) => textResult(String(Number(args.a) + Number(args.b))),
};

async function ask(agent: AgentCore, input: string): Promise<void> {
	console.log(`> ${input}`);
	for await (const event of agent.prompt(input)) {
		if (event.type === "tool_result") console.log(`[tool result] ${toolResultText(event.result)}`);
		if (event.type === "text_delta") process.stdout.write(event.delta);
		if (event.type === "agent_end") console.log();
	}
}

console.log("== 1. A chat agent: the standard loop, no tool execution ==");
{
	// #region chat-only
	// Only `loop` is required. Left out, `session` is the standard log and `tools` runs nothing,
	// so the tool scheduler is not part of the bundle.
	const agent = new AgentCore({ platform, model, transport: scriptedTransport(["Paris."]) }, { loop: createTurnLoop });
	// #endregion
	await ask(agent, "What is the capital of France?");

	// #region chat-only-tools
	try {
		// Tools given to an agent that cannot run them are refused when it is built.
		new AgentCore({ platform, model, transport: scriptedTransport([]), tools: [add] }, { loop: createTurnLoop });
	} catch (error) {
		if (error instanceof TauError) console.log(`${error.code}: ${error.message}`);
	}
	// #endregion
}

console.log("\n== 2. The standard loop and tools over a log of your own ==");
{
	// #region array-log
	/** A session log with the three required members: the messages, in an array. */
	const stored: AgentMessage[] = [];
	const arrayLog: SessionFactory = ({ seed }) => {
		// `seed` is AgentOptions.initialMessages.
		let messages: readonly AgentMessage[] = Object.freeze([...seed]);
		const log: AgentLog = {
			// A new frozen array after each write: a reader of the old one never sees it change.
			get messages() {
				return messages;
			},
			// Resolve once the message is stored and part of `messages`. Reject, and the run rejects.
			// Storing cannot fail halfway here, so the second argument (onRecorded) is not needed.
			async record(message) {
				stored.push(message);
				messages = Object.freeze([...messages, message]);
				return String(messages.length);
			},
			// Nothing is written in the background here, so there is nothing to wait for.
			async flushWrites() {},
		};
		return log;
	};

	const agent = new AgentCore(
		{
			platform,
			model,
			transport: scriptedTransport([{ toolCalls: [{ name: "add", arguments: { a: 2, b: 40 } }] }, "2 + 40 = 42."]),
			tools: [add],
		},
		{ loop: createTurnLoop, session: arrayLog, tools: batchToolExecution },
	);
	// #endregion
	await ask(agent, "What is 2 + 40?");
	console.log(`stored: ${stored.map((message) => message.role).join(", ")}`);

	// #region unsupported
	// What needs a member the log does not have is refused, by name, instead of being dropped.
	try {
		agent.sessionManager();
	} catch (error) {
		if (error instanceof TauError) console.log(`${error.code}: ${error.message}`);
	}
	await agent.setSessionName("Sums").catch((error: TauError) => console.log(`${error.code}: ${error.message}`));
	// A model switch needs no entry: it takes effect, and this log just keeps no record of it.
	agent.setModel("another-model");
	console.log(`model: ${agent.model}`);
	// #endregion
}
