// Talking to a run in progress: steer() gets a message in before the model's next request,
// followUp() adds one for when the model would otherwise stop. Both queues outlive a cancelled run.
// Run: node examples/embed/control-queues.ts
// The model is scripted, so this needs no API key and prints the same text every time.
import {
	Agent,
	type AgentEvent,
	defaultPlatform,
	messageText,
	type TauAbortSignal,
	type Tool,
	type TransportRequest,
	textResult,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";

/** Wait `ms`, or until the signal fires. */
const pause = (ms: number, signal?: TauAbortSignal): Promise<void> =>
	new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			resolve();
		});
	});

const readFile: Tool = {
	name: "read_file",
	description: "Read a file of the project.",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	async execute(args, signal, onUpdate) {
		onUpdate?.(`reading ${String(args.path)}`);
		await pause(20, signal);
		return textResult(`(contents of ${String(args.path)})`);
	},
};

const read = (path: string): ScriptedReply => ({ toolCalls: [{ name: "read_file", arguments: { path } }] });
/** A scripted reply that names the message its request ended with: what the model was just told. */
const echo =
	(label: string): ScriptedReply =>
	(request: TransportRequest) =>
		`${label}, after reading "${messageText(request.messages.at(-1)!)}".`;

function newAgent(replies: ScriptedReply[]): Agent {
	return new Agent({
		platform: defaultPlatform(),
		model: { id: "scripted" },
		transport: scriptedTransport(replies),
		tools: [readFile],
	});
}

function print(event: AgentEvent): void {
	if (event.type === "tool_update") console.log(`[tool] ${event.partialOutput}`);
	// A queued message is announced when it enters the conversation, not when it was queued.
	else if (event.type === "user_message") console.log(`[delivered] ${messageText(event.message)}`);
	else if (event.type === "assistant_message" && messageText(event.message) !== "") {
		console.log(`[model] ${messageText(event.message)}`);
	} else if (event.type === "agent_end") console.log("[agent_end]");
	else if (event.type === "agent_settled") console.log(`[agent_settled] aborted: ${event.aborted}`);
}

console.log("== 1. steer() and followUp(), both sent while the first tool is running ==");
{
	// The model reads two files, one per turn, then answers. Each text reply quotes what it was last told.
	// #region steer-followup
	const agent = newAgent([read("package.json"), read("README.md"), echo("Answer"), echo("Second answer")]);
	let sent = false;
	for await (const event of agent.prompt("Does the README's start command still work?")) {
		print(event);
		// The first tool reports progress: it is running. The user types two more messages now.
		if (event.type === "tool_update" && !sent) {
			sent = true;
			// A follow-up waits until the model has nothing left to do for the current question.
			await agent.followUp("Then check the test command too.");
			// Steering does not wait that long: it is delivered before the model's next request.
			await agent.steer("Only look at Windows.");
		}
	}
	// #endregion
}

console.log("\n== 2. A cancelled run leaves both queues as they were ==");
{
	// #region clear-queue
	const agent = newAgent([read("package.json"), "never requested"]);
	for await (const event of agent.prompt("Does the README's start command still work?")) {
		print(event);
		if (event.type === "tool_update") {
			await agent.steer("Only look at Windows.");
			await agent.followUp("Then check the test command too.");
			agent.abort();
		}
	}
	// Neither message was delivered. Left alone, both would enter the conversation during the next
	// prompt. clearQueue() empties the queues and returns what was in them, for the host to put back
	// into its input box.
	console.log(`queued: ${agent.hasQueuedMessages()}`);
	const { steering, followUp } = agent.clearQueue();
	console.log(`steering: ${steering.map(messageText).join(" | ")}`);
	console.log(`followUp: ${followUp.map(messageText).join(" | ")}`);
	console.log(`queued: ${agent.hasQueuedMessages()}`);
	// #endregion
}
