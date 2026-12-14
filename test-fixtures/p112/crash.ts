// P112: terminate the child without closing the generator or the database.
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	type AgentMessage,
	type ChatTransport,
	emptyUsage,
	type ToolCall,
	textResult,
} from "../../packages/kernel/src/index.ts";
import { fixedTools } from "../p111/tools.ts";
import { LoopHost } from "./host.ts";

export const call: ToolCall = { type: "toolCall", id: "c1", name: "append", arguments: {} };

export function scenario(receipt: string, requests: AgentMessage[][], crashAt?: string) {
	const tools = fixedTools([
		{
			name: call.name,
			description: "Append one receipt",
			parameters: { type: "object", properties: {} },
			async execute() {
				appendFileSync(receipt, `${call.id}\n`, { flush: true });
				if (crashAt === "effect") process.exit(42);
				return textResult(call.id);
			},
		},
	]);
	const transport: ChatTransport = async function* ({ messages }) {
		requests.push(messages);
		yield {
			type: "response_end",
			message: {
				role: "assistant",
				api: "mock",
				provider: "mock",
				model: "m",
				timestamp: 1,
				usage: emptyUsage(),
				stopReason: crashAt ? "toolUse" : "stop",
				content: crashAt ? [call] : [{ type: "text", text: "done" }],
			},
		};
	};
	return { model: "m", transport, tools };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [, , database, receipt, crashAt] = process.argv;
	const host = new LoopHost(database);
	for await (const event of host.run({ ...scenario(receipt, [], crashAt), input: "append once" })) {
		if (event.type === crashAt) process.exit(42);
	}
	throw new Error("Crash point was not reached");
}
