// /btw (P39c, Claude Code's /btw; P72, D72: moved from the kernel's aside.ts): a side question over
// the conversation, on the kernel's side request (Agent.sideRequest) — the same prefix, so a warm
// prompt cache serves it. What makes it /btw lives here: the newest 20 earlier side exchanges, a
// placeholder for tool calls still running, the side-question prompt, and errors as exceptions.
import {
	type Agent,
	type AgentMessage,
	type AssistantMessage,
	emptyUsage,
	messageText,
	type TauAbortSignal,
	TauError,
	type ToolResultMessage,
	toolCallsOf,
} from "@yophon/tau-kernel";

const NO_REPLY = "The side request got no reply";

/**
 * A side question: the conversation as the next request would send it, the newest 20 earlier side
 * exchanges, then the question. Nothing joins the conversation and no tool runs; the request still
 * declares the tools (a changed prefix would miss the cache), so tool calls the model makes anyway
 * are only counted. Works while a run is in flight. Its usage is logged as a `side_question` entry.
 */
export async function askAside(
	agent: Agent,
	question: string,
	options: {
		exchanges?: ReadonlyArray<{ question: string; answer: string }>;
		signal?: TauAbortSignal;
		onText?: (delta: string) => void;
	} = {},
): Promise<{ text: string; toolCalls: number; stopReason: AssistantMessage["stopReason"] }> {
	let result: Awaited<ReturnType<Agent["sideRequest"]>>;
	try {
		result = await agent.sideRequest({
			extend: (request, { model, provider, api }) =>
				withQuestion(request, question, options.exchanges ?? [], model, provider, api),
			...(options.signal ? { signal: options.signal } : {}),
			...(options.onText ? { onText: options.onText } : {}),
			usageKind: "side_question",
		});
	} catch (error) {
		// The kernel's wording for a stream that ended without a reply, in /btw's words.
		if (error instanceof TauError && error.message === NO_REPLY)
			throw new TauError("stream_error", "The side question got no reply");
		throw error;
	}
	const reply = result.message;
	if (reply.stopReason === "error")
		throw new TauError("stream_error", reply.errorMessage ?? "The side question failed");
	if (reply.stopReason === "aborted") throw new TauError("aborted", "The side question was cancelled");
	return {
		text: messageText(reply) || result.text,
		toolCalls: toolCallsOf(reply).length,
		stopReason: reply.stopReason,
	};
}

function withQuestion(
	request: AgentMessage[],
	question: string,
	exchanges: ReadonlyArray<{ question: string; answer: string }>,
	model: string,
	provider: string,
	api: string,
): AgentMessage[] {
	// Tool calls still running have no result yet: say so (a call without a result is refused).
	const answered = new Set(request.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : [])));
	let last: AssistantMessage | undefined;
	for (let i = request.length - 1; i >= 0 && !last; i--) {
		const message = request[i];
		if (message?.role === "assistant") last = message;
	}
	const now = Date.now();
	for (const call of last ? toolCallsOf(last) : []) {
		if (answered.has(call.id)) continue;
		request.push({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "(still running; no result yet)" }],
			isError: false,
			timestamp: now,
		} satisfies ToolResultMessage);
	}
	for (const exchange of exchanges.slice(-20)) {
		request.push(
			{ role: "user", content: sideQuestion(exchange.question), timestamp: now },
			{
				role: "assistant",
				content: [{ type: "text", text: exchange.answer }],
				api,
				provider,
				model,
				usage: emptyUsage(),
				stopReason: "stop",
				timestamp: now,
			},
		);
	}
	request.push({ role: "user", content: sideQuestion(question), timestamp: now });
	return request;
}

/** A /btw question as the model reads it (P39c): answer from context, no tools. */
function sideQuestion(question: string): string {
	return `<side-question>This is a side question from the user. Answer it briefly from what is already in this conversation. You cannot run tools for it: do not call any, and say so if the answer needs information you do not have. It does not change the task you are working on.</side-question>\n\n${question}`;
}
