// @yophon/tau-kernel/testing (P117): a scripted model channel for tests of hosts and extensions. An
// entry of its own: no other kernel module imports it, so it adds nothing to the other entries'
// bundles (testing-transport.test.ts checks). Pure ECMAScript, as the rest of the kernel.
// The kernel's own tests wrote this by hand, one variant per file (test/p114-loop-entry.test.ts
// `script`, test/loop-steps.test.ts, test-fixtures/scenarios): one reply per request, in order, as the
// stream events a ChatTransport owes (transport.ts) with the message's required fields filled in.
import { throwIfAborted } from "./abort.ts";
import { TauError } from "./errors.ts";
import { copyJson } from "./message-copy.ts";
import { type AssistantMessage, emptyUsage, type JsonObject, type ToolCall } from "./messages.ts";
import { markScriptFault } from "./script-faults.ts";
import type { ChatStreamEvent, ChatTransport, TransportRequest } from "./transport.ts";

/** A tool call the scripted model makes. Calls without an `id` get call_1, call_2, … in the order the script makes them. */
export interface ScriptedToolCall {
	name: string;
	arguments?: Record<string, unknown>;
	id?: string;
}

/**
 * A reply written out: a text, a text with tool calls, or a failed request. `stopReason: "length"`: the
 * output limit cut it off. `error`: the failure's text, or the error itself, thrown as it is (a
 * TauError keeps its code and whatever is attached to it).
 */
export type ScriptedMessage =
	| string
	| { text?: string; toolCalls?: readonly ScriptedToolCall[]; stopReason?: "length" }
	| { error: string | Error };

/**
 * One request's reply: a ScriptedMessage, or a function of the request that returns one (or another
 * function). What such a function throws is the test's: prompt() rejects with it, as thrown, so an
 * assertion about the request fails the test. A request that fails is `{ error }`.
 */
export type ScriptedReply = ScriptedMessage | ((request: TransportRequest) => ScriptedReply | Promise<ScriptedReply>);

export interface ScriptedTransportOptions {
	/** Text goes out as deltas of this many characters (code points). Omitted: one delta per reply. */
	chunkSize?: number;
}

export interface ScriptedTransport extends ChatTransport {
	/** The requests received so far, in order (the one past the script's end included). */
	readonly requests: readonly TransportRequest[];
	/** Replies not yet used. */
	readonly remaining: number;
}

const LABEL = "scripted";
const ABORTED = "Request aborted";

function build(reply: ScriptedMessage, model: string, nextId: () => string): AssistantMessage {
	const base = { role: "assistant" as const, api: LABEL, provider: LABEL, model, usage: emptyUsage() };
	const timestamp = Date.now();
	if (typeof reply === "string") {
		return { ...base, content: reply ? [{ type: "text", text: reply }] : [], stopReason: "stop", timestamp };
	}
	if ("error" in reply) {
		const errorMessage = typeof reply.error === "string" ? reply.error : reply.error.message;
		return { ...base, content: [], stopReason: "error", errorMessage, timestamp };
	}
	const calls = (reply.toolCalls ?? []).map(
		(call): ToolCall => ({
			type: "toolCall",
			id: call.id ?? nextId(),
			name: call.name,
			// A copy: the kernel freezes a committed reply in place, and the script's objects stay the caller's.
			arguments: copyJson(call.arguments ?? {}) as JsonObject,
		}),
	);
	return {
		...base,
		content: [...(reply.text ? [{ type: "text" as const, text: reply.text }] : []), ...calls],
		stopReason: reply.stopReason ?? (calls.length > 0 ? "toolUse" : "stop"),
		timestamp,
	};
}

function counter(): () => string {
	let count = 0;
	return () => `call_${++count}`;
}

/**
 * The AssistantMessage a written-out reply stands for, required fields filled in (api and provider
 * "scripted", empty usage). A failed request is the message the loop records for it: stopReason
 * "error" with the text as errorMessage.
 */
export function assistantMessage(reply: ScriptedMessage): AssistantMessage {
	return build(reply, LABEL, counter());
}

/**
 * A ChatTransport that answers the n-th request with the n-th reply. A text is streamed as
 * text_delta events, tool calls as tool_call events, then response_end with the whole message;
 * `{ error }` fails the request (a text as TauError("stream_error")), which the loop records as a reply
 * with stopReason "error". The request's signal is checked between two events: once it fired the request
 * fails with TauError("aborted"), and the loop records what was streamed with stopReason "aborted".
 *
 * A request past the end of the script throws TauError("invalid_state") from the call itself, not
 * from the stream: the script is wrong, so the run rejects instead of recording a failed reply.
 */
export function scriptedTransport(
	replies: readonly ScriptedReply[],
	options: ScriptedTransportOptions = {},
): ScriptedTransport {
	const { chunkSize } = options;
	if (chunkSize !== undefined && !(Number.isInteger(chunkSize) && chunkSize >= 1)) {
		throw new TauError("invalid_options", "scriptedTransport: chunkSize must be a positive integer");
	}
	const script = [...replies];
	const requests: TransportRequest[] = [];
	const nextId = counter();

	async function* answer(scripted: ScriptedReply, request: TransportRequest): AsyncGenerator<ChatStreamEvent> {
		const { signal } = request;
		throwIfAborted(signal, ABORTED);
		let reply = scripted;
		try {
			while (typeof reply === "function") reply = await reply(request);
			if (typeof reply !== "string" && (typeof reply !== "object" || reply === null)) {
				const number = requests.indexOf(request) + 1;
				throw new TauError("invalid_options", `scriptedTransport: reply ${number} is not a reply`);
			}
		} catch (error) {
			markScriptFault(error);
			throw error;
		}
		throwIfAborted(signal, ABORTED);
		if (typeof reply !== "string" && "error" in reply) {
			throw typeof reply.error === "string" ? new TauError("stream_error", reply.error) : reply.error;
		}
		const message = build(reply, request.model ?? LABEL, nextId);
		for (const block of message.content) {
			if (block.type === "toolCall") {
				throwIfAborted(signal, ABORTED);
				yield { type: "tool_call", toolCall: block };
			} else if (block.type === "text") {
				const points = Array.from(block.text);
				const size = chunkSize ?? points.length;
				for (let start = 0; start < points.length; start += size) {
					throwIfAborted(signal, ABORTED);
					yield { type: "text_delta", delta: points.slice(start, start + size).join("") };
				}
			}
		}
		throwIfAborted(signal, ABORTED);
		yield { type: "response_end", message };
	}

	const transport = (request: TransportRequest): AsyncGenerator<ChatStreamEvent> => {
		requests.push(request);
		if (requests.length > script.length) {
			throw new TauError(
				"invalid_state",
				`scriptedTransport: request ${requests.length} has no scripted reply (the script has ${script.length})`,
			);
		}
		return answer(script[requests.length - 1], request);
	};
	return Object.defineProperties(transport as ChatTransport, {
		provider: { value: LABEL, writable: true, enumerable: true },
		api: { value: LABEL, writable: true, enumerable: true },
		requests: { value: requests, enumerable: true },
		remaining: { get: () => Math.max(0, script.length - requests.length), enumerable: true },
	}) as ScriptedTransport;
}
