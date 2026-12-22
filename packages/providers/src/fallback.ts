// Why a request failed, for switching models (P54c, yo-agent's provider fallback chain; Claude Code's
// --fallback-model): rate limited, overloaded, unreachable, refused for its key, out of credit.
//
// P70 moved the chain here from the kernel; P76 (D76) moved the chain on to @yophon/tau-ext-retry,
// which switches. What stays is the classification: a protocol's knowledge of its failures.
import { HttpError, TauError } from "@yophon/tau-kernel";
import { BILLING_ERROR_PATTERN, TRANSIENT_ERROR_PATTERNS } from "./shared/retry.ts";

/**
 * What a failure was, for deciding whether to switch. "overloaded": the server failed or cannot serve
 * now (HTTP 500, 502, 503, 504, 520, 524, 529); "network": no usable response came at all.
 */
export type FallbackReason = "rate_limit" | "overloaded" | "network" | "auth" | "billing";

export const FALLBACK_REASONS: readonly FallbackReason[] = ["rate_limit", "overloaded", "network", "auth", "billing"];

/**
 * Classify a failure: by its HTTP status when there is one — an HttpError's, or the one a text starts
 * with ("HTTP 502: …", how an HttpError reads) — else by the text, with the table retries use
 * (shared/retry.ts). Undefined: do not switch.
 */
export function fallbackReasonOf(failure: unknown): FallbackReason | undefined {
	if (failure instanceof HttpError) return reasonOfStatus(failure.status, failure.bodyText);
	if (failure instanceof TauError && (failure.code === "network_error" || failure.code === "timeout")) return "network";
	const message = failure instanceof Error ? failure.message : typeof failure === "string" ? failure : "";
	const status = /^HTTP (\d{3})\b/.exec(message)?.[1];
	if (status !== undefined) return reasonOfStatus(Number(status), message);
	if (BILLING_ERROR_PATTERN.test(message) || /\b402\b/.test(message)) return "billing";
	if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid[ _-]?api[ _-]?key|authentication/i.test(message)) return "auth";
	return TRANSIENT_ERROR_PATTERNS.find(({ pattern }) => pattern.test(message))?.reason;
}

function reasonOfStatus(status: number, body: string): FallbackReason | undefined {
	if (status === 401 || status === 403) return "auth";
	if (status === 402) return "billing";
	if (status === 429) return BILLING_ERROR_PATTERN.test(body) ? "billing" : "rate_limit";
	return [500, 502, 503, 504, 520, 524, 529].includes(status) ? "overloaded" : undefined;
}
