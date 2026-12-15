// The notes assistant: an agent with the standard combination (approval, retries, compaction), three
// custom tools and a session on disk, plus the code that turns a run's events into terminal output.
import { join } from "node:path";
import { createAssembly } from "@yophon/tau-assembly";
import type { RetryEvent } from "@yophon/tau-ext-retry";
import {
	type Agent,
	type AgentEvent,
	type AssistantMessage,
	type ChatTransport,
	type Platform,
	toolResultText,
} from "@yophon/tau-kernel";
import { createAsk } from "./approval.ts";
import { createNoteTools, NoteStore } from "./notes.ts";
import { openSession } from "./session.ts";
import type { Terminal } from "./terminal.ts";

export interface AssistantOptions {
	/** The model id requests ask for. */
	model: string;
	/** The model channel: a real endpoint, or a scripted one in tests and in the demo. */
	transport: ChatTransport;
	platform: Platform;
	/** The directory the notes and the sessions are kept in. */
	dataDir: string;
	terminal: Terminal;
	/** The delay before the first retry, in ms; each later one doubles. The demo shortens it. */
	retryDelayMs?: number;
}

/** How one question ended. */
export type Outcome = { status: "answered" } | { status: "cancelled" } | { status: "failed"; error: string };

export interface Assistant {
	agent: Agent;
	notes: NoteStore;
	/** Answer one question, printing the run as it happens. */
	ask(input: string): Promise<Outcome>;
	/** Print a run started elsewhere (the demo wraps agent.prompt() to press Ctrl+C at a chosen moment). */
	show(run: AsyncIterable<AgentEvent>): Promise<Outcome>;
	close(): Promise<void>;
}

export async function createAssistant(options: AssistantOptions): Promise<Assistant> {
	const { model, transport, platform, dataDir, terminal, retryDelayMs = 2000 } = options;
	const notes = new NoteStore(join(dataDir, "notes.json"));

	// #region retry-events
	// The retry extension reports through this callback, not through the agent's event stream.
	const onRetry = (event: RetryEvent): void => {
		if (event.type === "auto_retry_start") {
			// The failed attempt leaves the model's context and the turn runs again after the delay. Text
			// that attempt had already streamed stays on the screen: the notice starts a new line after it.
			terminal.line(
				`[retry ${event.attempt}/${event.maxAttempts}] ${event.errorMessage}; trying again in ${event.delayMs} ms`,
			);
		} else if (event.success) {
			terminal.line(`[retry] recovered after ${event.attempt} ${event.attempt === 1 ? "retry" : "retries"}`);
		} else {
			terminal.line(`[retry] gave up: ${event.finalError ?? "no further attempt"}`);
		}
	};
	// #endregion

	// #region assembly
	// One call wires the standard extensions in the order they need: compaction first, then your
	// own extensions, then the approval step, with retries last.
	const assembly = createAssembly({
		// The approval step. No policy given: the supervised default, where low-risk calls run and
		// everything else asks. Without `ask` nobody could answer, and such calls would be denied.
		permissions: { ask: createAsk(terminal) },
		// Retries of failed model requests. The defaults are these: up to 3 retries, the first after
		// 2 seconds and each later one after twice as long. `false` turns retries off, as it does for
		// `compaction` and `permissions`.
		retry: { retry: { maxRetries: 3, baseDelayMs: retryDelayMs }, onEvent: onRetry },
		// Compaction is on by default and needs no options. It summarizes old messages when the context
		// nears the model's window, which it reads from `model.contextWindow` below.
	});
	// The list is for your own extensions. `strict` makes a failing extension reject the load;
	// without it the failure is only recorded in `registry.loadErrors` and the rest still load.
	const registry = await assembly.load([], { strict: true });

	const session = await openSession(dataDir, platform);
	// The agent uses the registry load() returned; `extensions` is only for a registry built another way.
	const agent = assembly.createAgent({
		platform,
		model: { id: model, contextWindow: 128_000 },
		transport,
		systemPrompt: "You manage the user's notes with the list_notes, search_notes and delete_note tools.",
		tools: createNoteTools(notes),
		// With a session every message is written to disk as it happens, and each request is built
		// from that log. `initialMessages` is what `agent.messages` holds until the agent has read the log.
		session: session.recorder,
		initialMessages: session.messages,
	});
	// #endregion

	// #region lifecycle
	// Extensions learn about the session from the host: the kernel does not send these two events.
	await registry.notifySessionStart(session.resumed ? "resume" : "startup", agent.extensionContext());
	const close = async (): Promise<void> => {
		await registry.notifySessionShutdown("quit", agent.extensionContext());
		// Cancels and waits for the extensions' background tasks, then releases what they hold.
		await registry.close();
	};
	// #endregion

	// #region cancel
	terminal.onInterrupt(() => {
		// abort() cancels the run in progress: the model request, the running tools and an open approval
		// question all receive the signal. The run then ends normally (agent_settled says `aborted`),
		// and the agent is ready for the next question.
		if (!agent.isIdle) agent.abort();
		else terminal.close();
	});
	// #endregion

	if (session.resumed) {
		const turns = session.messages.filter((message) => message.role === "user").length;
		terminal.line(`[session] resumed: ${turns} earlier ${turns === 1 ? "question" : "questions"}`);
	} else {
		terminal.line("[session] new");
	}

	// #region events
	const show = async (run: AsyncIterable<AgentEvent>): Promise<Outcome> => {
		let lastReply: AssistantMessage | undefined;
		let aborted = false;
		for await (const event of run) {
			switch (event.type) {
				case "text_delta":
					// The reply as the model writes it.
					terminal.write(event.delta);
					break;
				case "tool_start":
					// Before the approval step: a call shown here may still be declined.
					terminal.line(`[tool] ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
					break;
				case "tool_update":
					// What the tool passed to onUpdate.
					terminal.line(`[tool progress] ${event.partialOutput}`);
					break;
				case "tool_result":
					// Also for a call that never ran: a declined or cancelled call has an error result.
					terminal.line(`[tool ${event.result.isError ? "error" : "result"}] ${toolResultText(event.result)}`);
					break;
				case "assistant_message":
					// A complete reply. Remember it and decide nothing yet: with retries installed a failed
					// attempt arrives here with stopReason "error" and is then run again.
					lastReply = event.message;
					break;
				case "agent_settled":
					// The run is over and the agent is idle. `aborted` is true when the run was cancelled.
					aborted = event.aborted;
					break;
			}
		}
		// Only now is the outcome known: the last reply of the run says whether it failed.
		let outcome: Outcome = { status: "answered" };
		if (aborted) outcome = { status: "cancelled" };
		else if (lastReply?.stopReason === "error") {
			outcome = { status: "failed", error: lastReply.errorMessage ?? "Model request failed" };
		}
		if (outcome.status === "cancelled") terminal.line("[cancelled]");
		else if (outcome.status === "failed") terminal.line(`[failed] ${outcome.error}`);
		else terminal.freshLine();
		return outcome;
	};
	// #endregion

	return { agent, notes, show, ask: (input) => show(agent.prompt(input)), close };
}
