// The smallest host for an extension: load it, build an agent, ask one question, close.
//
//   node examples/extension/first-host.ts
//
// #region host
import { Agent, defaultPlatform, ExtensionRegistry, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import wordCount from "./word-count.ts";

// The model channel: what the agent sends its requests through. This one is a script, so no key is
// needed: it answers the first request with a tool call and the second with a text. A channel for a
// real model comes from @yophon/tau-providers.
const transport = scriptedTransport([
	{ toolCalls: [{ name: "count_words", arguments: { text: "the quick brown fox" } }] },
	"That text has 4 words.",
]);

// strict: a setup function that throws makes load() reject. Without it the failure is only recorded
// in registry.loadErrors and the other extensions still load.
const registry = await ExtensionRegistry.load([{ name: "word-count", factory: wordCount }], { strict: true });

// platform: the host's fetch, timers and randomness. model.id: the model name requests carry (a
// scripted channel ignores it). extensions: the registry the agent takes tools and handlers from.
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions: registry });

for await (const event of agent.prompt("wc: the quick brown fox")) {
	if (event.type === "tool_start") {
		console.log(`model calls ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
	} else if (event.type === "tool_result") {
		console.log(`tool result: ${toolResultText(event.result)}`);
	} else if (event.type === "assistant_message") {
		const text = event.message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		if (text) console.log(`model: ${text}`);
	}
}
// What the input handler made of the user's text: the first message the model received.
console.log(
	`the model was asked: ${JSON.stringify(agent.messages.find((message) => message.role === "user")?.content)}`,
);

// When the host is done: release what the extensions hold.
await registry.close();
// #endregion
