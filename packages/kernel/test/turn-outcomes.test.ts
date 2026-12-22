// P78a: how a turn ends. A failed turn has one path whether the transport threw, answered with a
// response_end message whose stopReason is error/aborted, or ended without a final message: the same
// turn_end/before_settle outcome, the same cancellation, agent_settled.aborted even when the signal
// never fired. An abort leaves queued messages in their queues. The response_end message is final:
// the transport's iterator is closed right after it (and when the host stops early or a hook throws),
// and nothing it does on the way out replaces that message.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AbortHandle } from "../src/abort.ts";
import { Agent, type AgentEvent, type AgentOptions } from "../src/agent.ts";
import { HttpError, TauError } from "../src/errors.ts";
import { type Extension, ExtensionRegistry } from "../src/extensions.ts";
import { type AssistantMessage, emptyUsage, type StopReason } from "../src/messages.ts";
import type { ChatStreamEvent, ChatTransport, TransportRequest } from "../src/transport.ts";
import { pullResponse } from "../src/turn-stream.ts";
import { fakePlatform } from "./helpers.ts";

function reply(text: string, stopReason: StopReason = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: text === "" ? [] : [{ type: "text", text }],
		api: "x",
		provider: "x",
		model: "m",
		usage: emptyUsage(),
		stopReason,
		...(stopReason === "error" ? { errorMessage: "upstream broke" } : {}),
		timestamp: Date.now(),
	};
}

/** One request: `during` runs while the response streams, then the events go out or the error is thrown. */
interface Step {
	during?: () => Promise<unknown>;
	result: ChatStreamEvent[] | Error;
}

function scripted(steps: Step[], requests: TransportRequest[] = []): ChatTransport {
	let call = 0;
	return async function* (request) {
		requests.push(request);
		const step = steps[call++];
		if (!step) throw new Error(`transport ran out of steps (call ${call})`);
		await step.during?.();
		if (step.result instanceof Error) throw step.result;
		yield* step.result;
	};
}

const answer = (text: string, stopReason: StopReason = "stop"): ChatStreamEvent[] => [
	{ type: "response_end", message: reply(text, stopReason) },
];

async function agentWith(
	transport: ChatTransport,
	extensions: Extension[] = [],
	extra: Partial<AgentOptions> = {},
): Promise<Agent> {
	return new Agent({
		model: { id: "m" },
		transport,
		platform: { ...fakePlatform([]), sleep: async () => {} },
		extensions: await ExtensionRegistry.load(extensions),
		...extra,
	});
}

async function drain(run: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

/** How the run went, as extensions see it. */
function journal(log: string[]): Extension {
	return (api) => {
		api.on("agent_start", () => {
			log.push("agent_start");
		});
		api.on("turn_start", (event) => {
			log.push(`turn_start:${event.turnIndex}`);
		});
		api.on("turn_end", (event) => {
			log.push(`turn_end:${event.turnIndex}:${event.outcome}`);
			return undefined;
		});
		api.on("agent_end", () => {
			log.push("agent_end");
		});
		api.on("agent_before_settle", (event) => {
			log.push(`before_settle:${event.outcome}`);
			return undefined;
		});
		api.on("agent_settled", (event) => {
			log.push(`settled:${event.aborted}`);
		});
	};
}

/** An extension recording each turn_end's `failure`. */
function failuresInto(failures: unknown[]): Extension {
	return (api) => {
		api.on("turn_end", (event) => {
			failures.push(event.failure);
			return undefined;
		});
	};
}

const eventNames = (events: AgentEvent[]): string[] =>
	events.map((event) => (event.type === "agent_settled" ? `agent_settled:${event.aborted}` : event.type));

const contents = (messages: { content: unknown }[]): unknown[] => messages.map((message) => message.content);

describe("P78a a failed turn has one path", () => {
	it("a reply handed back as error ends like a thrown failure: same events, before_settle sees error, finishTurn ignored", async () => {
		const thrown = new HttpError(503, "busy");
		const failures: unknown[] = [];
		const run = async (result: Step["result"]) => {
			const log: string[] = [];
			const extensions = [journal(log), failuresInto(failures)];
			const agent = await agentWith(scripted([{ result }]), extensions, { finishTurn: () => ({ action: "end" }) });
			return { log, events: eventNames(await drain(agent.prompt("hi"))) };
		};
		const byThrow = await run(thrown);
		const byReply = await run(answer("", "error"));
		const expected = [
			"agent_start",
			"turn_start:0",
			"turn_end:0:error",
			"agent_end",
			"before_settle:error",
			"settled:false",
		];
		assert.deepEqual(byThrow.log, expected);
		assert.deepEqual(byReply.log, expected);
		assert.deepEqual(byReply.events, byThrow.events);
		assert.deepEqual(byThrow.events, ["assistant_message", "agent_end", "agent_settled:false"]);
		// The distinction stays: the thrown error as thrown, none for a reply.
		assert.equal(failures[0], thrown);
		assert.equal(failures[1], undefined);
	});

	it("messages queued during a failed turn wait for a continuation run, whichever way it failed", async () => {
		for (const failure of [() => new HttpError(503, "busy"), () => answer("", "error")]) {
			const log: string[] = [];
			const requests: TransportRequest[] = [];
			let agent!: Agent;
			const failed: Step = { during: () => agent.steer("also this"), result: failure() };
			agent = await agentWith(scripted([failed, { result: answer("ok") }], requests), [journal(log)]);
			await drain(agent.prompt("hi"));
			assert.deepEqual(log, [
				"agent_start",
				"turn_start:0",
				"turn_end:0:error",
				"agent_end",
				"agent_start",
				"turn_start:1",
				"turn_end:1:completed",
				"agent_end",
				"before_settle:completed",
				"settled:false",
			]);
			assert.equal(requests.length, 2);
			assert.match(JSON.stringify(requests[1]?.messages), /also this/);
		}
	});

	it("an aborted turn the signal never saw ends the run as aborted and leaves the queues as they were", async () => {
		const cases: [string, () => Step["result"]][] = [
			["thrown", () => new TauError("aborted", "Request aborted by the provider")],
			["answered", () => answer("half", "aborted")],
		];
		for (const [name, failure] of cases) {
			const log: string[] = [];
			const requests: TransportRequest[] = [];
			let agent!: Agent;
			const queueBoth = async (): Promise<void> => {
				await agent.steer("steer me");
				await agent.followUp("follow me");
			};
			const steps: Step[] = [{ during: queueBoth, result: failure() }, { result: answer("never") }];
			agent = await agentWith(scripted(steps, requests), [journal(log)]);
			const events = await drain(agent.prompt("go"));
			assert.equal(requests.length, 1, `${name}: no request after an aborted turn`);
			assert.deepEqual(log, ["agent_start", "turn_start:0", "turn_end:0:aborted", "agent_end", "settled:true"], name);
			assert.deepEqual(events.at(-1), { type: "agent_settled", aborted: true }, name);
			assert.equal((agent.messages.at(-1) as AssistantMessage).stopReason, "aborted", name);
			const queued = agent.clearQueue();
			assert.deepEqual(contents(queued.steering), ["steer me"], name);
			assert.deepEqual(contents(queued.followUp), ["follow me"], name);
		}
	});

	it("a reply handed back as error runs again without counting against the turn budget", async () => {
		const turns: number[] = [];
		const requests: TransportRequest[] = [];
		const retryOnce: Extension = (api) => {
			api.on("turn_start", (event) => {
				turns.push(event.turnIndex);
			});
			api.on("turn_end", async (event, ctx) => {
				if (event.outcome !== "error") return undefined;
				await ctx.appendContextEdit?.(event.messageEntryId, null);
				return { continue: true };
			});
		};
		const transport = scripted([{ result: answer("", "error") }, { result: answer("second try") }], requests);
		const agent = await agentWith(transport, [retryOnce], { maxTurnsPerPrompt: 1 });
		await drain(agent.prompt("hi"));
		assert.deepEqual(turns, [0, 0], "the same turn again, within a one-turn budget");
		assert.equal(requests.length, 2);
		assert.equal((agent.messages.at(-1) as AssistantMessage).stopReason, "stop");
	});

	it("a stream that ends without a final message is a failed turn, not a throw", async () => {
		const failures: unknown[] = [];
		const transport = scripted([{ result: [{ type: "text_delta", delta: "partial" }] }]);
		const agent = await agentWith(transport, [failuresInto(failures)]);
		const events = await drain(agent.prompt("hi"));
		const last = agent.messages.at(-1) as AssistantMessage;
		assert.equal(last.stopReason, "error");
		assert.equal(last.errorMessage, "Stream ended without a final message");
		assert.deepEqual(last.content, [{ type: "text", text: "partial" }]);
		const failure = failures[0];
		assert.ok(failure instanceof TauError && failure.code === "stream_error");
		assert.deepEqual(eventNames(events).slice(-2), ["agent_end", "agent_settled:false"]);
	});
});

describe("P78a an abort leaves queued messages in their queues", () => {
	const abortAt = (event: "turn_start" | "turn_end", turnIndex = 0): Extension => {
		return (api) => {
			if (event === "turn_start") {
				api.on("turn_start", (started, ctx) => {
					if (started.turnIndex === turnIndex) ctx.abort?.();
				});
			} else {
				api.on("turn_end", (ended, ctx) => {
					if (ended.turnIndex === turnIndex) ctx.abort?.();
					return undefined;
				});
			}
		};
	};

	it("follow-ups stay in the follow-up queue when the run was aborted before it would stop", async () => {
		const requests: TransportRequest[] = [];
		let agent!: Agent;
		const step: Step = { during: () => agent.followUp("later"), result: answer("one") };
		agent = await agentWith(scripted([step], requests), [abortAt("turn_end")]);
		const events = await drain(agent.prompt("go"));
		assert.equal(requests.length, 1);
		assert.deepEqual(events.at(-1), { type: "agent_settled", aborted: true });
		const queued = agent.clearQueue();
		assert.deepEqual(contents(queued.steering), []);
		assert.deepEqual(contents(queued.followUp), ["later"]);
	});

	it("follow-ups polled for the next turn go back to the follow-up queue when turn_start aborts", async () => {
		const requests: TransportRequest[] = [];
		let agent!: Agent;
		const step: Step = { during: () => agent.followUp("later"), result: answer("one") };
		agent = await agentWith(scripted([step], requests), [abortAt("turn_start", 1)]);
		await drain(agent.prompt("go"));
		assert.equal(requests.length, 1);
		assert.doesNotMatch(JSON.stringify(agent.messages), /later/);
		const queued = agent.clearQueue();
		assert.deepEqual(contents(queued.steering), []);
		assert.deepEqual(contents(queued.followUp), ["later"]);
	});

	it("the hidden continue-after-length request never reaches the user's queue", async () => {
		const requests: TransportRequest[] = [];
		const transport = scripted([{ result: answer("cut off", "length") }], requests);
		const agent = await agentWith(transport, [abortAt("turn_end")], { continueAfterLength: 1 });
		await drain(agent.prompt("go"));
		assert.equal(requests.length, 1);
		const queued = agent.clearQueue();
		assert.deepEqual([...queued.steering, ...queued.followUp], []);
	});

	it("an abort in turn_start returns the polled steering to its queue instead of committing it", async () => {
		const requests: TransportRequest[] = [];
		let agent!: Agent;
		const step: Step = { during: () => agent.steer("steered while answering"), result: answer("one") };
		agent = await agentWith(scripted([step], requests), [abortAt("turn_start", 1)]);
		await drain(agent.prompt("go"));
		assert.equal(requests.length, 1);
		assert.doesNotMatch(JSON.stringify(agent.messages), /steered while answering/);
		assert.deepEqual(contents(agent.clearQueue().steering), ["steered while answering"]);
	});

	it("max_turns leaves the polled steering in its queue", async () => {
		let agent!: Agent;
		const step: Step = { during: () => agent.steer("still queued"), result: answer("one") };
		agent = await agentWith(scripted([step]), [], { maxTurnsPerPrompt: 1 });
		await assert.rejects(
			drain(agent.prompt("go")),
			(error: unknown) => error instanceof TauError && error.code === "max_turns",
		);
		assert.deepEqual(contents(agent.clearQueue().steering), ["still queued"]);
	});
});

/** A hand-written stream: `items` in order, then `after()`; writes down every call the agent makes. */
function recordingStream(
	items: ChatStreamEvent[],
	calls: string[],
	options: { after?: () => Promise<IteratorResult<ChatStreamEvent>>; onReturn?: () => Promise<void> } = {},
): ChatTransport {
	return (() => {
		let index = 0;
		const iterator = {
			next: async (): Promise<IteratorResult<ChatStreamEvent>> => {
				calls.push("next");
				if (index < items.length) return { done: false, value: items[index++] as ChatStreamEvent };
				return options.after ? options.after() : { done: true, value: undefined };
			},
			return: async (): Promise<IteratorResult<ChatStreamEvent>> => {
				calls.push("return");
				await options.onReturn?.();
				return { done: true, value: undefined };
			},
			[Symbol.asyncIterator](): AsyncIterator<ChatStreamEvent> {
				return iterator;
			},
		};
		return iterator as unknown as AsyncGenerator<ChatStreamEvent>;
	}) as ChatTransport;
}

const delta = (text: string): ChatStreamEvent => ({ type: "text_delta", delta: text });

describe("P78a response_end is final; the transport is closed", () => {
	it("after response_end nothing more is pulled, return() closes the stream, and its rejection changes nothing", async () => {
		const calls: string[] = [];
		const transport = recordingStream([delta("hi"), ...answer("hi")], calls, {
			after: () => Promise.reject(new TauError("stream_error", "pulled after the end")),
			onReturn: () => Promise.reject(new Error("cleanup broke")),
		});
		const agent = await agentWith(transport);
		const events = await drain(agent.prompt("go"));
		assert.deepEqual(calls, ["next", "next", "return"]);
		const last = agent.messages.at(-1) as AssistantMessage;
		assert.equal(last.stopReason, "stop");
		assert.deepEqual(last.content, [{ type: "text", text: "hi" }]);
		assert.equal(last.errorMessage, undefined);
		assert.deepEqual(eventNames(events), ["text_delta", "assistant_message", "agent_end", "agent_settled:false"]);
	});

	it("a generator transport is closed at its final message: code after that yield never runs, its finally does", async () => {
		let afterFinal = false;
		let closed = false;
		const transport: ChatTransport = async function* () {
			try {
				yield* answer("done");
				afterFinal = true;
				yield delta("AFTER-END");
			} finally {
				closed = true;
			}
		};
		const agent = await agentWith(transport);
		const events = await drain(agent.prompt("go"));
		assert.equal(afterFinal, false);
		assert.equal(closed, true);
		assert.ok(!events.some((event) => event.type === "text_delta"));
		assert.equal((agent.messages.at(-1) as AssistantMessage).stopReason, "stop");
	});

	it("a host that stops iterating mid-stream closes the transport", async () => {
		const calls: string[] = [];
		const agent = await agentWith(recordingStream([delta("a"), delta("b"), ...answer("ab")], calls));
		for await (const event of agent.prompt("go")) {
			if (event.type === "text_delta") break;
		}
		assert.deepEqual(calls, ["next", "return"]);
		assert.equal(agent.isIdle, true);
	});

	it("a hook that throws while a response streams closes the transport; its error, not the cleanup's, comes out", async () => {
		// P117: the registry isolates message_update handlers (next test), so what can still throw here
		// is the hook port of a host's own composition (pullResponse is ./compose's).
		const calls: string[] = [];
		const transport = recordingStream([delta("a"), ...answer("a")], calls, {
			onReturn: () => Promise.reject(new Error("cleanup broke")),
		});
		const host = {
			extensions: {
				notifyMessageUpdate: async () => {
					throw new Error("hook broke");
				},
			},
		};
		const { signal } = new AbortHandle();
		const pull = pullResponse(
			host,
			transport({ messages: [] }),
			reply("", "pending"),
			{ messages: [] },
			Date.now(),
			signal,
		);
		await assert.rejects(drain(pull), /hook broke/);
		assert.deepEqual(calls, ["next", "return"]);
	});

	it("a message_update handler that throws does not stop the stream: it is reported and the reply completes (P117)", async () => {
		const calls: string[] = [];
		const transport = recordingStream([delta("a"), ...answer("a")], calls);
		const throwing: Extension = (api) => {
			api.on("message_update", () => {
				throw new Error("hook broke");
			});
		};
		const registry = await ExtensionRegistry.load([throwing]);
		const agent = await agentWith(transport, [], { extensions: registry });
		const events = await drain(agent.prompt("go"));
		assert.deepEqual(calls, ["next", "next", "return"]);
		assert.deepEqual(eventNames(events), ["text_delta", "assistant_message", "agent_end", "agent_settled:false"]);
		assert.equal((agent.messages.at(-1) as AssistantMessage).stopReason, "stop");
		assert.deepEqual(
			registry.unhandledErrors.map(({ event, error }) => `${event}: ${error.message}`),
			["message_update: hook broke"],
		);
		assert.equal(agent.isIdle, true);
	});
});
