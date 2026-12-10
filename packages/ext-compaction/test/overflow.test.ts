// Overflow recovery (P40d, pi _checkCompaction; P74: ext-compaction's turn_end handler, it was the
// kernel's until P73): the failed attempt leaves the context, the context is compacted, the turn
// runs again once; a second overflow in a row ends the run with pi's message.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Extension, PlatformResponse } from "@yophon/tau-kernel";
import { fakePlatform, makeSseResponse, textTurn } from "../../kernel/test/helpers.ts";
import { type AnyEvent, compactingAgent, drain } from "./agents.ts";

/** Replies in order to the conversation; a summary request (it sets max_tokens) gets a summary. */
function routed(replies: PlatformResponse[], requests: unknown[] = []) {
	const queue = [...replies];
	const respond = (init?: { body?: string }): PlatformResponse => {
		const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
		if (body.max_tokens !== undefined) return makeSseResponse(textTurn("SUMMARY of what happened"));
		const next = queue.shift();
		if (!next) throw new Error("no reply left");
		return next;
	};
	return fakePlatform(
		Array.from({ length: 20 }, () => respond),
		requests,
	);
}

const overflowResponse = (): PlatformResponse => ({
	ok: false,
	status: 400,
	text: async () => JSON.stringify({ error: { message: "prompt is too long: 300000 tokens > 200000 maximum" } }),
	body: null,
});

describe("P40d: overflow recovery (pi)", () => {
	it("compacts with reason overflow and runs the turn again", async () => {
		const compactions: Array<{ reason: string; willRetry: boolean }> = [];
		const requests: unknown[] = [];
		const { agent, events: log } = await compactingAgent({
			config: { baseUrl: "https://fake.test/v1", model: "m" },
			platform: routed(
				[makeSseResponse(textTurn("first answer")), overflowResponse(), makeSseResponse(textTurn("second answer"))],
				requests,
			),
			compaction: { settings: { keepRecentTokens: 1 } },
			after: [
				(api) => {
					api.on("session_before_compact", (event) => {
						compactions.push({ reason: event.reason, willRetry: event.willRetry });
					});
					api.on("session_compact", (event) => {
						compactions.push({ reason: `done:${event.reason}`, willRetry: event.willRetry });
					});
				},
			],
		});
		await drain(agent.prompt("first question"), log);
		const events = await drain(agent.prompt("second question"), log);
		assert.deepEqual(compactions, [
			{ reason: "overflow", willRetry: true },
			{ reason: "done:overflow", willRetry: true },
		]);
		assert.ok(events.some((event) => event.type === "compaction"));
		const last = agent.messages.at(-1);
		assert.equal(last?.role, "assistant");
		assert.match(JSON.stringify(last), /second answer/);
		// The failed attempt left the context: the retried request carries no error message.
		assert.doesNotMatch(JSON.stringify(requests.at(-1)), /prompt is too long/);
		assert.ok(
			requests.some((request) => (request as Record<string, unknown>).max_tokens !== undefined),
			"a summary request",
		);
	});

	it("a second overflow in a row ends with pi's message instead of trying again", async () => {
		const failures: Array<{ reason: string; errorMessage?: string; willRetry: boolean }> = [];
		const { agent, events: log } = await compactingAgent({
			config: { baseUrl: "https://fake.test/v1", model: "m" },
			platform: routed([makeSseResponse(textTurn("first answer")), overflowResponse(), overflowResponse()]),
			compaction: { settings: { keepRecentTokens: 1 } },
			after: [
				(api) => {
					api.on("session_compact_failed", (event) => {
						failures.push({
							reason: event.reason,
							willRetry: event.willRetry,
							...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
						});
					});
				},
			],
		});
		await drain(agent.prompt("first question"), log);
		const events = await drain(agent.prompt("second question"), log);
		assert.deepEqual(failures, [
			{
				reason: "overflow",
				willRetry: false,
				errorMessage:
					"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
			},
		]);
		const failed = events.find((event) => event.type === "compaction_failed");
		assert.ok(failed?.type === "compaction_failed" && failed.reason === "overflow");
		assert.equal(agent.messages.at(-1)?.role, "assistant");
		assert.match(JSON.stringify(agent.messages.at(-1)), /prompt is too long/);
	});
});

describe("P74: overflow recovery from outside the kernel", () => {
	it("reports its outcome when the turn is over: after every turn_end handler, before the next turn", async () => {
		const marks: Extension = (api) => {
			api.on("turn_end", (event) => {
				log.push({ type: "mark", at: `turn_end:${event.outcome}` } as unknown as AnyEvent);
			});
			api.on("turn_start", () => {
				log.push({ type: "mark", at: "turn_start" } as unknown as AnyEvent);
			});
		};
		const { agent, events: log } = await compactingAgent({
			config: { baseUrl: "https://fake.test/v1", model: "m" },
			platform: routed([
				makeSseResponse(textTurn("first answer")),
				overflowResponse(),
				makeSseResponse(textTurn("second answer")),
			]),
			compaction: { settings: { keepRecentTokens: 1 } },
			after: [marks],
		});
		await drain(agent.prompt("first question"), log);
		const run = await drain(agent.prompt("second question"), log);
		const order = run
			.map((event) => ("at" in event ? (event as unknown as { at: string }).at : event.type))
			.filter((type) =>
				["turn_start", "turn_end:error", "turn_end:completed", "compaction", "agent_end"].includes(type),
			);
		assert.deepEqual(order, [
			"turn_start",
			"turn_end:error",
			"compaction",
			"turn_start",
			"turn_end:completed",
			"agent_end",
		]);
	});

	it("a second overflow reports compaction_failed before agent_end", async () => {
		const { agent, events: log } = await compactingAgent({
			config: { baseUrl: "https://fake.test/v1", model: "m" },
			platform: routed([makeSseResponse(textTurn("first answer")), overflowResponse(), overflowResponse()]),
			compaction: { settings: { keepRecentTokens: 1 } },
		});
		await drain(agent.prompt("first question"), log);
		const types = (await drain(agent.prompt("second question"), log)).map((event) => event.type);
		assert.ok(types.indexOf("compaction") < types.indexOf("compaction_failed"));
		assert.ok(types.indexOf("compaction_failed") < types.indexOf("agent_end"));
	});

	it("an abort during the overflow's compaction ends the run as aborted, without a second request", async () => {
		const requests: unknown[] = [];
		const stopper: Extension = (api) => {
			api.on("session_before_compact", (_event, ctx) => {
				ctx.abort?.();
			});
		};
		const { agent, events: log } = await compactingAgent({
			config: { baseUrl: "https://fake.test/v1", model: "m" },
			platform: routed([makeSseResponse(textTurn("first answer")), overflowResponse()], requests),
			compaction: { settings: { keepRecentTokens: 1 } },
			after: [stopper],
		});
		await drain(agent.prompt("first question"), log);
		const run = await drain(agent.prompt("second question"), log);
		assert.equal(requests.length, 2, "the first answer and the overflowing request only");
		assert.ok(run.some((event) => event.type === "compaction_failed" && event.aborted));
		assert.ok(run.some((event) => event.type === "agent_settled" && event.aborted));
	});
});
