// Run a prompt in a child Agent over ctx.spawnAgent (P72): what @yophon/tau-ext-subagents'
// runSubagent does, without the lifecycle events — what the kernel's tests of the spawn mechanism
// need (inherited policy, approvals, window, nested calls). Kernel tests do not import
// ext-subagents: its ExtensionEventMap augmentation does not apply in a program whose roots are the
// kernel's own sources. The prompt composition is the same as runSubagent's.

import type { ExtensionContext } from "../src/extensions.ts";
import type { SpawnAgentOptions } from "../src/index.ts";
import { type AgentMessage, messageText, type Usage } from "../src/messages.ts";
import type { TauAbortSignal } from "../src/platform.ts";

export async function runSubagent(
	ctx: ExtensionContext,
	prompt: string,
	options: Omit<SpawnAgentOptions, "systemPrompt"> = {},
	signal?: TauAbortSignal,
): Promise<{ text: string; messages: AgentMessage[]; usage: Usage }> {
	if (!ctx.spawnAgent) throw new Error("Subagents are not available in this host.");
	const child = await ctx.spawnAgent({
		...options,
		systemPrompt: (parent) => [parent].filter((part) => part !== undefined && part !== "").join("\n\n"),
	});
	let text = "";
	let lastAssistantText = "";
	for await (const event of child.prompt(prompt, signal)) {
		if (event.type === "text_delta") text += event.delta;
		if (event.type === "assistant_message") lastAssistantText = messageText(event.message);
	}
	return {
		text: text === "" ? lastAssistantText : text,
		messages: [...child.messages],
		usage: child.getSessionUsage(),
	};
}
