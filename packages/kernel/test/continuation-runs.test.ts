import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, type AgentOptions } from "../src/agent.ts";
import { TauError } from "../src/errors.ts";
import { type Extension, ExtensionRegistry } from "../src/extensions.ts";
import { emptyUsage } from "../src/messages.ts";
import { fakePlatform } from "./helpers.ts";

type Result = "throw" | "error" | "stop" | "aborted" | "length";

async function scenario(
	onRequest: (agent: Agent, number: number) => Promise<Result>,
	extensions: Extension[] = [],
	options: Partial<AgentOptions> = {},
) {
	const requests: string[][] = [];
	const agent: Agent = new Agent({
		model: { id: "m" },
		platform: fakePlatform([]),
		extensions: await ExtensionRegistry.load(extensions),
		maxTurnsPerPrompt: 4,
		...options,
		transport: async function* ({ messages }) {
			requests.push(messages.flatMap((m) => (m.role === "user" || m.role === "custom" ? [String(m.content)] : [])));
			const result = await onRequest(agent, requests.length);
			if (result === "throw") throw new TauError("stream_error", "offline");
			yield {
				type: "response_end",
				message: {
					role: "assistant",
					api: "x",
					provider: "x",
					model: "m",
					timestamp: Date.now(),
					usage: emptyUsage(),
					content: [],
					stopReason: result,
				},
			};
		},
	});
	const run = async () => {
		const delivered: unknown[] = [];
		for await (const event of agent.prompt("A")) {
			if (event.type === "user_message") delivered.push(event.message.content);
		}
		return delivered;
	};
	return { agent, requests, run };
}

describe("P81 continuation runs", () => {
	it("answers a before-settle draft before a separate follow-up", async () => {
		let asked = false;
		const { requests, run } = await scenario(
			async () => "stop",
			[
				(api) => {
					api.on("agent_before_settle", () => {
						if (asked) return undefined;
						asked = true;
						api.sendMessage({ customType: "next", content: "B" }, { deliverAs: "followUp" });
						return { entries: [{ type: "custom_message", customType: "check", content: "check" }], continue: true };
					});
				},
			],
		);
		await run();
		assert.deepEqual(requests, [["A"], ["A", "check"], ["A", "check", "B"]]);
	});

	it("restores extension messages even when they share the synthetic continuation's name", async () => {
		const { agent, run } = await scenario(
			async () => "stop",
			[
				(api) => {
					api.on("agent_end", () => {
						api.sendMessage({ customType: "continue_after_length", content: "extension" }, { deliverAs: "followUp" });
					});
				},
			],
			{ maxTurnsPerPrompt: 1 },
		);
		await assert.rejects(run(), { code: "max_turns" });
		// One per agent_end: the first run's, and (P122) the second run's, which max_turns ended.
		assert.deepEqual(
			agent.clearQueue().followUp.map((m) => m.content),
			["extension", "extension"],
		);
	});

	it("delivers one follow-up at a time across consecutive errors", async () => {
		const { requests, run } = await scenario(async (a, n) => {
			if (n === 1) {
				await a.followUp("B");
				await a.followUp("C");
			}
			return "error";
		});
		assert.deepEqual(await run(), ["B", "C"]);
		assert.deepEqual(requests, [["A"], ["A", "B"], ["A", "B", "C"]]);
	});
	for (const failure of ["error", "throw"] as const) {
		it(`answers B on the very next request after ${failure}, even when both requests fail`, async () => {
			const { agent, requests, run } = await scenario(
				async (a, n) => {
					if (n === 1) await a.followUp("B");
					return failure;
				},
				[],
				{ maxTurnsPerPrompt: 2 },
			);
			assert.deepEqual(await run(), ["B"]);
			assert.deepEqual(requests, [["A"], ["A", "B"]]);
			assert.equal(agent.hasQueuedMessages(), false);
		});
	}

	for (const boundary of ["agent_end", "agent_before_settle"] as const) {
		it(`delivers a follow-up from ${boundary} without an empty request`, async () => {
			let sent = false;
			const { requests, run } = await scenario(
				async () => "stop",
				[
					(api) => {
						api.on(boundary, () => {
							if (!sent) {
								sent = true;
								api.sendMessage({ customType: "next", content: "B" }, { deliverAs: "followUp" });
							}
							return undefined;
						});
					},
				],
			);
			assert.deepEqual(await run(), ["B"]);
			assert.deepEqual(requests, [["A"], ["A", "B"]]);
		});
	}

	it("keeps the initial request separate and prioritizes steering on the next run", async () => {
		const { agent, requests, run } = await scenario(
			async (a, n) => {
				if (n !== 1) return "stop";
				await a.followUp("C");
				await a.steer("S");
				return "error";
			},
			[
				(api) => {
					const off = api.on("agent_start", async () => {
						off();
						await agent.followUp("B");
					});
				},
			],
			{ followUpMode: "all" },
		);
		assert.deepEqual(await run(), ["S", "B", "C"]);
		assert.deepEqual(requests, [["A"], ["A", "S"], ["A", "S", "B", "C"]]);
	});

	it("does not spend a request when agent_start withdraws the only reason to continue", async () => {
		let starts = 0;
		const { agent, requests, run } = await scenario(
			async (a, n) => {
				if (n === 1) await a.followUp("B");
				return "error";
			},
			[
				(api) => {
					api.on("agent_start", () => {
						if (++starts === 2) agent.clearFollowUpQueue();
					});
				},
			],
		);
		assert.deepEqual(await run(), []);
		assert.deepEqual(requests, [["A"]]);
	});

	it("leaves B queued when the shared turn budget is exhausted", async () => {
		const { agent, requests, run } = await scenario(
			async (a) => {
				await a.followUp("B");
				return "error";
			},
			[],
			{ maxTurnsPerPrompt: 1 },
		);
		await assert.rejects(run(), { code: "max_turns" });
		assert.deepEqual(requests, [["A"]]);
		assert.deepEqual(
			agent.clearQueue().followUp.map((m) => m.content),
			["B"],
		);
	});

	// P117: turn_start is a notification and no longer interrupts a run; a message_end handler (a
	// transform, whose failure still leaves prompt()) that throws for the first queued message does.
	for (const interruption of ["stop reading", "abort", "throw in message_end"] as const) {
		it(`restores only undelivered messages to the original queue on ${interruption}`, async () => {
			const { agent, requests } = await scenario(
				async (a, n) => {
					if (n === 1) {
						await a.followUp("B");
						await a.followUp("C");
					}
					return "stop";
				},
				[
					(api) => {
						api.on("message_end", ({ message }) => {
							if (interruption !== "throw in message_end") return;
							if (message.role === "user" && message.content === "B") throw new Error("hook failed");
						});
					},
				],
				{ followUpMode: "all" },
			);
			const consume = async () => {
				for await (const event of agent.prompt("A")) {
					if (event.type !== "user_message") continue;
					if (interruption === "stop reading") break;
					agent.abort();
				}
			};
			const threw = interruption === "throw in message_end";
			if (threw) await assert.rejects(consume(), /hook failed/);
			else await consume();
			const queued = agent.clearQueue();
			assert.deepEqual(requests, [["A"]]);
			assert.deepEqual(queued.steering, []);
			assert.deepEqual(
				queued.followUp.map((m) => m.content),
				threw ? ["B", "C"] : ["C"],
			);
			assert.deepEqual(
				agent.messages.filter((m) => m.role === "user").map((m) => m.content),
				threw ? ["A"] : ["A", "B"],
			);
		});
	}
});

it("P127: a resume that only the queue gives a reason for sends the queued message first", async () => {
	const ends: string[] = [];
	let stop = true;
	const { agent, run } = await scenario(
		async (agent, number) => {
			ends.push(agent.messages.at(-1)?.role ?? "");
			if (number === 1) await agent.followUp("later");
			return "stop";
		},
		[
			(api) => {
				// Cancelled once the reply is whole: the run ends before it takes the follow-up.
				api.on("turn_end", (_event, ctx) => {
					if (stop) ctx.abort?.();
				});
			},
		],
	);
	await run();
	stop = false;
	assert.equal(agent.messages.at(-1)?.role, "assistant");
	for await (const _event of agent.resume()) {
		// drained
	}
	assert.deepEqual(ends, ["user", "user"], "one request, which ends with what was queued");
});
