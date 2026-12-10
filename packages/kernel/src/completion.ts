// One request outside the conversation (P67: split out of compaction.ts): summaries a compactor
// asks for, and completeOver's requests over a bare transport (P73: the CLI's session titles and /handoff). Ported from pi 1.2.0
// (completeSummarization + getSummarizationFailure): retried on transient errors, then judged; a
// truncated or failed reply throws, as it must not become a session checkpoint.
import type { Complete } from "./compactor.ts";
import { TauError } from "./errors.ts";
import { type AssistantMessage, emptyUsage, messageText, type Usage } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import { type RetryCallbacks, type RetrySettings, retryAssistantCall } from "./retry.ts";
import type { ChatTransport } from "./transport.ts";

/**
 * Retry policy for summarization calls (pi completeSummarization): the agent's
 * RetrySettings, the host sleep (absent = no retry, D15) and progress callbacks.
 */
export interface SummarizationRetry {
	settings: RetrySettings;
	sleep?: (ms: number, signal?: TauAbortSignal) => Promise<void>;
	callbacks?: RetryCallbacks;
}

/**
 * Error text when a summarization response must not be persisted, verbatim from
 * pi 1.2.0: a length stop holds partial text and must not become a session
 * checkpoint — with a reasoning model it may hold no text at all.
 */
export function getSummarizationFailure(response: AssistantMessage, label: string): string | undefined {
	if (response.stopReason === "error") {
		return `${label} failed: ${response.errorMessage || "Unknown error"}`;
	}
	if (response.stopReason === "length") {
		return `${label} failed: generation hit the token cap and the summary is incomplete`;
	}
	return undefined;
}

/** One summarization request as an assistant message: a transport failure becomes stopReason error/aborted. */
async function requestSummary(
	transport: ChatTransport,
	systemPrompt: string,
	promptText: string,
	maxTokens: number,
	signal: TauAbortSignal | undefined,
): Promise<AssistantMessage> {
	const now = Date.now();
	try {
		const stream = transport({
			messages: [
				{ role: "system", content: systemPrompt, timestamp: now },
				{ role: "user", content: promptText, timestamp: now },
			],
			maxTokens,
			signal,
		});
		for await (const event of stream) {
			if (event.type === "response_end") return event.message;
		}
		throw new TauError("stream_error", "Summarization returned no message");
	} catch (error) {
		const failure = error instanceof TauError ? error : new TauError("stream_error", String(error), error);
		return {
			role: "assistant",
			content: [],
			api: "unknown",
			provider: "unknown",
			model: "unknown",
			usage: emptyUsage(),
			stopReason: failure.code === "aborted" || signal?.aborted ? "aborted" : "error",
			errorMessage: error instanceof Error ? error.message : String(error),
			timestamp: now,
		};
	}
}

/**
 * One summarization call (pi completeSummarization + getSummarizationFailure):
 * retried on transient errors, then judged. A truncated or failed summary throws
 * TauError("compaction_failed"); an abort throws TauError("aborted").
 */
export async function completeText(
	transport: ChatTransport,
	systemPrompt: string,
	promptText: string,
	maxTokens: number,
	signal?: TauAbortSignal,
	options?: { label?: string; retry?: SummarizationRetry },
): Promise<{ text: string; usage: Usage }> {
	const retry = options?.retry;
	const response = await retryAssistantCall(
		() => requestSummary(transport, systemPrompt, promptText, maxTokens, signal),
		retry?.settings,
		retry?.sleep,
		signal,
		retry?.callbacks,
	);
	if (response.stopReason === "aborted") throw new TauError("aborted", "Summarization aborted");
	const failure = getSummarizationFailure(response, options?.label ?? "Summarization");
	if (failure) throw new TauError("compaction_failed", failure);
	return { text: messageText(response), usage: response.usage };
}

/**
 * A Complete over a bare transport (P67): each request goes to `transport` as it is — no
 * retry, no provider hooks, nothing recorded — or to the request's `route`. For using a
 * compactor's functions outside an Agent (tests, tools); an Agent hands its compactor its own.
 */
export function completeOver(transport: ChatTransport, signal?: TauAbortSignal): Complete {
	return (request) => {
		const route = request.route;
		const target: ChatTransport = route
			? (inner) => route.transport({ ...inner, ...(route.model !== undefined ? { model: route.model } : {}) })
			: transport;
		return completeText(target, request.systemPrompt, request.prompt, request.maxTokens, signal, {
			label: request.label,
		});
	};
}
