// What a throwing handler does to a run, for every kernel event, with and without an error sink
// (P117). Notifications and the two boundaries are isolated: the run goes on, the other handlers run,
// and the error reaches the sink or, without one, registry.unhandledErrors — whether a host installed
// a sink no longer changes what a run does. Events whose handlers the run needs an answer from keep
// their own rule: a transform's failure leaves prompt(), a tool guard's failure denies its call.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentEvent,
	type AssistantMessage,
	type Extension,
	type ExtensionAPI,
	ExtensionRegistry,
	isKernelEvent,
	messageText,
	type Tool,
	textResult,
} from "../src/index.ts";
import { scriptedTransport } from "../src/testing.ts";

const TOOL: Tool = {
	name: "probe",
	description: "probe",
	parameters: { type: "object", properties: {} },
	execute: async (_args, _signal, onUpdate) => {
		onUpdate?.("working");
		return textResult("probe output");
	},
};

interface Observation {
	/** What the triggering call rejected with (prompt(), api.setModel, …), if it did. */
	thrown: string | undefined;
	/** The run reached agent_settled. */
	settled: boolean;
	/** The last assistant message's stop reason and text. */
	stop: string | undefined;
	text: string | undefined;
	/** The tool results the conversation holds. */
	results: string[];
	/** The tool ran. */
	ran: number;
	/** The handler registered after the throwing one ran. */
	second: boolean;
	/** What the sink received, as "event: message" (deduplicated). */
	sink: string[];
	/** registry.unhandledErrors, the same way. */
	unhandled: string[];
	/** The model the agent ends with. */
	model: string;
	sessionName: string | undefined;
	/** The roles of the conversation afterwards. */
	roles: string[];
	idle: boolean;
}

type Trigger = "prompt" | "tool" | "model" | "session_start" | "session_shutdown" | "rename";

/** Two handlers for `event`: the first throws (for model_select only in `phase`), the second records. */
async function observe(
	event: string,
	trigger: Trigger,
	withSink: boolean,
	phase?: "before" | "after",
): Promise<Observation> {
	let second = false;
	let api!: ExtensionAPI;
	const on = (handler: (payload: { phase?: string }) => unknown) =>
		(api.on as (name: string, handler: (payload: { phase?: string }) => unknown) => void)(event, handler);
	const extension: Extension = (extensionApi) => {
		api = extensionApi;
		on((payload) => {
			if (phase === undefined || payload.phase === phase) throw new Error("boom");
		});
		on((payload) => {
			if (phase === undefined || payload.phase === phase) second = true;
		});
	};
	const registry = await ExtensionRegistry.load([extension]);
	const sink: string[] = [];
	if (withSink) registry.setErrorSink(({ event: name, error }) => sink.push(`${name}: ${error.message}`));
	let ran = 0;
	const counted: Tool = {
		...TOOL,
		execute: async (...args) => {
			ran++;
			return TOOL.execute(...args);
		},
	};
	const transport = scriptedTransport(
		trigger === "tool" ? [{ toolCalls: [{ name: "probe" }] }, "after the tool"] : ["answer"],
		{ chunkSize: 3 },
	);
	const agent = new Agent({ model: { id: "m" }, transport, tools: [counted], extensions: registry });
	const events: AgentEvent[] = [];
	let thrown: string | undefined;
	try {
		if (trigger === "prompt" || trigger === "tool") {
			for await (const agentEvent of agent.prompt("hi")) events.push(agentEvent);
		} else if (trigger === "model") {
			await api.setModel("m2");
		} else if (trigger === "session_start") {
			await registry.notifySessionStart("startup", agent.extensionContext());
		} else if (trigger === "session_shutdown") {
			await registry.notifySessionShutdown("quit", agent.extensionContext());
		} else {
			await agent.setSessionName("named");
		}
	} catch (error) {
		thrown = (error as Error).message;
	}
	const reply = agent.messages.filter((message): message is AssistantMessage => message.role === "assistant").at(-1);
	return {
		thrown,
		settled: events.some((agentEvent) => agentEvent.type === "agent_settled"),
		stop: reply?.stopReason,
		text: reply ? messageText(reply) : undefined,
		results: agent.messages.flatMap((message) => (message.role === "toolResult" ? [messageText(message)] : [])),
		ran,
		second,
		sink: [...new Set(sink)],
		unhandled: [...new Set(registry.unhandledErrors.map((failure) => `${failure.event}: ${failure.error.message}`))],
		model: agent.model,
		sessionName: agent.sessionManager().getSessionName(),
		roles: agent.messages.map((message) => message.role),
		idle: agent.isIdle,
	};
}

/** What the run looks like when nothing interfered. */
const COMPLETED = {
	prompt: { settled: true, stop: "stop", text: "answer", roles: ["system", "user", "assistant"] },
	tool: {
		settled: true,
		stop: "stop",
		text: "after the tool",
		roles: ["system", "user", "assistant", "toolResult", "assistant"],
	},
} as const;

interface Row {
	event: string;
	trigger: Trigger;
	phase?: "before" | "after";
	/**
	 * isolated: the trigger goes on as if the handler had not thrown, the next handler runs, the error is reported.
	 * thrown: the triggering call rejects with the handler's error; nothing is reported.
	 * denied: the run goes on, the tool call gets an error result instead of running; the error is reported.
	 * withheld: the tool ran, its output is replaced by an error result; the error is reported.
	 */
	rule: "isolated" | "thrown" | "denied" | "withheld";
	/** For "thrown": what the conversation holds afterwards. */
	roles?: string[];
	/** For "denied" and "withheld": what the model reads as the tool result. */
	result?: RegExp;
	model?: string;
}

/** Every kernel event (the last test compares this list with the registry's). */
const ROWS: Row[] = [
	{ event: "input", trigger: "prompt", rule: "thrown", roles: [] },
	{ event: "before_agent_start", trigger: "prompt", rule: "thrown", roles: [] },
	{ event: "agent_start", trigger: "prompt", rule: "isolated" },
	{ event: "turn_start", trigger: "prompt", rule: "isolated" },
	{ event: "context", trigger: "prompt", rule: "thrown", roles: ["system", "user"] },
	{ event: "context_with_system", trigger: "prompt", rule: "thrown", roles: ["system", "user"] },
	{ event: "prepare_request", trigger: "prompt", rule: "thrown", roles: ["system", "user"] },
	{ event: "message_start", trigger: "prompt", rule: "isolated" },
	{ event: "message_update", trigger: "prompt", rule: "isolated" },
	// Thrown while the user message is committed: that message is not logged.
	{ event: "message_end", trigger: "prompt", rule: "thrown", roles: ["system"] },
	{ event: "turn_end", trigger: "prompt", rule: "isolated" },
	{ event: "agent_before_settle", trigger: "prompt", rule: "isolated" },
	{ event: "agent_end", trigger: "prompt", rule: "isolated" },
	{ event: "agent_settled", trigger: "prompt", rule: "isolated" },
	{
		event: "tool_call",
		trigger: "tool",
		rule: "denied",
		result: /^Tool call blocked: a tool_call handler failed \(boom\)$/,
	},
	{
		event: "before_tool_execution",
		trigger: "tool",
		rule: "denied",
		result: /^Tool call blocked: a before_tool_execution handler failed \(boom\)$/,
	},
	{ event: "tool_execution_start", trigger: "tool", rule: "isolated" },
	{ event: "tool_execution_update", trigger: "tool", rule: "isolated" },
	{ event: "tool_execution_end", trigger: "tool", rule: "isolated" },
	{
		event: "tool_result",
		trigger: "tool",
		rule: "withheld",
		result: /processing its output failed, so the output is withheld/,
	},
	// api.setModel rejects; "after" runs once the switch is made, so the model has changed.
	{ event: "model_select", trigger: "model", phase: "before", rule: "thrown", roles: [], model: "m" },
	// After the switch it is a notification: the switch stands and setModel() resolves.
	{ event: "model_select", trigger: "model", phase: "after", rule: "isolated", model: "m2" },
	{ event: "session_start", trigger: "session_start", rule: "isolated" },
	{ event: "session_shutdown", trigger: "session_shutdown", rule: "isolated" },
	{ event: "session_info_changed", trigger: "rename", rule: "isolated" },
];

describe("a throwing handler, for every kernel event", () => {
	for (const row of ROWS) {
		const name = row.phase ? `${row.event} (${row.phase})` : row.event;
		it(`${name}: ${row.rule}, the same with and without an error sink`, async () => {
			const withSink = await observe(row.event, row.trigger, true, row.phase);
			const without = await observe(row.event, row.trigger, false, row.phase);
			// A sink only changes where the error goes.
			assert.deepEqual({ ...without, sink: [], unhandled: [] }, { ...withSink, sink: [], unhandled: [] });
			assert.deepEqual(without.sink, []);
			assert.deepEqual(withSink.unhandled, []);
			assert.deepEqual(without.unhandled, withSink.sink);

			const seen = withSink;
			const reported = [`${row.event}: boom`];
			assert.equal(seen.idle, true);
			if (row.rule === "thrown") {
				assert.equal(seen.thrown, "boom");
				assert.equal(seen.second, false);
				assert.deepEqual(seen.sink, []);
				assert.equal(seen.settled, false);
				assert.deepEqual(seen.roles, row.roles);
				assert.equal(seen.model, row.model ?? "m");
				return;
			}
			assert.equal(seen.thrown, undefined);
			assert.deepEqual(seen.sink, reported);
			if (row.trigger === "prompt" || row.trigger === "tool") {
				const { settled, stop, text, roles } = seen;
				assert.deepEqual({ settled, stop, text, roles }, COMPLETED[row.trigger]);
			}
			if (row.rule === "isolated") {
				assert.equal(seen.second, true);
				if (row.trigger === "tool") assert.deepEqual([seen.ran, seen.results], [1, ["probe output"]]);
				if (row.trigger === "rename") assert.equal(seen.sessionName, "named");
				if (row.trigger === "model") assert.equal(seen.model, row.model);
				return;
			}
			// The failing guard or transform decided this call: the handlers after it did not run.
			assert.equal(seen.second, false);
			assert.equal(seen.ran, row.rule === "denied" ? 0 : 1);
			assert.equal(seen.results.length, 1);
			assert.match(seen.results[0], row.result as RegExp);
		});
	}

	it("covers every kernel event", () => {
		const source = readFileSync(join(import.meta.dirname, "..", "src", "extensions.ts"), "utf8");
		const list = /const KERNEL_EVENTS = \[([^\]]*)\] as const;/.exec(source)?.[1] ?? "";
		const kernel = [...list.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]).sort();
		assert.ok(kernel.length > 0 && kernel.every(isKernelEvent));
		assert.deepEqual([...new Set(ROWS.map((row) => row.event))].sort(), kernel);
	});
});

describe("the two boundaries", () => {
	it("a throwing turn_end handler counts as no result; the others' drafts and continue still apply", async () => {
		for (const withSink of [true, false]) {
			let turns = 0;
			const registry = await ExtensionRegistry.load([
				(api) => {
					api.on("turn_end", () => ({ entries: [{ type: "custom", customType: "first", data: 1 }] }));
					api.on("turn_end", () => {
						throw new Error("boom");
					});
					api.on("turn_end", (event) => {
						if (++turns > 1) return undefined;
						return {
							entries: [...event.entries, { type: "custom_message", customType: "nudge", content: "go on" }],
							continue: true,
						};
					});
				},
			]);
			const sink: string[] = [];
			if (withSink) registry.setErrorSink(({ event, error }) => sink.push(`${event}: ${error.message}`));
			const transport = scriptedTransport(["one", "two"]);
			const agent = new Agent({ model: { id: "m" }, transport, extensions: registry });
			for await (const _event of agent.prompt("hi")) {
				// drain
			}
			assert.equal(transport.requests.length, 2);
			assert.equal(messageText(agent.messages.at(-1) as AssistantMessage), "two");
			const custom = agent
				.sessionManager()
				.getEntries()
				.flatMap((entry) => (entry.type === "custom" ? [entry.customType] : []));
			assert.deepEqual(custom, ["first", "first"]);
			const reported = ["turn_end: boom", "turn_end: boom"];
			assert.deepEqual(
				withSink ? sink : registry.unhandledErrors.map((f) => `${f.event}: ${f.error.message}`),
				reported,
			);
		}
	});
});
