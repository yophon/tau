// Ask for a value that matches a JSON Schema: with an Agent, and with the lightweight loop.
// Run: node examples/embed/structured-output.ts
import { createStructuredOutput, outputTool, StructuredOutputError } from "@yophon/tau-ext-output";
import {
	Agent,
	type ChatTransport,
	defaultPlatform,
	ExtensionRegistry,
	type Tool,
	textResult,
} from "@yophon/tau-kernel";
import { runLoop } from "@yophon/tau-kernel/loop";
import { fixedTools } from "@yophon/tau-kernel/loop/tools";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const readTicket: Tool = {
	name: "read_ticket",
	description: "Read a support ticket by its number.",
	parameters: { type: "object", properties: { number: { type: "integer" } }, required: ["number"] },
	effects: { changes: "nothing" },
	execute: async () => textResult("Ticket 7: the export button does nothing in Safari. Three customers wrote in."),
};

const answer = (args: Record<string, unknown>) => ({ toolCalls: [{ name: "final_output", arguments: args }] });

// #region schema
interface Triage {
	area: "billing" | "export" | "login";
	customers: number;
	summary: string;
}

const triageSchema = {
	type: "object",
	properties: {
		area: { type: "string", enum: ["billing", "export", "login"] },
		customers: { type: "integer", minimum: 1, description: "How many customers reported it" },
		summary: { type: "string", maxLength: 80 },
	},
	required: ["area", "customers", "summary"],
	additionalProperties: false,
};
// #endregion schema

async function withAgent(transport: ChatTransport): Promise<void> {
	// #region request
	const output = createStructuredOutput();
	const extensions = await ExtensionRegistry.load([output.extension], { strict: true });
	const agent = new Agent({
		platform: defaultPlatform(),
		model: { id: "scripted" },
		transport,
		tools: [readTicket],
		extensions,
	});

	const triage = await output.request<Triage>(agent, "Triage ticket 7.", {
		schema: triageSchema,
		description: "The triage of one support ticket.",
		// A rule the schema cannot say. The returned text goes to the model, which then tries again.
		check: (value) => (value.summary.endsWith(".") ? undefined : "summary must be a full sentence"),
		// The same events agent.prompt() yields.
		onEvent: (event) => {
			if (event.type === "tool_result")
				console.log(`${event.toolCall.name}: ${event.result.isError ? "refused" : "ok"}`);
		},
	});
	console.log(triage);

	// Another request on the same agent, with a schema of its own. The root does not have to be an object.
	const tags = await output.request<string[]>(agent, "Which tags fit?", {
		schema: { type: "array", items: { type: "string" }, minItems: 1 },
	});
	console.log(tags);
	// #endregion request

	// #region failure
	try {
		await output.request(agent, "How long will the fix take, in days?", { schema: { type: "integer" }, retries: 0 });
	} catch (error) {
		if (!(error instanceof StructuredOutputError)) throw error;
		console.log(error.code, error.problems);
		console.log("last answer:", error.received);
	}
	// #endregion failure
}

async function withLoop(transport: ChatTransport): Promise<void> {
	// #region loop
	const output = outputTool<Triage>({ schema: triageSchema });
	const run = runLoop({
		model: "scripted",
		transport,
		input: "Triage ticket 7.",
		tools: fixedTools([readTicket, output.tool]),
	});
	for await (const event of run) {
		if (event.type === "agent_settled") console.log("aborted:", event.aborted);
	}
	// undefined when the model answered in text and never called the tool.
	console.log(output.result()?.value);
	// #endregion loop
}

const triage = { area: "export", customers: 3, summary: "The export button does nothing in Safari." };
await withAgent(
	scriptedTransport([
		{ toolCalls: [{ name: "read_ticket", arguments: { number: 7 } }] },
		answer({ ...triage, customers: 0 }),
		answer(triage),
		// Answered in text: request() reminds the model, which then hands the value in.
		"safari and export",
		answer({ value: ["safari", "export"] }),
		"Hard to say.",
	]),
);
await withLoop(scriptedTransport([answer(triage)]));
