// Scenario 2: the model calls a tool, reads the result and answers.
import { errorResult, messageText, type Tool, textResult } from "@yophon/tau-kernel";
import type { Scenario } from "../scenario.ts";

const PRICES: Record<string, number> = { espresso: 2.5, latte: 3.8 };

const getPrice: Tool = {
	name: "get_price",
	description: "The price of a drink.",
	// A JSON Schema object. The arguments are checked against it before execute() runs.
	parameters: {
		type: "object",
		properties: { drink: { type: "string", description: "The drink, e.g. latte" } },
		required: ["drink"],
	},
	async execute(args) {
		const price = PRICES[String(args.drink)];
		// An error result goes back to the model like any other result.
		return price === undefined ? errorResult(`No drink called ${String(args.drink)}.`) : textResult(price.toFixed(2));
	},
};

export const tool: Scenario = {
	id: "tool",
	title: { en: "Tool call", zh: "调用工具" },
	summary: {
		en: "The model calls `get_price`, the kernel runs it, and a second request carries the result back.",
		zh: "模型调用 `get_price`，内核执行它，再发第二次请求把结果带回给模型。",
	},
	notes: {
		loop: {
			en: "The tools are passed through `fixedTools()`: a fixed set that runs as soon as the model calls it.",
			zh: "工具经 `fixedTools()` 传入：一组固定的工具，模型调用了就执行。",
		},
		agent: {
			en: "The same tool object goes into `AgentOptions.tools`. The events are the same as on the left.",
			zh: "同一个工具对象放进 `AgentOptions.tools`。事件和左栏相同。",
		},
	},
	prompt: "How much is a latte?",
	replies: () => [
		// First request: the model calls the tool.
		{ toolCalls: [{ name: "get_price", arguments: { drink: "latte" } }] },
		// Second request: a function receives the request, whose last message is the tool's result.
		(request) => `A latte costs ${messageText(request.messages.at(-1)!)}.`,
	],
	tools: () => [getPrice],
};
