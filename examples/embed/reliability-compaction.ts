// Compaction on a bare Agent: when the context nears the model's window, older messages are
// replaced by a summary. The session keeps the original entries.
// Run: node examples/embed/reliability-compaction.ts

import { type CompactionEvent, createCompaction } from "@yophon/tau-ext-compaction";
import { Agent, type AgentEvent, ExtensionRegistry, messageText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

/** Print a run's text, long replies cut short. */
async function print(run: AsyncIterable<AgentEvent>): Promise<void> {
	let text = "";
	for await (const event of run) if (event.type === "text_delta") text += event.delta;
	console.log(text.length > 60 ? `${text.slice(0, 40)}... (${text.length} characters)` : text);
}

// #region models
/** A reply of about 300 tokens, so that two of them nearly fill the small context window below. */
const longAnswer = (topic: string): string => `${topic}: ${"details ".repeat(150)}end.`;

// The agent's model: one reply for each of the five questions asked below.
const transport = scriptedTransport([
	longAnswer("Paris"),
	longAnswer("Lyon"),
	"Marseille is on the Mediterranean.",
	longAnswer("Nice"),
	"Lille is in the north.",
]);
// Summaries are requests to a model too. Here they go to a model of their own, which answers
// every request with the same text. One compaction can make more than one summary request.
const summaries = scriptedTransport(Array.from({ length: 8 }, () => "The user asked about French cities."));
// #endregion

// #region install
// What the compactions of a run report: called inside the run, in order with the agent's events.
const onEvent = (event: CompactionEvent): void => {
	if (event.type === "compaction") {
		console.log(`[compaction: ${event.reason}] ${event.result.tokensBefore} tokens before`);
	} else if (event.type === "compaction_failed") {
		console.log(`[compaction failed: ${event.reason}] ${event.errorMessage ?? "cancelled"}`);
	}
};

const compaction = createCompaction({
	onEvent,
	// Optional. Without it the summary requests go to the agent's own model and transport.
	summaryModel: { transport: summaries, model: "scripted-small" },
});
// Like createRetry(), createCompaction() returns an object whose `extension` member is the extension.
const registry = await ExtensionRegistry.load([compaction.extension], { strict: true });
const agent = new Agent({
	// Automatic compaction needs the context window: the kernel has no model database, so the host
	// states it. This one is tiny so that the example compacts after two answers.
	model: { id: "scripted", contextWindow: 700 },
	transport,
	extensions: registry,
});
// #endregion

const context = (): string => {
	const { tokens, contextWindow, reserveTokens } = compaction.usage(agent);
	const roles = agent.messages.map((message) => message.role).join(", ");
	return `context: about ${tokens} of ${contextWindow} tokens (compacts above ${(contextWindow ?? 0) - (reserveTokens ?? 0)}); messages: ${roles}`;
};

await print(agent.prompt("Tell me about Paris."));
await print(agent.prompt("Tell me about Lyon."));
console.log(context());

// Before this request goes out the context is over the threshold, so it is compacted first.
await print(agent.prompt("And Marseille?"));
console.log(context());
// The summary takes the place of the messages it covers. The entries themselves stay in the session.
const summary = agent.messages.find((message) => message.role === "compactionSummary");
console.log(`summary starts: ${summary ? messageText(summary).split("\n")[0] : "none"}`);
console.log(`entries in the session: ${agent.sessionManager().getEntries().length}`);

await print(agent.prompt("Tell me about Nice."));
console.log(context());

// #region manual
// Compact now, between runs. Resolves to the result, or to undefined when there is nothing to
// compact yet; rejects when the compaction fails. The `onEvent` of createCompaction() reports the
// compactions the agent's runs make; to get the events of this one, pass an `onEvent` here.
const result = await compaction.compact(agent, { customInstructions: "Keep it to one sentence." });
console.log(`manual compaction: ${result ? `done, ${result.tokensBefore} tokens before` : "nothing to compact"}`);
// #endregion
console.log(context());

await print(agent.prompt("And Lille?"));
console.log(`requests: ${transport.requests.length} to the model, ${summaries.requests.length} for summaries`);
