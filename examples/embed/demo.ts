// The demo main.ts runs when no model is configured: the assistant itself, with a scripted model
// in place of the endpoint and a scripted keyboard in place of the user. Nothing here is mocked
// inside tau: tools, approval, retries and the session file all run as they would for real.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, defaultPlatform, messageText, type TransportRequest } from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { createAssistant } from "./assistant.ts";
import { CTRL_C, type Key, scriptedTerminal } from "./terminal.ts";

/** One question of the demo. */
interface Step {
	title: string;
	/** What the user asks. */
	say: string;
	/** The model's replies to the requests this question causes, one per request, in order. */
	replies: ScriptedReply[];
	/** What the user answers at the approval questions that come up. */
	keys?: Key[];
	/** The user presses Ctrl+C once this many events of this type have been shown. */
	ctrlC?: { after: number; of: AgentEvent["type"] };
}

// A reply can be a function of the request, so the scripted model can show what it was sent.
const lastToolResult = (request: TransportRequest): string => {
	const result = request.messages.findLast((message) => message.role === "toolResult");
	return result ? messageText(result) : "(none)";
};
const questions = (request: TransportRequest): string[] =>
	request.messages.filter((message) => message.role === "user").map(messageText);

// #region script-tools
const toolSteps: Step[] = [
	{
		title: "A custom tool",
		say: "What is on my list?",
		replies: [
			// First request: the model calls a tool. Calls get the ids call_1, call_2, … unless given one.
			{ toolCalls: [{ name: "list_notes" }] },
			// Second request (it carries the tool's result): the model answers in text.
			"You have four notes: groceries, the dentist, your passport, and oat milk for the office.",
		],
	},
	{
		title: "A tool that reports progress",
		say: "Which notes mention milk?",
		replies: [
			// Text and tool calls can come in one reply.
			{ text: "Let me search.", toolCalls: [{ name: "search_notes", arguments: { query: "milk" } }] },
			"Two notes mention milk: n1 (buy milk and eggs) and n4 (oat milk for the office).",
		],
	},
];
// #endregion

// #region script-approval
const approvalSteps: Step[] = [
	{
		title: "Approval: the user says no",
		say: "Delete the dentist note.",
		keys: ["n"],
		replies: [
			{ toolCalls: [{ name: "delete_note", arguments: { id: "n2" } }] },
			// The tool did not run. The model is sent an error result instead and reads why.
			(request) => `I left the note alone. The tool call came back with: "${lastToolResult(request)}"`,
		],
	},
	{
		title: "Approval: the user says yes",
		say: "On second thought, do delete it.",
		keys: ["y"],
		replies: [{ toolCalls: [{ name: "delete_note", arguments: { id: "n2" } }] }, "Done, the dentist note is gone."],
	},
];
// #endregion

// #region script-retry
const retrySteps: Step[] = [
	{
		title: "A request that fails twice, then succeeds",
		say: "How many notes are left?",
		// `{ error }` fails the request the way a transport does. Rate limits, server errors and dropped
		// connections are retried; the third attempt gets the answer.
		replies: [
			{ error: "HTTP 429: rate limit exceeded" },
			{ error: "HTTP 429: rate limit exceeded" },
			"Three notes are left.",
		],
	},
	{
		title: "A request that keeps failing",
		say: "And which is the oldest?",
		// The first attempt and three retries: then the retries are spent and the run ends with the error.
		replies: Array.from({ length: 4 }, () => ({ error: "HTTP 503: service unavailable" })),
	},
	{
		title: "A failure that is not worth retrying",
		say: "Which is the oldest note?",
		// Not a transient failure, so the run ends with it at once.
		replies: [{ error: "HTTP 401: invalid API key" }],
	},
	{
		title: "The next question still works",
		say: "Once more: which is the oldest note?",
		replies: ["n1, the grocery note."],
	},
];
// #endregion

// #region script-cancel
const cancelSteps: Step[] = [
	{
		title: "Ctrl+C while the model is answering",
		say: "Read all my notes out loud, slowly.",
		ctrlC: { after: 3, of: "text_delta" },
		replies: [
			`Here is every note in full. Note n1 says: buy milk and eggs. Note n3 says: renew the passport. Note n4 says: oat milk.`,
		],
	},
	{
		title: "After a cancelled answer",
		say: "Did you finish reading them?",
		replies: [
			// The cut-off reply is kept in the session, marked "aborted", for the UI to show. The kernel
			// leaves replies marked "aborted" or "error" out of the request, so the model does not see its
			// half answer: it reads the cancelled question followed directly by this one.
			(request) => {
				const lastReply = request.messages.findLastIndex((message) => message.role === "assistant");
				const unanswered = request.messages.slice(lastReply + 1).filter((message) => message.role === "user");
				return `I see no answer of mine to your last ${unanswered.length} messages. Shall I start again?`;
			},
		],
	},
	{
		title: "Ctrl+C while a tool is running",
		say: "Search my notes for passport.",
		ctrlC: { after: 2, of: "tool_update" },
		// One reply only: a cancelled run does not go back to the model with the tool's result.
		replies: [{ toolCalls: [{ name: "search_notes", arguments: { query: "passport" } }] }],
	},
	{
		title: "Ctrl+C while an approval question is open",
		say: "Delete the passport note.",
		keys: [CTRL_C],
		replies: [{ toolCalls: [{ name: "delete_note", arguments: { id: "n3" } }] }],
	},
];
// #endregion

// #region script-resume
const resumeSteps: Step[] = [
	{
		title: "After a restart the model still sees the conversation",
		say: "What was the first thing I asked you?",
		replies: [
			(request) =>
				`Your first question was "${questions(request)[0]}", ${questions(request).length - 1} questions ago.`,
		],
	},
];
// #endregion

/** Pass a run through, calling `after` once the consumer has handled each event. */
async function* watch(run: AsyncIterable<AgentEvent>, after: (event: AgentEvent) => void): AsyncGenerator<AgentEvent> {
	for await (const event of run) {
		yield event;
		after(event);
	}
}

export async function runDemo(): Promise<void> {
	const dataDir = mkdtempSync(join(tmpdir(), "tau-example-embed-"));
	let number = 0;

	/** One process lifetime of the assistant: start it, ask the steps' questions, shut it down. */
	const lifetime = async (steps: Step[]): Promise<void> => {
		const terminal = scriptedTerminal();
		// #region scripted-model
		// The n-th request gets the n-th reply. `chunkSize` streams text a few characters at a time,
		// as an endpoint would, so the host's streaming code is exercised too.
		const transport = scriptedTransport(
			steps.flatMap((step) => step.replies),
			{ chunkSize: 24 },
		);
		const assistant = await createAssistant({
			model: "scripted",
			transport,
			platform: defaultPlatform(),
			dataDir,
			terminal,
			retryDelayMs: 20,
		});
		// #endregion
		for (const step of steps) {
			terminal.line(`\n== ${++number}. ${step.title} ==`);
			terminal.line(`> ${step.say}`);
			terminal.type(...(step.keys ?? []));
			let seen = 0;
			const run = watch(assistant.agent.prompt(step.say), (event) => {
				if (event.type === step.ctrlC?.of && ++seen === step.ctrlC.after) terminal.pressCtrlC();
			});
			await assistant.show(run);
		}
		terminal.line(
			`\nnotes on disk: ${assistant.notes
				.all()
				.map((note) => note.id)
				.join(", ")}`,
		);
		// `requests` holds what the model was sent and `remaining` the replies nobody asked for: a test
		// asserts on both. Here an unused reply means the script and the host disagree.
		if (transport.remaining > 0) throw new Error(`${transport.remaining} scripted replies were not used`);
		terminal.line(`model requests: ${transport.requests.length}`);
		await assistant.close();
	};

	try {
		await lifetime([...toolSteps, ...approvalSteps, ...retrySteps, ...cancelSteps]);
		console.log("\n(the process exits and starts again)");
		await lifetime(resumeSteps);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}
