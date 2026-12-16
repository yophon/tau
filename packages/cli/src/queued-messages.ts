// P121: what the CLI does with the queues when a run has ended (the REPL) or the user takes queued input
// back (the server's thread/clearQueue). The user's own steering and follow-ups (role "user") are taken
// out: the REPL drops them, the TUI puts them back in the editor. An extension's custom message is not
// the user's to drop: it is written into the session as it is, so the model sees it in the next run.
// While a run is still in flight it stays queued, and that run takes it.
import type { Agent, CustomMessage, UserMessage } from "@yophon/tau-kernel";

export interface QueuedUserInput {
	steering: UserMessage[];
	followUp: UserMessage[];
}

/**
 * Take the user's queued messages out of `agent`'s queues and, when no run holds the agent, write the
 * extensions' queued messages into the session, in queue order (steering first). A write that fails
 * goes to `failed`; the extension that sent the message with trySendMessage also learns it.
 */
export async function takeQueuedUserInput(
	agent: Agent,
	failed: (message: CustomMessage, error: unknown) => void,
): Promise<QueuedUserInput> {
	const user = agent.clearQueue((message) => message.role === "user") as QueuedUserInput;
	if (agent.isIdle) {
		const { steering, followUp } = agent.clearQueue();
		for (const message of [...steering, ...followUp] as CustomMessage[]) {
			try {
				await agent.appendMessage(message);
			} catch (error) {
				failed(message, error);
			}
		}
	}
	return user;
}
