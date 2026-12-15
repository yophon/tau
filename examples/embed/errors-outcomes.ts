// How a prompt can end, and what the host reads to tell. Each part runs one prompt to a different
// end and prints what the host received, then the outcome the host derives from it.
// Run: node examples/embed/errors-outcomes.ts
// The model is scripted, so this needs no API key and prints the same text every time.
import { createRetry } from "@yophon/tau-ext-retry";
import {
	Agent,
	type AgentEvent,
	type AgentOptions,
	type AssistantMessage,
	type ChatTransport,
	defaultPlatform,
	type Extension,
	ExtensionRegistry,
	errorResult,
	messageText,
	type TauAbortSignal,
	type Tool,
	textResult,
	toolResultText,
} from "@yophon/tau-kernel";
import { assistantMessage, scriptedTransport } from "@yophon/tau-kernel/testing";

// #region outcome
/** How one prompt ended, as a host would tell its user. */
type Outcome =
	| { status: "answered"; text: string }
	/** The reply stopped at the output limit: the text is incomplete. */
	| { status: "truncated"; text: string }
	| { status: "failed"; error: string }
	| { status: "cancelled" }
	/** The run ended right after a batch of tools, without a closing answer from the model. */
	| { status: "ended_after_tools" }
	/** The model was never asked: an extension took the input. */
	| { status: "no_reply" };

async function ask(agent: Agent, input: string, onEvent?: (event: AgentEvent) => void): Promise<Outcome> {
	let reply: AssistantMessage | undefined;
	let aborted = false;
	for await (const event of agent.prompt(input)) {
		onEvent?.(event);
		// Only remember the reply here. One with stopReason "error" may be an attempt that a retry
		// extension is about to run again, and a later reply replaces it.
		if (event.type === "assistant_message") reply = event.message;
		if (event.type === "agent_settled") aborted = event.aborted;
	}
	// The loop is over, so `reply` is the model's last reply of this prompt.
	if (aborted) return { status: "cancelled" };
	if (!reply) return { status: "no_reply" };
	switch (reply.stopReason) {
		case "error":
			return { status: "failed", error: reply.errorMessage ?? "Model request failed" };
		case "length":
			return { status: "truncated", text: messageText(reply) };
		case "toolUse":
			return { status: "ended_after_tools" };
		default:
			return { status: "answered", text: messageText(reply) };
	}
}
// #endregion

/** Run one prompt and print the events as they arrive, then the outcome ask() derived from them. */
async function report(agent: Agent, onEvent?: (event: AgentEvent) => void): Promise<void> {
	const outcome = await ask(agent, "Summarize the release notes.", (event) => {
		const name = `  ${event.type.padEnd(18)}`;
		if (event.type === "assistant_message") console.log(`${name}stopReason: ${event.message.stopReason}`);
		else if (event.type === "tool_result") {
			console.log(`${name}${event.result.isError ? "error" : "ok"}: ${toolResultText(event.result)}`);
		} else if (event.type === "user_message") console.log(`${name}${messageText(event.message)}`);
		else if (event.type === "agent_end") console.log(`${name}last message: ${event.messages.at(-1)?.role ?? "none"}`);
		else if (event.type === "agent_settled") console.log(`${name}aborted: ${event.aborted}`);
		onEvent?.(event);
	});
	console.log(`outcome: ${JSON.stringify(outcome)}`);
}

/** Wait `ms`, or until the signal fires. */
const pause = (ms: number, signal?: TauAbortSignal): Promise<void> =>
	new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			resolve();
		});
	});

const saveSummary: Tool = {
	name: "save_summary",
	description: "Save the finished summary. Nothing more is needed afterwards.",
	parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	// `terminate` asks the loop to stop after this batch instead of requesting the model again.
	execute: async () => ({ ...textResult("Saved."), terminate: true }),
};

const readNotes: Tool = {
	name: "read_notes",
	description: "Read the release notes.",
	parameters: { type: "object", properties: { version: { type: "string" } }, required: ["version"] },
	async execute(args, signal, onUpdate) {
		// Throwing is allowed: the kernel turns it into an error result with the exception's message.
		if (args.version === "9.9") throw new Error("no such version: 9.9");
		onUpdate?.("reading");
		await pause(20, signal);
		if (signal?.aborted) return errorResult("Reading was cancelled.");
		return textResult("Faster startup. Two bug fixes.");
	},
};

const readVersion = (version: string) => ({ toolCalls: [{ name: "read_notes", arguments: { version } }] });

function newAgent(transport: ChatTransport, options: Partial<AgentOptions> = {}): Agent {
	return new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, ...options });
}

// #region whole-messages
/**
 * A channel that answers with whole messages. scriptedTransport() always ends a reply with "stop"
 * or "toolUse"; this one can return any stopReason. assistantMessage() fills in the required fields.
 */
function replyWith(...replies: AssistantMessage[]): ChatTransport {
	let next = 0;
	return async function* () {
		yield { type: "response_end", message: replies[next++] };
	};
}

const cutOffText: AssistantMessage = { ...assistantMessage("The release brings faster"), stopReason: "length" };
const cutOffCall: AssistantMessage = {
	...assistantMessage({ toolCalls: [{ id: "c1", name: "read_notes", arguments: {} }] }),
	stopReason: "length",
};
// #endregion

console.log('== 1. "stop": the model finished its answer ==');
await report(newAgent(scriptedTransport(["Faster startup and two bug fixes."])));

console.log('\n== 2. "length": the output limit cut the answer off ==');
await report(newAgent(replyWith(cutOffText)));

console.log('\n== 3. "error": the model request failed ==');
// #region failed-request
// The request fails. prompt() does not throw: the failure is recorded as the model's reply.
const failing = newAgent(scriptedTransport([{ error: "HTTP 400: unknown model" }]));
await report(failing);
const failed = failing.messages.at(-1) as AssistantMessage;
console.log(`recorded: stopReason "${failed.stopReason}", errorMessage "${failed.errorMessage}"`);
// #endregion

console.log('\n== 4. "aborted": cancelled while the model was answering ==');
{
	const agent = newAgent(scriptedTransport(["Faster startup and two bug fixes."], { chunkSize: 7 }));
	await report(agent, (event) => {
		if (event.type === "text_delta") agent.abort();
	});
	// What had streamed so far stays in the conversation, marked as cancelled.
	console.log(`kept text: "${messageText(agent.messages.at(-1)!)}"`);
}

console.log("\n== 5. Cancelled while a tool was running ==");
{
	const agent = newAgent(scriptedTransport([readVersion("2.0"), "never requested"]), { tools: [readNotes] });
	await report(agent, (event) => {
		// The tool reported progress, so it is running: cancel now.
		if (event.type === "tool_update") agent.abort();
	});
}

console.log('\n== 6. "toolUse" as the last reply: a tool ended the run ==');
await report(
	newAgent(scriptedTransport([{ toolCalls: [{ name: "save_summary", arguments: { text: "Faster startup." } }] }]), {
		tools: [saveSummary],
	}),
);

console.log("\n== 7. A failed attempt that a retry extension runs again ==");
{
	// The retry extension runs a failed request again. Each failed attempt still reaches the host
	// as an assistant_message with stopReason "error" before the attempt that succeeds.
	const retry = createRetry({ retry: { maxRetries: 2, baseDelayMs: 1 } });
	const registry = await ExtensionRegistry.load([retry.extension], { strict: true });
	const agent = newAgent(scriptedTransport([{ error: "HTTP 503: overloaded" }, "Faster startup and two bug fixes."]), {
		extensions: registry,
	});
	await report(agent);
}

console.log("\n== 8. A follow-up sent when the run ended: a second run in the same prompt ==");
{
	const agent = newAgent(scriptedTransport(["Faster startup and two bug fixes.", "No breaking changes."]));
	let sent = false;
	await report(agent, (event) => {
		if (event.type === "agent_end" && !sent) {
			sent = true;
			void agent.followUp("Any breaking changes?");
		}
	});
}

console.log("\n== 9. An extension adds a message after the reply ==");
{
	const footnote: Extension = (api) => {
		api.on("turn_end", (event) => ({
			entries: [...event.entries, { type: "custom_message", customType: "footnote", content: "Checked against 2.0." }],
		}));
	};
	const registry = await ExtensionRegistry.load([footnote], { strict: true });
	await report(newAgent(scriptedTransport(["Faster startup and two bug fixes."]), { extensions: registry }));
}

console.log("\n== 10. An extension takes the input: the model is never asked ==");
{
	const commands: Extension = (api) => {
		api.on("input", () => ({ action: "handled" }));
	};
	const registry = await ExtensionRegistry.load([commands], { strict: true });
	await report(newAgent(scriptedTransport([]), { extensions: registry }));
}

console.log('\n== 11. "length" inside a tool call: the call is not run, the model is told and tries again ==');
await report(
	newAgent(
		replyWith(
			cutOffCall,
			assistantMessage({ toolCalls: [{ id: "c2", name: "read_notes", arguments: { version: "2.0" } }] }),
			assistantMessage("Faster startup and two bug fixes."),
		),
		{ tools: [readNotes] },
	),
);

console.log("\n== 12. A tool that throws: an error result, and the run goes on ==");
await report(
	newAgent(scriptedTransport([readVersion("9.9"), "There are no release notes for 9.9."]), { tools: [readNotes] }),
);
