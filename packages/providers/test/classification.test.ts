// P76: the retry and overflow tables moved here from the kernel with retry.ts; their cases moved with
// them, assertions unchanged (packages/kernel/test/retry-and-actions.test.ts, p48.test.ts, and the
// backoff cap from run-slot.test.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AssistantMessage, emptyUsage } from "@yophon/tau-kernel";
import { fallbackReasonOf } from "../src/index.ts";
import { isContextOverflowError, isRetryableAssistantError, retryDelayMs } from "../src/shared/retry.ts";

const failed = (errorMessage: string): AssistantMessage => ({
	role: "assistant",
	content: [],
	api: "openai-completions",
	provider: "test",
	model: "test",
	usage: emptyUsage(),
	stopReason: "error",
	errorMessage,
	timestamp: 0,
});

test("retry classification mirrors pi: transient yes, quota/overflow no", () => {
	assert.equal(isRetryableAssistantError(failed("HTTP 429: too many requests")), true);
	assert.equal(isRetryableAssistantError(failed("Network request failed: socket hang up")), true);
	assert.equal(isRetryableAssistantError(failed("Response stream timed out: no data for 120000ms")), true);
	assert.equal(isRetryableAssistantError(failed("HTTP 402: insufficient_quota")), false);
	assert.equal(isRetryableAssistantError(failed("HTTP 400: maximum context length is 8192 tokens")), false);
	assert.equal(isContextOverflowError(failed("prompt is too long: 213462 tokens > 200000 maximum")), true);
	// 400 alone matches nothing retryable; unknown client errors stay final.
	assert.equal(isRetryableAssistantError(failed("HTTP 400: bad request shape")), false);
});

test("status codes match as codes, not digits inside ids or byte counts (pi 1.4, #11057)", () => {
	assert.equal(isRetryableAssistantError(failed("HTTP 503: upstream down")), true);
	assert.equal(isRetryableAssistantError(failed("Error 429 rate limited")), true);
	assert.equal(isRetryableAssistantError(failed("HTTP 400: invalid tool id call_5003abc")), false);
	assert.equal(isRetryableAssistantError(failed("HTTP 400: body is 15000 bytes, field x missing")), false);
});

test("gateway and transport failures added in pi 1.3/1.4 retry", () => {
	for (const text of [
		"The service is temporarily unavailable",
		"Unable to forward upstream request",
		"upstream request failed",
		"upstream_stream_read_error",
		"The stream was interrupted",
		"HTTP/2 stream failed",
		"request to https://auth.example/token failed, reason: ",
		"stream disconnected before completion: connection reset",
		"subscription_sharing_workplace_individual_usage_limit_exceeded",
	]) {
		const expected = !text.startsWith("subscription_sharing");
		assert.equal(isRetryableAssistantError(failed(text)), expected, text);
	}
});

test("HTTP 413 is a context overflow whatever the body says (pi 1.4)", () => {
	assert.equal(isContextOverflowError(failed("HTTP 413: Payload Too Large")), true);
	assert.equal(isContextOverflowError(failed("413 Request Entity Too Large")), true);
	assert.equal(isContextOverflowError(failed("Anthropic API error (413): request_too_large")), true);
	assert.equal(isContextOverflowError(failed("HTTP 400: 4130 bytes over the limit of the field")), false);
	assert.equal(isRetryableAssistantError(failed("HTTP 413: Payload Too Large")), false);
});

test("retry backoff is capped (pi maxAgentDelayMs, default 60s)", () => {
	assert.equal(retryDelayMs({ baseDelayMs: 2000 }, 1), 2000);
	assert.equal(retryDelayMs({ baseDelayMs: 2000 }, 3), 8000);
	assert.equal(retryDelayMs({ baseDelayMs: 2000 }, 30), 60_000);
	assert.equal(retryDelayMs({ baseDelayMs: 2000, maxAgentDelayMs: 5000 }, 3), 5000);
	assert.equal(retryDelayMs({ baseDelayMs: 2000 }, 2000), 60_000);
});

test("retries and model switches read one table: a transient failure has a reason, and the reverse", () => {
	for (const text of [
		"ECONNRESET",
		"read ECONNRESET",
		"connect ECONNREFUSED 127.0.0.1:443",
		"getaddrinfo ENOTFOUND api.example.com",
		"The network connection was lost.",
		"The model is unavailable",
		"HTTP 529: busy",
		"HTTP 500: upstream down",
		"socket hang up",
		"terminated",
		"Response stream timed out: no data for 120000ms",
		"upstream request failed",
		"Provider returned error",
		"rate_limit_exceeded",
	]) {
		assert.equal(isRetryableAssistantError(failed(text)), true, `retries: ${text}`);
		assert.notEqual(fallbackReasonOf(text), undefined, `switches: ${text}`);
	}
	for (const text of ["insufficient balance", "HTTP 402: pay first", "HTTP 429: Insufficient Balance"]) {
		assert.equal(isRetryableAssistantError(failed(text)), false, `no retry: ${text}`);
		assert.equal(fallbackReasonOf(text), "billing", text);
	}
	// A 4xx body that happens to say "network" or "unavailable" is still a refused request.
	for (const text of ["HTTP 400: unknown field network", "HTTP 404: this tool is unavailable for the model"]) {
		assert.equal(isRetryableAssistantError(failed(text)), false, text);
		assert.equal(fallbackReasonOf(text), undefined, text);
	}
});
