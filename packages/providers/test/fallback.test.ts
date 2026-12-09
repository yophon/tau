// P54c's failure classification (moved from packages/kernel/test/p54.test.ts with fallback.ts, P70) and
// the router factory: a run without routes keeps its primary transport, and each run gets its own chain.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ChatTransport, HttpError, TauError } from "@yophon/tau-kernel";
import { createFallback, fallbackReasonOf } from "../src/index.ts";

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

describe("P70 createFallback", () => {
	const answer: ChatTransport = async function* () {
		yield { type: "text_delta", delta: "x" };
	};
	answer.provider = "p";
	answer.api = "a";

	it("without routes, the run keeps its primary transport and never falls back", () => {
		const router = createFallback({ routes: [] })({ transport: answer, model: "m", label: "p/m" });
		assert.equal(router.transport, answer);
		assert.equal(router.fallBack(new HttpError(503, "busy")), false);
	});

	it("each run gets a fresh chain that keeps the primary's labels", () => {
		const spare: ChatTransport = async function* () {
			yield { type: "text_delta", delta: "y" };
		};
		const make = createFallback({ routes: [{ transport: spare, model: "s", label: "q/s" }] });
		const first = make({ transport: answer, model: "m", label: "p/m" });
		assert.equal(first.transport.provider, "p");
		assert.equal(first.transport.api, "a");
		assert.equal(first.fallBack(new HttpError(503, "busy")), true);
		assert.equal(first.fallBack(new HttpError(503, "busy")), false, "no third route");
		const second = make({ transport: answer, model: "m", label: "p/m" });
		assert.equal(second.fallBack(new HttpError(503, "busy")), true, "a new run starts on the primary again");
	});
});
