// Why a request failed, for switching models (P54c, yo-agent's provider fallback chain; Claude Code's
// --fallback-model): rate limited, overloaded, unreachable, refused for its key, out of credit.
//
// P70 moved the chain here from the kernel; P76 (D76) moved the chain on to @yophon/tau-ext-retry,
// which switches. What stays is the classification: a protocol's knowledge of its failures.
import { HttpError, TauError } from "@yophon/tau-kernel";

/** What a failure was, for deciding whether to switch. */
export type FallbackReason = "rate_limit" | "overloaded" | "network" | "auth" | "billing";

export const FALLBACK_REASONS: readonly FallbackReason[] = ["rate_limit", "overloaded", "network", "auth", "billing"];

/** Classify a failure: an HTTP status when there is one, else the message. Undefined: do not switch. */
export function fallbackReasonOf(failure: unknown): FallbackReason | undefined {
	const message = failure instanceof Error ? failure.message : typeof failure === "string" ? failure : "";
	if (failure instanceof HttpError) {
		if (failure.status === 401 || failure.status === 403) return "auth";
		if (failure.status === 402) return "billing";
		if (failure.status === 429) return BILLING.test(failure.bodyText) ? "billing" : "rate_limit";
		if (failure.status === 503 || failure.status === 529) return "overloaded";
		if (failure.status === 502 || failure.status === 504) return "network";
		return undefined;
	}
	if (failure instanceof TauError && (failure.code === "network_error" || failure.code === "timeout")) return "network";
	if (BILLING.test(message)) return "billing";
	if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[ _-]?api[ _-]?key|authentication/i.test(message)) return "auth";
	if (/\b(429)\b|rate[ _-]?limit|too many requests/i.test(message)) return "rate_limit";
	if (/\b(503|529)\b|overloaded|unavailable/i.test(message)) return "overloaded";
	if (/network|ECONNREFUSED|ECONNRESET|ENOTFOUND|fetch failed|timed? ?out/i.test(message)) return "network";
	return undefined;
}

const BILLING = /insufficient[ _-]?(balance|quota|credit|funds)|billing|payment required|\b402\b|quota exceeded/i;
