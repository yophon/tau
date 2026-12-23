// Scenario 4: the model calls a high-risk tool. With the approval step the user is asked first.
import { errorResult, messageText, type Tool, textResult } from "@yophon/tau-kernel";
import { createDefaultPolicy, createToolPermissions } from "@yophon/tau-permissions";
import type { Scenario } from "../scenario.ts";

/** A tool over notes kept in memory. Each column gets its own notes. */
function deleteNote(): Tool {
	const notes = new Map([
		["n1", "Buy milk"],
		["n2", "Dentist on Friday"],
	]);
	return {
		name: "delete_note",
		description: "Delete one note by its id.",
		parameters: {
			type: "object",
			properties: { id: { type: "string", description: "The note id, e.g. n2" } },
			required: ["id"],
		},
		// The policy of the approval step reads this. Without an approval step it has no effect.
		effects: { risk: "high" },
		async execute(args) {
			const id = String(args.id);
			if (!notes.delete(id)) return errorResult(`There is no note with id ${id}.`);
			return textResult(`Deleted ${id}. ${notes.size} note left.`);
		},
	};
}

export const approval: Scenario = {
	id: "approval",
	title: { en: "Approval", zh: "审批" },
	summary: {
		en: 'The model calls `delete_note`, declared `effects: { risk: "high" }`. On the right, press Allow or Decline.',
		zh: '模型调用声明了 `effects: { risk: "high" }` 的 `delete_note`。在右栏点“允许”或“拒绝”。',
	},
	notes: {
		loop: {
			en: "The lightweight loop has no approval step: the tool runs as soon as the model calls it.",
			zh: "轻量循环没有审批：模型调用了，工具就执行。",
		},
		agent: {
			en: "With the approval step of `@yophon/tau-permissions` a high-risk call waits for your answer. `tool_start` comes before the question.",
			zh: "装了 `@yophon/tau-permissions` 的审批扩展，高风险的调用等你回答。`tool_start` 在提问之前发出。",
		},
	},
	prompt: "Delete the dentist note.",
	replies: () => [
		{ toolCalls: [{ name: "delete_note", arguments: { id: "n2" } }] },
		// A declined call does not run: the model receives an error result that says why.
		(request) => {
			const result = request.messages.at(-1);
			return result?.role === "toolResult" && result.isError
				? `I left the note alone. The tool call came back with: "${messageText(result)}"`
				: "Done, the dentist note is gone.";
		},
	],
	tools: () => [deleteNote()],
	extensions: (host) => [
		// The default policy starts in "supervised" mode: low-risk calls run, the others ask.
		// `ask` resolves true to let the call run and false to decline it.
		createToolPermissions({ policy: createDefaultPolicy(), ask: host.ask }),
	],
};
