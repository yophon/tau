// What a tool can return, and what the model is told when a call goes wrong before or inside execute.
// Run: node examples/embed/tools-results.ts
import {
	Agent,
	errorResult,
	requireString,
	type Tool,
	type ToolResult,
	textResult,
	toolResultText,
} from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const ORDERS = new Map([[12, { item: "desk lamp", status: "shipped", carrier: "DHL" }]]);

// #region results
const lookupOrder: Tool = {
	name: "lookup_order",
	description: "Look up an order by its number.",
	parameters: {
		type: "object",
		properties: {
			number: { type: "integer", description: "The order number" },
			format: { type: "string", enum: ["short", "full"] },
		},
		required: ["number"],
	},
	async execute(args): Promise<ToolResult> {
		const order = ORDERS.get(Number(args.number));
		// A failure the model can act on: an error result. The run goes on and the model reads the text.
		if (!order) return errorResult(`There is no order ${args.number}.`);
		// The result written out. `content` is what the model reads; `details` stays with the result
		// for the host's logs and UI and is never sent to the model.
		return {
			content: [{ type: "text", text: `Order ${args.number}: ${order.item}, ${order.status}.` }],
			details: { carrier: order.carrier },
		};
	},
};

const checkStock: Tool = {
	name: "check_stock",
	description: "Check how many of an item are in stock.",
	parameters: { type: "object", properties: { item: { type: "string" } }, required: ["item"] },
	async execute(args) {
		// requireString() throws when the argument is missing or empty. Whatever execute throws
		// becomes an error result carrying the error's message: the run does not fail.
		const item = requireString(args, "item");
		throw new Error(`The warehouse service did not answer for "${item}".`);
	},
};

const handOff: Tool = {
	name: "hand_off",
	description: "Hand the conversation to a human agent.",
	parameters: { type: "object", properties: {} },
	// `terminate` asks the run to end after this batch of calls, without another model request.
	// It takes effect only when every result of the batch sets it.
	execute: async () => ({ ...textResult("A human agent takes over from here."), terminate: true }),
};
// #endregion

const transport = scriptedTransport([
	{
		toolCalls: [
			{ name: "lookup_order", arguments: { number: 12 } },
			{ name: "lookup_order", arguments: { number: 99 } },
			// The arguments do not match `parameters`: the kernel answers, execute is not called.
			{ name: "lookup_order", arguments: { number: "twelve", format: "long" } },
			{ name: "check_stock", arguments: { item: "desk lamp" } },
			// A tool the agent does not have.
			{ name: "refund_order", arguments: { number: 12 } },
		],
	},
	{ toolCalls: [{ name: "hand_off" }] },
]);
const agent = new Agent({ model: { id: "scripted" }, transport, tools: [lookupOrder, checkStock, handOff] });

for await (const event of agent.prompt("Where is order 12, and is the lamp still in stock?")) {
	if (event.type !== "tool_result") continue;
	const { name } = event.toolCall;
	const details = event.result.details === undefined ? "" : `  details: ${JSON.stringify(event.result.details)}`;
	console.log(`[${name} ${event.result.isError ? "error" : "ok"}] ${toolResultText(event.result)}${details}`);
}

// hand_off ended the run: the model was not asked again after its result.
console.log(`model requests: ${transport.requests.length}, last message: ${agent.messages.at(-1)?.role}`);
