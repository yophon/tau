// Run a prompt in a child Agent (P73: the kernel no longer spawns agents): what
// @yophon/tau-ext-subagents' runSubagent does, without the lifecycle events, on its createChildAgent —
// the derivation the kernel's spawnAgent was until P73. The kernel's tests of what a child gets from
// its parent (policy, approvals, window, nested calls, tool hooks) run against it. Only spawn.ts is
// imported, at run time: it merges no declarations (ext-subagents' ExtensionEventMap augmentation
// would not apply in a program whose roots are the kernel's own sources). The prompt composition is
// the same as runSubagent's.

import { type ChildAgentRequest, createChildAgent, parentAgentConfig } from "../../ext-subagents/src/spawn.ts";
import type { Agent, AgentOptions } from "../src/agent.ts";
import { type AgentMessage, messageText, type Usage } from "../src/messages.ts";
import type { TauAbortSignal } from "../src/platform.ts";

/** The parent as its host built it: the agent and the options it was built with (read when the child starts). */
export type ChildParent = () => { agent: Agent; options: AgentOptions };

export async function runSubagent(
	parent: ChildParent,
	prompt: string,
	request: Omit<ChildAgentRequest, "systemPrompt"> = {},
	signal?: TauAbortSignal,
): Promise<{ text: string; messages: AgentMessage[]; usage: Usage }> {
	const { agent, options } = parent();
	const child = await createChildAgent(parentAgentConfig(agent, options), {
		...request,
		systemPrompt: (inherited) => [inherited].filter((part) => part !== undefined && part !== "").join("\n\n"),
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
