// P124: a run that ends badly, or a host that throws where it is called back, leaves the agent usable,
// loses nothing silently and says what went wrong.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	AbortHandle,
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentOptions,
	type Extension,
	type ExtensionHostActions,
	ExtensionRegistry,
	messageText,
	type TauAbortSignal,
	type TauError,
	type Tool,
	textResult,
	toolCallsOf,
} from "../src/index.ts";
import { type ScriptedReply, scriptedTransport } from "../src/testing.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const probe: Tool = {
	name: "probe",
	description: "",
	parameters: { type: "object", properties: {} },
	execute: async () => textResult("ok"),
};

async function setup(
	replies: ScriptedReply[],
	extensions: Extension[],
	options: Partial<AgentOptions> = {},
	host: ExtensionHostActions = {},
) {
	const errors: string[] = [];
	const settled: string[] = [];
	const registry = await ExtensionRegistry.load(
		[
			...extensions,
			(api) =>
				void api.on("agent_settled", (event) => void settled.push(`${event.aborted} ${event.error?.message ?? "-"}`)),
		],
		{ strict: true },
	);
	registry.setErrorSink(({ event, error }) => void errors.push(`${event}: ${error.message}`));
	const transport = scriptedTransport(replies);
	const agent = new Agent({ model: { id: "m" }, transport, tools: [probe], extensions: registry, ...options });
	registry.attachHostActions(host);
	return { agent, registry, transport, errors, settled };
}

async function collect(run: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

const shape = (messages: readonly AgentMessage[]) =>
	messages.map((message) =>
		message.role === "assistant" && toolCallsOf(message).length > 0
			? "assistant:calls"
			: message.role === "system"
				? "system"
				: `${message.role}:${messageText(message)}`,
	);

/** A signal of the host's own that throws from one of its methods. */
function brokenSignal(method: "addEventListener" | "removeEventListener"): TauAbortSignal {
	const { signal } = new AbortHandle();
	return {
		aborted: false,
		reason: undefined,
		addEventListener: signal.addEventListener,
		removeEventListener: signal.removeEventListener,
		[method]: () => {
			throw new Error(`${method} failed`);
		},
	};
}

describe("the host's cancel signal throws", () => {
	it("when the run lets go of it: the run ended normally, and the failure is reported (#53)", async () => {
		const { agent, errors, settled } = await setup(["hello", "again"], []);
		const events = await collect(agent.prompt("hi", brokenSignal("removeEventListener")));
		assert.equal(events.at(-1)?.type, "agent_settled");
		assert.deepEqual(settled, ["false -"]);
		assert.deepEqual(errors, ["abort: removeEventListener failed"]);
		assert.equal(agent.isIdle, true);
		await collect(agent.prompt("next"));
	});

	it("when the run listens to it: this call fails, the agent stays usable", async () => {
		const { agent } = await setup(["hello"], []);
		await assert.rejects(collect(agent.prompt("hi", brokenSignal("addEventListener"))), /addEventListener failed/);
		assert.equal(agent.isIdle, true);
		await assert.rejects(
			agent.moveLeaf(() => undefined, { signal: brokenSignal("addEventListener") }),
			/addEventListener failed/,
		);
		await collect(agent.prompt("next"));
	});
});

describe("AbortHandle", () => {
	it("lets go of every upstream signal, and passes on what each threw", () => {
		const errors: string[] = [];
		const handle = new AbortHandle((error) => void errors.push((error as Error).message));
		const last = new AbortHandle();
		handle.follow(brokenSignal("removeEventListener"));
		handle.follow(last.signal);
		handle.unfollow();
		last.abort();
		assert.equal(handle.isAborted, false);
		assert.deepEqual(errors, ["removeEventListener failed"]);
	});

	it("a listener that throws stops nothing and reaches the error exit (#54)", async () => {
		const { agent, errors } = await setup([{ toolCalls: [{ name: "wait" }] }], [], {
			tools: [
				{
					...probe,
					name: "wait",
					execute: (_args, signal) =>
						new Promise((resolve) => {
							signal?.addEventListener("abort", () => {
								throw new Error("cleanup failed");
							});
							signal?.addEventListener("abort", () => resolve(textResult("stopped")));
							agent.abort();
						}),
				},
			],
		});
		await collect(agent.prompt("go"));
		assert.deepEqual(errors, ["abort: cleanup failed"]);
	});
});

describe("messages sent before the loop runs", () => {
	for (const event of ["before_agent_start", "agent_start", "input"] as const) {
		it(`${event}: a slow message handler does not push them past the first request`, async () => {
			const { agent, transport } = await setup(
				[{ toolCalls: [{ name: "probe" }] }, "done"],
				[
					(api) => {
						api.on(event, () => {
							api.sendMessage({ customType: "note", content: "NOTE" });
							return undefined;
						});
						api.on("message_end", async (end) => {
							if (end.message.role === "custom") await sleep(20);
							return undefined;
						});
					},
				],
			);
			await collect(agent.prompt("hi"));
			assert.ok(shape(transport.requests[0]?.messages ?? []).includes("custom:NOTE"));
			const roles = agent.messages.map((message) => message.role);
			assert.equal(roles.indexOf("toolResult"), roles.indexOf("assistant") + 1);
		});

		it(`${event}: triggerTurn starts no second run, this one answers`, async () => {
			let resumed = 0;
			const { agent, transport } = await setup(
				["answer"],
				[
					(api) =>
						void api.on(event, () => {
							api.sendMessage({ customType: "note", content: "NOTE" }, { triggerTurn: true });
							return undefined;
						}),
				],
				{},
				{ resumeTurn: () => void resumed++ },
			);
			await collect(agent.prompt("hi"));
			assert.equal(resumed, 0);
			assert.ok(shape(transport.requests[0]?.messages ?? []).includes("custom:NOTE"));
		});
	}

	it("triggerTurn from an input handler that takes the input over starts a run once the agent is idle", async () => {
		const idle: boolean[] = [];
		const { agent } = await setup(
			[],
			[
				(api) =>
					void api.on("input", () => {
						api.sendMessage({ customType: "note", content: "NOTE" }, { triggerTurn: true });
						return { action: "handled" };
					}),
			],
			{},
			{ resumeTurn: () => void idle.push(agent.isIdle) },
		);
		await collect(agent.prompt("/cmd"));
		assert.deepEqual(idle, [true]);
	});
});

describe("queues", () => {
	it("clearQueue: a selector that throws takes nothing out", async () => {
		const { agent } = await setup([{ toolCalls: [{ name: "probe" }] }], [], {
			tools: [
				{
					...probe,
					execute: async () => {
						await agent.steer("one");
						await agent.followUp("two");
						agent.abort();
						return textResult("ok");
					},
				},
			],
		});
		await collect(agent.prompt("go"));
		assert.throws(
			() =>
				agent.clearQueue((message) => {
					if (messageText(message) === "two") throw new Error("selector");
					return true;
				}),
			/selector/,
		);
		const { steering, followUp } = agent.clearQueue();
		assert.deepEqual([steering, followUp].map(shape), [["user:one"], ["user:two"]]);
	});

	it("an extension's user message that comes too late is reported", async () => {
		const { agent, errors } = await setup(
			[{ toolCalls: [{ name: "probe" }] }],
			[
				(api) => {
					api.on("agent_end", () => api.sendUserMessage("late"));
					api.on("input", async (event) => {
						if (event.source === "extension") await sleep(20);
						return undefined;
					});
				},
			],
			{ maxTurnsPerPrompt: 1 },
		);
		await assert.rejects(collect(agent.prompt("go")), { code: "max_turns" });
		await sleep(40);
		assert.equal(errors.length, 1);
		assert.match(errors[0] ?? "", /^sendUserMessage: .*nothing was queued/);
	});

	it("steer() is refused once the loop has ended", async () => {
		const outcomes: unknown[] = [];
		const { agent } = await setup(
			["hello"],
			[
				(api) => {
					api.on("agent_end", () => api.sendMessage({ customType: "n", content: "late" }, { triggerTurn: false }));
					api.on("message_end", async (event) => {
						if (event.message.role === "custom")
							outcomes.push(await agent.steer("more").catch((error: TauError) => error.code));
						return undefined;
					});
				},
			],
		);
		await collect(agent.prompt("hi"));
		assert.deepEqual(outcomes, ["not_running"]);
		assert.equal(agent.hasQueuedMessages(), false);
	});
});

describe("events and endings", () => {
	it("a boundary message's event belongs to the prompt that wrote it", async () => {
		let first = true;
		const { agent } = await setup(
			["one", "two"],
			[
				(api) => {
					api.on("turn_end", (event) => {
						if (!first) return undefined;
						first = false;
						const draft = (content: string) => ({ type: "custom_message", customType: "n", content }) as const;
						return { entries: [...event.entries, draft("A"), draft("B")] };
					});
					api.on("message_end", (event) => {
						if (event.message.role === "custom" && messageText(event.message) === "B") throw new Error("boom");
						return undefined;
					});
				},
			],
		);
		const seen: AgentEvent[] = [];
		await assert.rejects(async () => {
			for await (const event of agent.prompt("hi")) seen.push(event);
		}, /boom/);
		const notes = (events: AgentEvent[]) =>
			events.flatMap((event) => (event.type === "user_message" ? shape([event.message]) : []));
		assert.deepEqual(notes(seen), ["custom:A"]);
		assert.deepEqual(notes(await collect(agent.prompt("again"))), []);
	});

	it("a consumer that left: what failed while closing is in agent_settled too", async () => {
		const { agent, settled } = await setup(
			["a long answer"],
			[
				(api) =>
					void api.on("message_end", (event) => {
						if (event.message.role === "assistant") throw new Error("write side");
						return undefined;
					}),
			],
		);
		await assert.rejects(async () => {
			for await (const event of agent.prompt("hi")) if (event.type === "text_delta") break;
		}, /write side/);
		assert.deepEqual(settled, ["true write side"]);
	});

	it("a continue dropped after three cut-off replies is reported", async () => {
		const cut = { toolCalls: [{ name: "probe" }], stopReason: "length" as const };
		let turns = 0;
		const { agent, errors } = await setup(
			[cut, cut, cut],
			[(api) => void api.on("turn_end", () => (++turns === 3 ? { continue: true } : undefined))],
		);
		await collect(agent.prompt("go"));
		assert.equal(errors.length, 1);
		assert.match(errors[0] ?? "", /^turn_end: .*cut off/);
	});
});

describe("the host's start callbacks throw", () => {
	it("one start does not take the others with it, nor the prompt's result", async () => {
		const submitted: unknown[] = [];
		const say =
			(text: string): Extension =>
			(api) =>
				void api.on("agent_settled", () => api.sendUserMessage(text));
		const { agent, errors } = await setup(
			["hello"],
			[say("one"), say("two")],
			{},
			{
				submitPrompt: (content) => {
					submitted.push(content);
					if (content === "one") throw new Error("host closed");
				},
			},
		);
		await collect(agent.prompt("hi"));
		assert.deepEqual(submitted, ["one", "two"]);
		assert.deepEqual(errors, ["agent_settled: host closed"]);
	});

	it("a prompt inside an agent_settled handler does not end the settlement around it", async () => {
		const log: string[] = [];
		let nested = false;
		const { agent } = await setup(
			["one", "two"],
			[
				(api) =>
					void api.on("agent_settled", async () => {
						if (nested) return;
						nested = true;
						await collect(agent.prompt("inner"));
						api.sendUserMessage("more");
						log.push("handler done");
					}),
			],
			{},
			{ submitPrompt: () => void log.push("submitted") },
		);
		await collect(agent.prompt("outer"));
		assert.deepEqual(log, ["handler done", "submitted"]);
	});

	it("moveLeaf reports a move that happened, whatever the start after it does", async () => {
		const { agent, registry } = await setup(["hello"], [], {}, {});
		await collect(agent.prompt("hi"));
		const first = agent.entryIdOf(agent.messages[0] as AgentMessage) ?? null;
		const { writer } = agent.extensionContext() as { writer: { sendMessage: ExtensionHostActions["sendMessage"] } };
		const moved = await agent.moveLeaf(() => {
			writer.sendMessage?.({ customType: "n", content: "x" }, { triggerTurn: true });
			registry.invalidate();
			return { leafId: first };
		});
		assert.equal(moved.moved, true);
		assert.equal(agent.isIdle, true);
	});
});
