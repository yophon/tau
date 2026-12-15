// Going back to an earlier point of a conversation and continuing from there: the session is a
// tree, and the agent follows one branch of it.
// Run: node examples/embed/sessions-branch.ts
import { Agent, type AgentEvent, messageText } from "@yophon/tau-kernel";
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
