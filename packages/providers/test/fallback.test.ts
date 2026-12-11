// P54c's failure classification (moved from packages/kernel/test/p54.test.ts with fallback.ts, P70). The
// chain's cases moved on with the chain to @yophon/tau-ext-retry (test/fallback.test.ts there, P76).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError, TauError } from "@yophon/tau-kernel";
import { fallbackReasonOf } from "../src/index.ts";

describe("P54c model fallback", () => {
	it("classifies failures by status, then by message", () => {
		assert.equal(fallbackReasonOf(new HttpError(429, "slow down")), "rate_limit");
		assert.equal(fallbackReasonOf(new HttpError(429, '{"error":"insufficient_quota"}')), "billing");
		assert.equal(fallbackReasonOf(new HttpError(401, "bad key")), "auth");
		assert.equal(fallbackReasonOf(new HttpError(529, "overloaded")), "overloaded");
		assert.equal(fallbackReasonOf(new HttpError(400, "bad request")), undefined);
		assert.equal(fallbackReasonOf(new TauError("network_error", "connection refused")), "network");
		assert.equal(fallbackReasonOf("HTTP 503: Service Unavailable"), "overloaded");
		assert.equal(fallbackReasonOf("Insufficient Balance"), "billing");
		assert.equal(fallbackReasonOf("the model refused"), undefined);
	});
});
