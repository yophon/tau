// Prices (P14, D19-3; P77a, D77a: moved out of the kernel, which records and sums the usage it is
// given). pi prices at the protocol layer (packages/ai calculateCost on each provider's usage,
// v1.4.0); tau has no model database — the host supplies the prices — so it is a wrapper around a
// transport rather than code in each protocol: every usage an agent logs (turns, /btw, titles,
// summaries) came back on some transport's response_end, so filling the cost there prices it once.
import type { ChatTransport, Usage, UsageCost } from "@yophon/tau-kernel";
import type { ProviderTransport } from "./provider-events.ts";

/**
 * Host-supplied unit prices, USD per million tokens. tau never fabricates
 * prices: without them the cost stays zero ("unknown"). Cache prices default to
 * not counted at all (undercounting beats guessing — P14 user ruling).
 */
export interface ModelPricing {
	inputPerMTok: number;
	outputPerMTok: number;
	cacheReadPerMTok?: number;
	cacheWritePerMTok?: number;
}

export function computeUsageCost(usage: Usage, pricing: ModelPricing): UsageCost {
	const input = (usage.input / 1_000_000) * pricing.inputPerMTok;
	const output = (usage.output / 1_000_000) * pricing.outputPerMTok;
	const cacheRead =
		pricing.cacheReadPerMTok === undefined ? 0 : (usage.cacheRead / 1_000_000) * pricing.cacheReadPerMTok;
	const cacheWrite =
		pricing.cacheWritePerMTok === undefined ? 0 : (usage.cacheWrite / 1_000_000) * pricing.cacheWritePerMTok;
	return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}

/**
 * The transport with `usage.cost` filled on each reply's response_end, from the prices of the model
 * that answered (`message.model`). A function prices each model separately; undefined leaves the cost
 * as the protocol reported it, zero ("unknown", D19-3). Everything else passes through.
 */
export function withPricing(
	transport: ChatTransport,
	pricing: ModelPricing | ((model: string) => ModelPricing | undefined),
): ChatTransport {
	const inner = transport as ProviderTransport;
	const priced = ((request) =>
		(async function* () {
			for await (const event of transport(request)) {
				if (event.type === "response_end") {
					const prices = typeof pricing === "function" ? pricing(event.message.model) : pricing;
					if (prices) event.message.usage.cost = computeUsageCost(event.message.usage, prices);
				}
				yield event;
			}
		})()) as ProviderTransport;
	priced.supportsHeaders = inner.supportsHeaders;
	priced.supportsProviderEvents = inner.supportsProviderEvents;
	if (transport.provider !== undefined) priced.provider = transport.provider;
	if (transport.api !== undefined) priced.api = transport.api;
	return priced;
}
