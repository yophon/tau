// A first extension: one tool and one event handler.
// #region extension
import { type Extension, requireString, textResult } from "@yophon/tau-kernel";

/** An extension is a function. The registry calls it once and passes it `api`. */
const wordCount: Extension = (api) => {
	// A tool the model can call.
	api.registerTool({
		name: "count_words",
		description: "Count the words in a text.",
		// A JSON Schema object. The model's arguments are checked against it before execute runs.
		parameters: {
			type: "object",
			properties: { text: { type: "string", description: "The text to count" } },
			required: ["text"],
		},
		async execute(args) {
			const words = requireString(args, "text").trim().split(/\s+/);
			// The text is what the model reads as the tool's result.
			return textResult(`${words.length} words`);
		},
	});

	// An event handler. `input` fires when the user's text arrives, before it enters the
	// conversation. This one expands a shorthand, so "wc: some text" asks the model to use the tool.
	api.on("input", (event) => {
		if (!event.text.startsWith("wc:")) return undefined;
		return { action: "transform", text: `Count the words in this text: ${event.text.slice(3).trim()}` };
	});
};

export default wordCount;
// #endregion
