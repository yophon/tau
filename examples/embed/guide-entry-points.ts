// The three ways into the kernel, each asked the same question by a scripted model.
// Run: node examples/embed/guide-entry-points.ts
import { Agent, type AgentEvent, type AgentMessage } from "@yophon/tau-kernel";
import { AgentCore } from "@yophon/tau-kernel/compose";
import { runLoop } from "@yophon/tau-kernel/loop";
import { createTurnLoop } from "@yophon/tau-kernel/standard";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// #region print
/** A helper of this example: read one run to its end and print its text on a line of its own. */
async function print(label: string, run: AsyncIterable<AgentEvent>): Promise<void> {
	process.stdout.write(`${label}: `);
	for await (const event of run) if (event.type === "text_delta") process.stdout.write(event.delta);
	console.log();
}
// #endregion

// #region loop
// The lightweight loop is a function. The host keeps the messages: it receives each new one
// through `append` and passes what it stored back as `history` on the next call.
const history: AgentMessage[] = [];
const remember = (message: AgentMessage): void => {
	history.push(message);
};
const model = scriptedTransport(["Paris.", "About two million."]);

await print(
	"loop",
	runLoop({ model: "scripted", transport: model, input: "What is the capital of France?", history, append: remember }),
);
await print(
	"loop",
	runLoop({ model: "scripted", transport: model, input: "How many people live there?", history, append: remember }),
);
// #endregion
console.log(`loop: the host stored ${history.map((message) => message.role).join(", ")}`);

// #region agent
// The default Agent is an object. It keeps the conversation in its session log (in memory unless
// you give it a session), and it is where tools and extensions go.
const agent = new Agent({
	model: { id: "scripted" },
	transport: scriptedTransport(["Paris.", "About two million."]),
});

await print("agent", agent.prompt("What is the capital of France?"));
await print("agent", agent.prompt("How many people live there?"));
// #endregion
console.log(`agent: the agent holds ${agent.messages.map((message) => message.role).join(", ")}`);

// #region compose
// Chosen parts: the body of the default Agent, built from the parts you name. Only the loop is
// required. Here it is the standard one; the session log defaults to the standard log, and with no
// tool execution named the agent declares no tools and the bundle carries no tool scheduler.
const core = new AgentCore(
	{ model: { id: "scripted" }, transport: scriptedTransport(["Paris."]) },
	{ loop: createTurnLoop },
);

await print("compose", core.prompt("What is the capital of France?"));
// #endregion
