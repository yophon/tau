// Going back to an earlier point of a conversation and continuing from there: the session is a
// tree, and the agent follows one branch of it.
// Run: node examples/embed/sessions-branch.ts
import { Agent, type AgentEvent, messageText, type Tool, textResult } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createTreeNavigation } from "@yophon/tau-sessions";

async function print(run: AsyncIterable<AgentEvent>): Promise<void> {
	for await (const event of run) if (event.type === "text_delta") process.stdout.write(event.delta);
	console.log();
}

const agent = new Agent({
	model: { id: "scripted" },
	transport: scriptedTransport(["Paris.", "About two million.", "It lies on the Seine.", "Yes: two questions."]),
});
const conversation = (): string =>
	agent.messages.map((message) => `${message.role}: ${messageText(message)}`).join(" / ");

await print(agent.prompt("What is the capital of France?"));
await print(agent.prompt("How many people live there?"));
console.log(`branch: ${conversation()}`);

// #region navigate
// Every message of the conversation is an entry of the session, and each entry has an id.
const secondQuestion = agent.messages.filter((message) => message.role === "user")[1];
const entryId = agent.entryIdOf(secondQuestion);
if (!entryId) throw new Error("The message is not in the session");
const oldLeaf = agent.sessionManager().getLeafId();

// Selecting a user message moves the conversation to just before it and hands its text back, so
// the user can edit and send it again. Selecting any other entry continues right after that entry.
// `summarize: false`: no summary of the branch being left is written.
const navigation = createTreeNavigation();
const { editorText } = await navigation.navigate(agent, entryId, { summarize: false });
console.log(`back before: "${editorText}"`);
console.log(`branch: ${conversation()}`);

// The next question starts a new branch. The old one stays in the session.
await print(agent.prompt("Which river is it on?"));
console.log(`branch: ${conversation()}`);
console.log(`entries in the session: ${agent.sessionManager().getEntries().length}`);
// #endregion

// #region move-leaf
// The mechanism under navigate(): move the leaf, the entry the conversation continues from.
// Here it goes back to the end of the first branch.
if (oldLeaf) await agent.moveLeaf(() => ({ leafId: oldLeaf }));
console.log(`branch: ${conversation()}`);
await print(agent.prompt("Is that everything I asked?"));
// #endregion

// Undoing the last prompt, in a conversation where the user also steered a run.
const lookUp: Tool = {
	name: "look_up",
	description: "Look a fact up.",
	parameters: { type: "object", properties: {} },
	async execute(_args, _signal, onUpdate) {
		onUpdate?.("looking it up");
		return textResult("2.1 million");
	},
};
const other = new Agent({
	model: { id: "scripted" },
	transport: scriptedTransport(["Paris.", { toolCalls: [{ name: "look_up" }] }, "About 12 million with the suburbs."]),
	tools: [lookUp],
});
const otherBranch = (): string =>
	other.messages
		.filter((message) => message.role !== "system")
		.map((message) => `${message.role}: ${messageText(message)}`)
		.join(" / ");

// #region undo
/** Where the conversation stood before each prompt, the latest last. Undo goes back there. */
const undoPoints: (string | null)[] = [];

async function send(input: string): Promise<void> {
	// The session view is empty until the agent has loaded the session; flush() waits for that.
	await other.flush();
	undoPoints.push(other.sessionManager().getLeafId());
	for await (const event of other.prompt(input)) {
		// The user adds a remark while the tool runs.
		if (event.type === "tool_update") await other.steer("Count the suburbs too.");
	}
}

async function undo(): Promise<void> {
	const point = undoPoints.pop();
	// null: the prompt was the first of the session; the conversation goes back to empty.
	if (point !== undefined) await other.moveLeaf(() => ({ leafId: point }));
}
// #endregion

await send("What is the capital of France?");
await send("How many people live there?");
console.log(`\nbranch: ${otherBranch()}`);

// #region undo-wrong
// Wrong: the last user message is not always the last prompt. A steering message (and a follow-up
// message) enters the conversation as a user message too.
const lastUserMessage = other.messages.filter((message) => message.role === "user").at(-1);
const wrongTarget = lastUserMessage && other.entryIdOf(lastUserMessage);
if (wrongTarget) await navigation.navigate(other, wrongTarget, { summarize: false });
console.log(`back before the last user message: ${otherBranch()}`);
// #endregion

await undo();
console.log(`after undo(): ${otherBranch()}`);
