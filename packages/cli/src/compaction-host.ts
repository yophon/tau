// The CLI's compaction (P74, D74): @yophon/tau-ext-compaction's createCompaction() for each extension
// load (one registry, the agents built over it), its extension registered first among the
// built-ins, its events forwarded to whichever mode is running the agent. The kernel has no
// compaction any more: /compact, the context estimate and /tree's branch summaries come from here.

import {
	type Compaction,
	type CompactionEvent,
	type CompactionOptions,
	createCompaction,
} from "@yophon/tau-ext-compaction";
import type { RetryEvent } from "@yophon/tau-ext-retry";
import {
	type Agent,
	type AgentEvent,
	type CompactionResult,
	type ExtensionContext,
	TauError,
} from "@yophon/tau-kernel";
import type { BranchSummarizer } from "@yophon/tau-sessions";

/**
 * What the modes show from a run: the agent's events, the compaction's (field for field the kernel's
 * until P74) and the retries' (until P76).
 */
export type HostAgentEvent = AgentEvent | CompactionEvent | RetryEvent;

/** One load's compaction and who listens to its loop events. */
export interface HostCompaction {
	compaction: Compaction;
	/** Listen to the compactions the agent loop runs (before turns, requested, overflow recovery); returns the unsubscribe. */
	listen(listener: (event: CompactionEvent) => void): () => void;
}

/** Listeners to one kind of loop event (P80): `emit` is the extension's onEvent, the modes `listen` through the agent. */
export function eventListeners<E>(): { emit: (event: E) => void; listen(listener: (event: E) => void): () => void } {
	const listeners = new Set<(event: E) => void>();
	return {
		emit: (event) => {
			for (const listener of [...listeners]) listener(event);
		},
		listen(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

/** A compaction whose options are read at each compaction (the workspace's comes from @yophon/tau-assembly, P80). */
export function createHostCompaction(options: (ctx?: ExtensionContext) => CompactionOptions): HostCompaction {
	const events = eventListeners<CompactionEvent>();
	return { compaction: createCompaction((ctx) => ({ ...options(ctx), onEvent: events.emit })), listen: events.listen };
}

const byAgent = new WeakMap<Agent, HostCompaction>();

/** The workspace records the compaction of each agent it builds. */
export function attachCompaction(agent: Agent, compaction: HostCompaction): void {
	byAgent.set(agent, compaction);
}

/** The compaction of an agent the workspace built, if any. */
export function compactionOf(agent: Agent): HostCompaction | undefined {
	return byAgent.get(agent);
}

/** For one run: the agent's compaction events go to `listener`, in order with its own; returns the unsubscribe. */
export function listenToCompactions(agent: Agent, listener: (event: CompactionEvent) => void): () => void {
	return compactionOf(agent)?.listen(listener) ?? (() => undefined);
}

/** /compact (was Agent.compact): the agent's compaction compacts now; rejects "unsupported" without one. */
export function compactAgent(
	agent: Agent,
	options: Parameters<Compaction["compact"]>[1] = {},
): Promise<CompactionResult | undefined> {
	const host = compactionOf(agent);
	if (!host) return Promise.reject(new TauError("unsupported", "This agent has no compaction"));
	return host.compaction.compact(agent, options);
}

/** What writes /tree's branch summaries for this agent (P74; P78: tau-sessions' navigate({ summarizer })). */
export function branchSummarizer(agent: Agent): { summarizer?: BranchSummarizer } {
	const summarizer = compactionOf(agent)?.compaction.summarizer(agent);
	return summarizer ? { summarizer } : {};
}
