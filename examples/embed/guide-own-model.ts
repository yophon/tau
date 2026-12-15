// One question to a model, and how to tell whether it was answered.
// Run without an API key (a scripted model answers):
//   node examples/embed/guide-own-model.ts
// Run against your own OpenAI-compatible endpoint (--live is required, so that a shell that happens
// to have these variables set never sends a billed request by accident):
//   TAU_BASE_URL=https://… TAU_MODEL=… TAU_API_KEY=… node examples/embed/guide-own-model.ts --live
import { Agent, type AssistantMessage, type ChatTransport, defaultPlatform, type Platform } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

/** What an agent needs to know about its model: the id requests ask for, and the channel to it. */
interface ModelChoice {
	model: string;
	transport: ChatTransport;
}

// #region own-model
/** Your own endpoint, read from the environment. */
function ownModel(platform: Platform): ModelChoice {
	const { TAU_BASE_URL: baseUrl, TAU_MODEL: model, TAU_API_KEY: apiKey } = process.env;
	if (!baseUrl || !model) throw new Error("--live needs TAU_BASE_URL and TAU_MODEL");
	// The transport is the model channel: it owns the endpoint, the key and the wire protocol. The
	// kernel never sees them. The providers package has one factory per protocol.
	return { model, transport: createOpenAICompatTransport({ baseUrl, apiKey, model }, platform) };
}
// #endregion

/** The scripted model the example uses unless --live is given. */
function scriptedModel(): ModelChoice {
	const reply = "It lists each changed file with the number of lines added and removed.";
	return { model: "scripted", transport: scriptedTransport([reply]) };
}

// #region ask
const platform = defaultPlatform();
const { model, transport } = process.argv.includes("--live") ? ownModel(platform) : scriptedModel();
// `model.id` is the model name each request asks for; the transport sends it to the endpoint.
const agent = new Agent({ platform, model: { id: model }, transport });

let lastReply: AssistantMessage | undefined;
for await (const event of agent.prompt("What does git diff --stat show?")) {
	if (event.type === "text_delta") process.stdout.write(event.delta);
	// Each complete reply of the model arrives as an assistant_message. Remember the latest.
	if (event.type === "assistant_message") lastReply = event.message;
}
console.log();
// A failed request does not throw: it ends the run with a reply whose stopReason is "error".
// Decide after the loop, not inside it: a reply seen in the loop may not be the last one.
if (lastReply?.stopReason === "error") throw new Error(lastReply.errorMessage ?? "Model request failed");
// #endregion
