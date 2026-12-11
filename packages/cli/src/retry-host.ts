// The CLI's retries (P76, D76): @yophon/tau-ext-retry's createRetry() for each registry the workspace
// loads, registered last (after the user's extensions, the hooks, the permissions, the status line
// and the session event stream), its events forwarded to whichever mode is running the agent. The
// kernel retries nothing any more: backoff, Retry-After and --fallback-model come from here.
import { createRetry, type Retry, type RetryEvent, type RetryOptions } from "@yophon/tau-ext-retry";
import type { Agent, ExtensionContext } from "@yophon/tau-kernel";

/** One registry's retries and who listens to their events. */
export interface HostRetry {
	retry: Retry;
	/** Listen to the retry events of the agent loop; returns the unsubscribe. */
	listen(listener: (event: RetryEvent) => void): () => void;
}

/** Retries whose options are read each time they are used (settings change on /reload). */
export function createHostRetry(options: (ctx?: ExtensionContext) => Omit<RetryOptions, "onEvent">): HostRetry {
	const listeners = new Set<(event: RetryEvent) => void>();
	const retry = createRetry((ctx) => ({
		...options(ctx),
		onEvent: (event) => {
			for (const listener of [...listeners]) listener(event);
		},
	}));
	return {
		retry,
		listen(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

const byAgent = new WeakMap<Agent, HostRetry>();

/** The workspace records the retries of each agent it builds. */
export function attachRetry(agent: Agent, retry: HostRetry): void {
	byAgent.set(agent, retry);
}

/** For one run: the agent's retry events go to `listener`, in order with its own; returns the unsubscribe. */
export function listenToRetries(agent: Agent, listener: (event: RetryEvent) => void): () => void {
	return byAgent.get(agent)?.listen(listener) ?? (() => undefined);
}
