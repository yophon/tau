// How the transcript the agent sends reaches a wire (P70: moved out of the kernel's openai.ts with the
// OpenAI-compatible client; every protocol of this package uses it, and so can a host's own transport).
import {
	type AgentMessage,
	collapseSystemMessages,
	getCurrentTools,
	getSystemMessageText,
	type ToolDefinition,
} from "@yophon/tau-kernel";

// Wire framing for summary messages, verbatim from pi's convertToLlm
// (packages/agent/src/harness/messages.ts). Both summaries enter context as
// user messages wrapped in <summary> tags. Exported so alternative transports
// (P16) frame summary messages identically.
export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`;
export const COMPACTION_SUMMARY_SUFFIX = `
</summary>`;
export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;
export const BRANCH_SUMMARY_SUFFIX = `</summary>`;

/** pi's user message carrying the images of the tool results just before it. */
export const TOOL_RESULT_IMAGES_TEXT = "Attached image(s) from tool result:";

/**
 * Resolve a transcript for the wire (pi resolveTranscript): without
 * mid-conversation system messages the replayed system state is folded into
 * one leading system message; with them, later system messages stay in place.
 * Tools are always the replayed current set.
 */
export function resolveTranscript(
	messages: readonly AgentMessage[],
	midConversationSystemMessages: boolean | undefined,
): { systemPrompt: string; messages: AgentMessage[]; tools: ToolDefinition[] } {
	const transcript = midConversationSystemMessages ? [...messages] : collapseSystemMessages(messages);
	const head = transcript[0]?.role === "system" ? transcript[0] : undefined;
	return {
		systemPrompt: head ? getSystemMessageText(head) : "",
		messages: head ? transcript.slice(1) : transcript,
		tools: getCurrentTools(messages),
	};
}
