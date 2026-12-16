// The two ways the page runs a scenario, and how it reads a run's events and its outcome.
// Left column: runLoop() of @yophon/tau-kernel/loop. Right column: the default Agent.
// The model is always scriptedTransport(): no request leaves the page.
import { Agent, type AgentEvent, type AssistantMessage, ExtensionRegistry, toolResultText } from "@yophon/tau-kernel";
import { runLoop } from "@yophon/tau-kernel/loop";
import { fixedTools } from "@yophon/tau-kernel/loop/tools";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { offlinePlatform } from "./platform.ts";
import type { Host, Scenario } from "./scenario.ts";

/** Text goes out this many characters at a time, so that it visibly streams. */
const CHUNK_SIZE = 6;

export interface Run {
	/** The run's events. Nothing starts before the first read. */
	events: AsyncIterable<AgentEvent>;
	cancel(): void;
	/** Model requests made so far. */
	requests(): number;
}

/** The lightweight loop: no Agent object, no session log, no extensions. */
export function loopRun(scenario: Scenario): Run {
	const transport = scriptedTransport(scenario.replies(), { chunkSize: CHUNK_SIZE });
	const tools = scenario.tools();
	const controller = new AbortController();
	const events = runLoop({
		model: "scripted",
		transport,
		input: scenario.prompt,
		// fixedTools() is its own entry, so a host without tools does not bundle the tool scheduler.
		tools: tools.length > 0 ? fixedTools(tools) : undefined,
		signal: controller.signal,
	});
	return { events, cancel: () => controller.abort(), requests: () => transport.requests.length };
}

/** The default Agent, with the scenario's extensions when it has any. */
export async function agentRun(scenario: Scenario, host: Host): Promise<Run> {
	const transport = scriptedTransport(scenario.replies(), { chunkSize: CHUNK_SIZE });
	const extensions = scenario.extensions?.(host) ?? [];
	const agent = new Agent({
		platform: offlinePlatform(),
		model: { id: "scripted" },
		transport,
		tools: scenario.tools(),
		extensions: extensions.length > 0 ? await ExtensionRegistry.load(extensions, { strict: true }) : undefined,
	});
	return {
		events: agent.prompt(scenario.prompt),
		cancel: () => agent.abort(),
		requests: () => transport.requests.length,
	};
}

/** How a run ended. `stopReason` is the last reply's; `aborted` is agent_settled's flag. */
export type Outcome = { stopReason?: string; aborted: boolean } & (
	| { status: "answered"; text: string }
	| { status: "failed"; error: string }
	| { status: "cancelled" }
	| { status: "threw"; error: string }
);

export interface Follower {
	/** Called with each event, before the pause that follows it. */
	onEvent(event: AgentEvent): void;
	/** The answer so far: the replies that stand, plus the one being streamed. */
	onText(text: string): void;
	/** Milliseconds to wait after each event. The loop is pull-based: it takes its next step only then. */
	pace(): number;
}

/**
 * Read a run to its end, then decide how it ended. Nothing is decided inside the loop: with the
 * retry extension a failed reply is followed by another attempt.
 */
export async function follow(run: Run, follower: Follower): Promise<Outcome> {
	// The text of the replies that stand, and the text of the reply being streamed right now.
	let text = "";
	let streaming = "";
	let last: AssistantMessage | undefined;
	let aborted = false;
	try {
		for await (const event of run.events) {
			follower.onEvent(event);
			if (event.type === "text_delta") {
				streaming += event.delta;
				follower.onText(text + streaming);
			} else if (event.type === "assistant_message") {
				last = event.message;
				// What a failed attempt streamed before it failed is not part of the answer.
				if (event.message.stopReason !== "error") text += streaming;
				streaming = "";
				follower.onText(text);
			} else if (event.type === "agent_settled") {
				aborted = event.aborted;
			}
			const ms = follower.pace();
			if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
		}
	} catch (error) {
		// None of the five scenarios gets here. A run throws for a script that is too short, for example.
		const message = error instanceof Error ? error.message : String(error);
		return { status: "threw", error: message, stopReason: last?.stopReason, aborted };
	}
	const base = { stopReason: last?.stopReason, aborted };
	// Cancelled or not is agent_settled's flag; failed or not is the last reply's stopReason.
	if (aborted) return { status: "cancelled", ...base };
	if (last?.stopReason === "error") {
		return { status: "failed", error: last.errorMessage ?? "Model request failed", ...base };
	}
	return { status: "answered", text, ...base };
}

/** One line for an event: its key fields. */
export function describe(event: AgentEvent): string {
	switch (event.type) {
		case "text_delta":
		case "reasoning_delta":
			return JSON.stringify(event.delta);
		case "tool_call_delta":
			return `${event.name} ${event.argumentsText}`;
		case "assistant_message": {
			const { stopReason, errorMessage } = event.message;
			return `stopReason: ${stopReason}${errorMessage ? ` (${errorMessage})` : ""}`;
		}
		case "user_message":
			return event.message.role;
		case "tool_start":
			return `${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`;
		case "tool_update":
			return event.partialOutput;
		case "tool_result":
			return `${event.result.isError ? "error" : "ok"}: ${toolResultText(event.result)}`;
		case "agent_end":
			return `${event.messages.length} messages`;
		case "agent_settled":
			return `aborted: ${event.aborted}`;
	}
}
