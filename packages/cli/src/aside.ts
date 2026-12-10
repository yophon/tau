// /btw (P39c, Claude Code's /btw; P72, D72: moved from the kernel's aside.ts; P73, D73: sent here):
// a side question over the conversation. Agent.nextRequest gives the request the next turn would
// send — the same prefix, so a warm prompt cache serves it — and its channel; this module appends
// the question, sends it, reads the reply and logs its usage (Agent.appendUsage). What makes it
// /btw lives here too: the newest 20 earlier side exchanges, a placeholder for tool calls still
// running, the side-question prompt, and errors as exceptions.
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
	const next = await agent.nextRequest();
	const model = next.request.model ?? agent.model;
	const { provider, api } = next.labels;
	const messages = withQuestion([...next.request.messages], question, options.exchanges ?? [], model, provider, api);
	const stream = next.transport({ ...next.request, messages, ...(options.signal ? { signal: options.signal } : {}) });
	let text = "";
	let reply: AssistantMessage | undefined;
	for await (const event of stream) {
		if (event.type === "text_delta") {
			text += event.delta;
			options.onText?.(event.delta);
		} else if (event.type === "response_end") {
			reply = event.message;
			break;
		}
	}
	if (!reply) throw new TauError("stream_error", "The side question got no reply");
	// Counted in the session totals, never in the context.
	await agent.appendUsage({ kind: "side_question", provider: reply.provider, model: reply.model, usage: reply.usage });
	if (reply.stopReason === "error")
		throw new TauError("stream_error", reply.errorMessage ?? "The side question failed");
	if (reply.stopReason === "aborted") throw new TauError("aborted", "The side question was cancelled");
	return {
		text: messageText(reply) || text,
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
