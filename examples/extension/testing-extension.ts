// The extension under test in testing-example.test.ts: a to-do list the model can add to.
import { type Extension, errorResult, textResult } from "@yophon/tau-kernel";

export interface TodoOptions {
	/** The most items the list takes (default 20). */
	limit?: number;
	/** Called with the list when a run ends and when the extension is released. */
	save?: (items: readonly string[]) => void | Promise<void>;
}

// #region extension
export function createTodoExtension(options: TodoOptions = {}): Extension {
	const limit = options.limit ?? 20;
	return (api) => {
		if (limit < 1) throw new Error("limit must be at least 1");
		const items: string[] = [];

		api.registerTool({
			name: "todo_add",
			description: "Add an item to the to-do list.",
			parameters: {
				type: "object",
				properties: { item: { type: "string", description: "What to do." } },
				required: ["item"],
			},
			execute: async (args) => {
				const item = String(args.item).trim();
				if (item === "") return errorResult("item must not be empty");
				if (items.length >= limit) return errorResult(`The list is full (${limit} items).`);
				items.push(item);
				return textResult(`Added. ${items.length} open.`);
			},
		});

		// Every request carries the current list; the line is not written to the session.
		api.on("context", (event) => {
			if (items.length === 0) return undefined;
			const content = `Open to-dos: ${items.join("; ")}`;
			return {
				messages: [
					...event.messages,
					{ role: "custom", customType: "todo", content, display: false, timestamp: Date.now() },
				],
			};
		});

		// A new session starts with an empty list.
		api.on("session_start", () => {
			items.length = 0;
		});

		api.on("agent_end", async () => {
			await options.save?.([...items]);
		});
		api.onDispose(async () => {
			await options.save?.([...items]);
		}, "to-do list");
	};
}
// #endregion extension
