// Agents with retries for the tests (P76): createRetry() registered last in the agent's registry, as
// a host registers it, its events collected in order with the agent's own (onEvent runs inside the
// loop, where the kernel emitted auto_retry_start/end until P76).
import { Agent, type AgentEvent, type Extension, ExtensionRegistry } from "@yophon/tau-kernel";
import { type CompatAgentOptions, withCompat } from "../../kernel/test/compat.ts";
import { createRetry, type RetryEvent, type RetryOptions } from "../src/index.ts";

/** What the kernel's AgentEvent stream carried until P76: the agent's events and the retries'. */
export type AnyEvent = AgentEvent | RetryEvent;

export interface RetryingAgent {
	agent: Agent;
	/** The retry events; drain() adds the agent's in between, in order. */
	events: AnyEvent[];
}

/** An Agent (withCompat's options) whose registry ends with createRetry(`retry`) after `before`. */
export async function retryingAgent(
	options: CompatAgentOptions & { retry?: RetryOptions; before?: Extension[] },
): Promise<RetryingAgent> {
	const events: AnyEvent[] = [];
	const { retry: retryOptions = {}, before = [], ...agentOptions } = options;
	const retry = createRetry({
		...retryOptions,
		onEvent: (event) => {
			events.push(event);
			retryOptions.onEvent?.(event);
		},
	});
	const agent = new Agent(
		withCompat({
			...agentOptions,
			extensions: await ExtensionRegistry.load([...before, retry.extension]),
		}),
	);
	return { agent, events };
}

/** Drain a run into `events` (after whatever the retries reported during it); returns this run's events. */
export async function drain(run: AsyncGenerator<AgentEvent>, events: AnyEvent[] = []): Promise<AnyEvent[]> {
	const start = events.length;
	for await (const event of run) events.push(event);
	return events.slice(start);
}
