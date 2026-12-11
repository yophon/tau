// The CLI's provider events (P77a, D77a): @yophon/tau-providers' createProviderEvents() in every
// registry the workspace loads, each agent's transports wrapped with them — the one it is built with,
// the ones /model switches it to, a summary model's and the fallback models' (read with the agent's
// context) — so before_provider_headers/request, after_provider_response and provider_stream_event
// reach the user's extensions and hooks as they did when the kernel bridged them. A child agent's
// requests skip them (unwrapProviderEvents), as before.
import type { Agent, ChatTransport, ExtensionContext, SetModelOptions } from "@yophon/tau-kernel";
import type { ProviderEvents } from "@yophon/tau-providers";

const byAgent = new WeakMap<Agent, ProviderEvents>();

/** The workspace records the provider events of each agent it builds (its registry's). */
export function attachProviderEvents(agent: Agent, events: ProviderEvents): void {
	byAgent.set(agent, events);
}

/** A transport for `agent`, with its provider events. */
export function agentTransport(agent: Agent, transport: ChatTransport): ChatTransport {
	const events = byAgent.get(agent);
	return events ? events.wrap(transport, () => agent.extensionContext()) : transport;
}

/** setModel options whose transport (a /model switch to another provider) runs the agent's provider events. */
export function withAgentTransport(agent: Agent, options: SetModelOptions): SetModelOptions {
	return options.transport ? { ...options, transport: agentTransport(agent, options.transport) } : options;
}

/** A transport used for the agent `ctx` belongs to (a summary or fallback model), with `events`. */
export function contextTransport(
	events: ProviderEvents | undefined,
	ctx: ExtensionContext | undefined,
	transport: ChatTransport,
): ChatTransport {
	return events && ctx ? events.wrap(transport, () => ctx) : transport;
}
