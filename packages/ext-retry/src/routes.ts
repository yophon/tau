// Model fallback (P54c, yo-agent's provider fallback chain; Claude Code's --fallback-model): a
// request that fails before producing anything — rate limited, overloaded, unreachable, refused
// for its key, out of credit — goes to the next route once the retries on the current one are
// spent (Claude Code retries an overload, then switches). A route that has started answering in a
// run keeps the rest of the run, so two models never read each other's tool calls mid-run
// (yo-agent, after LangBot). Which failures switch is configurable (default: all five).
//
// P70 moved the chain out of the kernel into @yophon/tau-providers; P76 (D76) moved it here, where
// the retry extension routes each request through prepare_request. Unchanged otherwise.
import type { ChatTransport } from "@yophon/tau-kernel";
import { FALLBACK_REASONS, type FallbackReason, fallbackReasonOf, type ProviderTransport } from "@yophon/tau-providers";

/** One way to answer: a transport and the model it is asked for. A second key is another route. */
export interface FallbackRoute {
	transport: ChatTransport;
	model: string;
	/** For the switch notice, e.g. "provider/model". */
	label: string;
}

export interface FallbackSwitch {
	from: string;
	to: string;
	reason: FallbackReason;
	/** The failure, as the provider put it. */
	message: string;
}

export interface FallbackOptions {
	/** The routes after the agent's own model, in order. */
	routes: readonly FallbackRoute[];
	/** The failures that switch (default: all of FALLBACK_REASONS); ["overloaded"] is Claude Code's choice. */
	on?: readonly FallbackReason[];
	onSwitch?: (event: FallbackSwitch) => void;
}

/** A run's routes: the transport the run's requests go to, and the switch after a failure. */
export interface FallbackChain {
	/** Asks the current route, for its model. */
	readonly transport: ChatTransport;
	/**
	 * A request failed and will not be retried: move to the next route when the failure is one to
	 * switch on and nothing of this run has come from a route yet. True when it moved. `reason`
	 * defaults to fallbackReasonOf(failure) (a protocol's annotated verdict, P76, comes first).
	 */
	fallBack(failure: unknown, reason?: FallbackReason): boolean;
}

/** The routes of one run: `primary`, then `options.routes`. Make one per run. */
export function createFallbackChain(primary: FallbackRoute, options: FallbackOptions): FallbackChain {
	const routes = [primary, ...options.routes];
	const switchOn = new Set(options.on ?? FALLBACK_REASONS);
	let index = 0;
	let answered = false;
	const transport: ChatTransport = (request) =>
		(async function* () {
			const route = routes[index] as FallbackRoute;
			for await (const event of route.transport({ ...request, model: route.model })) {
				answered = true;
				yield event;
			}
		})();
	// P77a: the provider-event capabilities are the primary route's.
	(transport as ProviderTransport).supportsHeaders = (primary.transport as ProviderTransport).supportsHeaders;
	(transport as ProviderTransport).supportsProviderEvents = (
		primary.transport as ProviderTransport
	).supportsProviderEvents;
	if (primary.transport.provider !== undefined) transport.provider = primary.transport.provider;
	if (primary.transport.api !== undefined) transport.api = primary.transport.api;
	return {
		transport,
		fallBack(failure, reason = fallbackReasonOf(failure)) {
			const next = routes[index + 1];
			if (answered || !next || !reason || !switchOn.has(reason)) return false;
			const message = failure instanceof Error ? failure.message : String(failure);
			options.onSwitch?.({ from: (routes[index] as FallbackRoute).label, to: next.label, reason, message });
			index++;
			return true;
		},
	};
}
