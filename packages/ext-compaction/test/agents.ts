// Agents with compaction for the tests (P74): createCompaction() registered first in the agent's
// registry, its loop events collected in order with the agent's own (onEvent runs inside the loop).
import { Agent, type AgentEvent, type Extension, ExtensionRegistry } from "@yophon/tau-kernel";
import { type CompatAgentOptions, withCompat } from "../../kernel/test/compat.ts";
import { type Compaction, type CompactionEvent, type CompactionOptions, createCompaction } from "../src/index.ts";

/** What the kernel's AgentEvent stream carried until P74: the agent's events and the compaction's. */
export type AnyEvent = AgentEvent | CompactionEvent;

export interface CompactingAgent {
	agent: Agent;
	compaction: Compaction;
	/** The compaction's loop events; drain() adds the agent's in between, in order. */
	events: AnyEvent[];
}

/**
 * An Agent (withCompat's options) whose registry starts with a compaction. Its summary requests
 * retry as the agent's requests do (AgentOptions.retry), as they did when the kernel sent them.
 */
export async function compactingAgent(
	options: CompatAgentOptions & { compaction?: CompactionOptions; before?: Extension[]; after?: Extension[] },
): Promise<CompactingAgent> {
	const events: AnyEvent[] = [];
	const { compaction: compactionOptions = {}, before = [], after = [], ...agentOptions } = options;
	const compaction = createCompaction({
		...(agentOptions.retry ? { retry: agentOptions.retry } : {}),
		...compactionOptions,
		onEvent: (event) => {
			events.push(event);
			compactionOptions.onEvent?.(event);
		},
	});
	const agent = new Agent(
		withCompat({
			...agentOptions,
			extensions: await ExtensionRegistry.load([...before, compaction.extension, ...after]),
		}),
	);
	return { agent, compaction, events };
}

/** Drain a run into `events` (after whatever the compaction reported during it); returns this run's events. */
export async function drain(run: AsyncGenerator<AgentEvent>, events: AnyEvent[] = []): Promise<AnyEvent[]> {
	const start = events.length;
	for await (const event of run) events.push(event);
	return events.slice(start);
}
