// Prints every kernel event an extension can subscribe to, in the order one prompt fires them.
// Run: node examples/extension/events-trace.ts
// The model is scripted (no key, no network): the first reply calls a tool, the second answers.
import { Agent, type EventName, type Extension, ExtensionRegistry, type Tool, textResult } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// #region trace-extension
/** Every event the kernel dispatches. Hosts and extension packages may define more. */
const KERNEL_EVENTS: EventName[] = [
	"input",
	"before_agent_start",
	"agent_start",
	"turn_start",
	"context",
	"context_with_system",
	"prepare_request",
	"message_start",
	"message_update",
	"message_end",
	"tool_call",
	"before_tool_execution",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
	"tool_result",
	"turn_end",
	"agent_before_settle",
	"agent_end",
	"agent_settled",
	"model_select",
	"session_start",
	"session_shutdown",
	"session_info_changed",
];

/** An extension that records each event as one line, with the detail that tells the events apart. */
function traceExtension(lines: string[]): Extension {
	return (api) => {
		for (const name of KERNEL_EVENTS) {
			api.on(name, (event) => {
				lines.push(describe(event));
			});
		}
	};
}

/** One line per event: its name and the field that tells two events of the same name apart. */
function describe(event: { type: string }): string {
	const fields = event as { type: string } & Record<string, unknown>;
	const message = fields.message as { role?: string } | undefined;
	const stream = fields.event as { type?: string } | undefined;
	if (fields.type === "message_update") return `message_update (${stream?.type})`;
	if (typeof fields.turnIndex === "number") return `${fields.type} (turn ${fields.turnIndex})`;
	if (message?.role) return `${fields.type} (${message.role})`;
	for (const key of ["toolName", "phase", "reason"]) {
		if (typeof fields[key] === "string") return `${fields.type} (${fields[key]})`;
	}
	return fields.type;
}
// #endregion trace-extension

const clock: Tool = {
	name: "clock",
	description: "Tell the time.",
	parameters: { type: "object", properties: {} },
	execute: async (_args, _signal, onUpdate) => {
		onUpdate?.("reading the clock");
		return textResult("12:00");
	},
};

// #region trace-run
const lines: string[] = [];
const registry = await ExtensionRegistry.load([{ name: "trace", factory: traceExtension(lines) }], { strict: true });
const transport = scriptedTransport([{ toolCalls: [{ name: "clock" }] }, "It is noon."]);
const agent = new Agent({ model: { id: "scripted" }, transport, tools: [clock], extensions: registry });

// The kernel never fires the session events by itself: the host does.
await registry.notifySessionStart("startup", agent.extensionContext());

for await (const event of agent.prompt("What time is it?")) {
	// What the host reads here is a different, smaller set of events (AgentEvent).
	lines.push(`    host: ${event.type}`);
}

await agent.setSessionName("clock check");
await registry.notifySessionShutdown("quit", agent.extensionContext());
await registry.close();

console.log(lines.join("\n"));
// #endregion trace-run
