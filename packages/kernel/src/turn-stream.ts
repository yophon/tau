// Pulling one response off the transport (P62: split out of agent.ts; pi agent-loop.ts
// streamAssistantResponse): deltas go into the partial message and out as events, response_end
// brings the final message, and a stream failure comes back as a value, not a throw.
// P109: message_update handlers see the live partial — a preview to read, not to keep or edit, since
// copying it for each delta would make a stream quadratic. The final message is the kernel's own
// object: the transport's is not written to, so a transport may hand out a frozen or reused one.
// P114: its content is the transport's, and is frozen with the reply when that is committed
// (loop-commit.ts), so a transport hands out content it will not edit afterwards.
import { consumerLeft } from "./abort.ts";
import type { AgentEvent } from "./agent-core.ts";
import type { AgentInternals } from "./agent-internals.ts";
import { TauError, toError } from "./errors.ts";
import type { ExtensionContext } from "./extensions.ts";
import type { AssistantMessage } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import { isScriptFault } from "./script-faults.ts";
import type { ChatStreamEvent } from "./transport.ts";

/** What pulling a response reads of the agent: the one hook it calls (P100: a loop's hook port fits). */
export interface TurnStreamHost {
	readonly extensions: Pick<NonNullable<AgentInternals["extensions"]>, "notifyMessageUpdate"> | undefined;
}

/** The final message, or why there is none — never both (P78a: response_end is final). */
export type StreamedResponse =
	| { message: AssistantMessage; failure?: undefined }
	| { message?: undefined; failure: TauError };

export async function* pullResponse(
	host: TurnStreamHost,
	stream: AsyncIterable<ChatStreamEvent>,
	partial: AssistantMessage,
	ctx: ExtensionContext,
	requestStart: number,
	signal: TauAbortSignal,
): AsyncGenerator<AgentEvent, StreamedResponse> {
	// Pull manually so only stream failures are converted to error messages; what the host's hook
	// throws inside the loop still propagates as a bug. (P117: the registry's notifyMessageUpdate
	// isolates its message_update handlers, so only a composition's own hook port can throw here.)
	const iterator = stream[Symbol.asyncIterator]();
	// P78a (pi's for-await): the iterator is closed when this generator leaves it unfinished — at the
	// final message, when the host stops iterating, when a hook throws — not after it failed or ran out.
	let open = true;
	try {
		while (true) {
			// P122: nobody reads on, so a channel that ignores the signal is closed, not waited for.
			if (consumerLeft(signal)) return { failure: new TauError("aborted", "Request aborted") };
			let iteration: IteratorResult<ChatStreamEvent>;
			try {
				iteration = await iterator.next();
			} catch (error) {
				open = false;
				if (isScriptFault(error)) throw error;
				return {
					failure: error instanceof TauError ? error : new TauError("stream_error", toError(error).message, error),
				};
			}
			if (iteration.done) {
				open = false;
				return { failure: new TauError("stream_error", "Stream ended without a final message") };
			}
			const event = iteration.value;
			switch (event.type) {
				case "text_delta": {
					const last = partial.content.at(-1);
					if (last?.type === "text") last.text += event.delta;
					else partial.content.push({ type: "text", text: event.delta });
					await host.extensions?.notifyMessageUpdate(partial, event, ctx);
					yield { type: "text_delta", delta: event.delta };
					break;
				}
				case "reasoning_delta": {
					const last = partial.content.at(-1);
					if (last?.type === "thinking") last.thinking += event.delta;
					else partial.content.push({ type: "thinking", thinking: event.delta });
					await host.extensions?.notifyMessageUpdate(partial, event, ctx);
					yield { type: "reasoning_delta", delta: event.delta };
					break;
				}
				case "tool_call_delta":
					await host.extensions?.notifyMessageUpdate(partial, event, ctx);
					yield { type: "tool_call_delta", index: event.index, name: event.name, argumentsText: event.argumentsText };
					break;
				case "tool_call":
					partial.content.push(event.toolCall);
					await host.extensions?.notifyMessageUpdate(partial, event, ctx);
					break;
				case "response_end": {
					// Measured by the agent for every transport alike (pi 1.1.0); Date.now()
					// differences, where pi uses performance.now() (kernel purity).
					const message = { ...event.message, durationMs: Math.max(0, Date.now() - requestStart) };
					// The response is complete: nothing more is pulled, so nothing a transport does after
					// its final message reaches extensions or the host, or replaces the message (P78a).
					return { message };
				}
			}
		}
	} finally {
		if (open) await close(iterator);
	}
}

/** Close an unfinished stream (return()); its cleanup failing changes neither the result nor the error leaving. */
async function close(iterator: AsyncIterator<ChatStreamEvent>): Promise<void> {
	try {
		await iterator.return?.();
	} catch {
		// The final message, or the hook error on its way out, stands.
	}
}
