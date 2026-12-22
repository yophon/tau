// P122: every way a prompt can end, seen from both sides. A host's iteration that does not throw ends
// with exactly one agent_settled; the extensions' closing handlers run for every run that started.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentEvent,
	type AgentOptions,
	type AssistantMessage,
	type ChatTransport,
	createTracer,
	type Extension,
	ExtensionRegistry,
	emptyUsage,
	messageText,
	TauError,
	type Tool,
	textResult,
} from "../src/index.ts";
import { type ScriptedReply, scriptedTransport } from "../src/testing.ts";

const probe: Tool = {
	name: "probe",
	description: "",
	parameters: { type: "object", properties: {} },
	execute: async () => textResult("ok"),
};

/** An agent whose registry notes the closing events, with what they carried. */
async function setup(
	transport: ChatTransport | readonly ScriptedReply[],
	extensions: Extension[] = [],
	options: Partial<AgentOptions> = {},
) {
	const closing: string[] = [];
	const errors: string[] = [];
	const registry = await ExtensionRegistry.load([
		...extensions,
		(api) => {
			api.on("agent_start", () => void closing.push("agent_start"));
			api.on("turn_end", (event) => void closing.push(`turn_end ${event.outcome}`));
			api.on("agent_end", (event) => void closing.push(`agent_end${event.error ? `: ${event.error.message}` : ""}`));
			api.on(
				"agent_settled",
				(event) => void closing.push(`agent_settled ${event.aborted}${event.error ? `: ${event.error.message}` : ""}`),
			);
		},
	]);
	registry.setErrorSink(({ event, error }) => errors.push(`${event}: ${error.message}`));
	const agent: Agent = new Agent({
		model: { id: "m" },
		transport: typeof transport === "function" ? transport : scriptedTransport(transport),
		tools: [probe],
		extensions: registry,
		...options,
	});
	return { agent, registry, closing, errors };
}

async function collect(run: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

function endsOnce(events: readonly AgentEvent[], aborted: boolean): void {
	assert.deepEqual(events.at(-1), { type: "agent_settled", aborted });
	assert.equal(events.filter((event) => event.type === "agent_settled").length, 1);
}

const lastReply = (agent: Agent) => agent.messages.at(-1) as AssistantMessage;

describe("how a prompt ends", () => {
	it("answered", async () => {
		const { agent, closing } = await setup(["hello"]);
		endsOnce(await collect(agent.prompt("hi")), false);
		assert.deepEqual(closing, ["agent_start", "turn_end completed", "agent_end", "agent_settled false"]);
	});

	it("the request failed", async () => {
		const { agent, closing } = await setup([{ error: "HTTP 500" }]);
		endsOnce(await collect(agent.prompt("hi")), false);
		assert.deepEqual(closing, ["agent_start", "turn_end error", "agent_end", "agent_settled false"]);
	});

	it("cancelled", async () => {
		const { agent, closing } = await setup(scriptedTransport(["abcdef"], { chunkSize: 2 }));
		const events: AgentEvent[] = [];
		for await (const event of agent.prompt("hi")) {
			events.push(event);
			if (event.type === "text_delta") agent.abort();
		}
		endsOnce(events, true);
		assert.deepEqual(closing, ["agent_start", "turn_end aborted", "agent_end", "agent_settled true"]);
	});

	it("a tool asked to end the run", async () => {
		const { agent, closing } = await setup([{ toolCalls: [{ name: "stop" }] }], [], {
			tools: [{ ...probe, name: "stop", execute: async () => ({ ...textResult("done"), terminate: true }) }],
		});
		endsOnce(await collect(agent.prompt("hi")), false);
		assert.deepEqual(closing, ["agent_start", "turn_end completed", "agent_end", "agent_settled false"]);
	});

	it("an extension took the input over: settled for both sides, without a run", async () => {
		const { agent, closing } = await setup([], [(api) => void api.on("input", () => ({ action: "handled" }))]);
		const events = await collect(agent.prompt("/help"));
		assert.deepEqual(
			events.map((event) => event.type),
			["agent_end", "agent_settled"],
		);
		endsOnce(events, false);
		assert.deepEqual(closing, ["agent_settled false"]);
		assert.equal(agent.messages.length, 0);
	});

	it("the consumer left while the reply streamed: as abort(), with the half reply kept", async () => {
		const { agent, closing } = await setup(scriptedTransport(["abcdef"], { chunkSize: 2 }));
		for await (const event of agent.prompt("hi")) if (event.type === "text_delta") break;
		assert.deepEqual(closing, ["agent_start", "turn_end aborted", "agent_end", "agent_settled true"]);
		assert.equal(lastReply(agent).stopReason, "aborted");
		assert.equal(messageText(lastReply(agent)), "ab");
		assert.equal(agent.isIdle, true);
	});

	it("the consumer left and the channel ignores the cancel: it is closed, not waited for", {
		timeout: 5000,
	}, async () => {
		let closed = false;
		const endless: ChatTransport = async function* () {
			try {
				for (;;) yield { type: "text_delta", delta: "x" };
			} finally {
				closed = true;
			}
		};
		const { agent, closing } = await setup(endless);
		for await (const event of agent.prompt("hi")) if (event.type === "text_delta") break;
		assert.equal(closed, true);
		assert.equal(lastReply(agent).stopReason, "aborted");
		assert.equal(closing.at(-1), "agent_settled true");
	});

	it("the consumer left after a reply that calls a tool: the call gets its result and never runs", async () => {
		let ran = 0;
		const execute = async () => {
			ran++;
			return textResult("late");
		};
		const { agent, closing } = await setup([{ toolCalls: [{ name: "probe" }] }], [], {
			tools: [{ ...probe, execute }],
		});
		for await (const event of agent.prompt("hi")) if (event.type === "assistant_message") break;
		assert.equal(ran, 0);
		assert.equal(agent.messages.at(-1)?.role, "toolResult");
		assert.deepEqual(closing, ["agent_start", "turn_end completed", "agent_end", "agent_settled true"]);
	});

	it("the channel threw before it returned a stream: prompt() throws, the extensions see the run end with the error", async () => {
		const { agent, closing } = await setup(() => {
			throw new Error("no such model");
		});
		await assert.rejects(collect(agent.prompt("hi")), /no such model/);
		assert.deepEqual(closing, ["agent_start", "agent_end: no such model", "agent_settled false: no such model"]);
		assert.deepEqual(
			agent.messages.filter((message) => message.role !== "system").map((message) => message.role),
			["user"],
			"the question was asked and stays",
		);
		assert.equal(agent.isIdle, true);
	});

	it("the turn limit: agent_end once per run, the last one with the error", async () => {
		const { agent, closing } = await setup([{ toolCalls: [{ name: "probe" }] }], [], { maxTurnsPerPrompt: 1 });
		await assert.rejects(collect(agent.prompt("hi")), { code: "max_turns" });
		assert.equal(closing.filter((entry) => entry.startsWith("agent_end")).length, 1);
		assert.match(closing.at(-1) ?? "", /^agent_settled false: .*1 turns/);
	});
});

describe("failed and aborted replies", () => {
	it("are never sent, whatever the channel; they stay in the conversation", async () => {
		const transport = scriptedTransport([{ error: "HTTP 500" }, "fine"]);
		const { agent } = await setup(transport);
		await collect(agent.prompt("one"));
		await collect(agent.prompt("two"));
		assert.deepEqual(
			transport.requests[1].messages.map((message) => message.role),
			["system", "user", "user"],
		);
		assert.equal(agent.messages.filter((message) => message.role === "assistant").length, 2);
		const { request } = await agent.nextRequest();
		assert.equal(request.messages.filter((message) => message.role === "assistant").length, 1);
	});

	const rerun = (extra: "message" | "nothing"): Extension => {
		return (api) => {
			api.on("turn_end", (event) => {
				if (event.outcome !== "error") return undefined;
				return {
					continue: true,
					...(extra === "message"
						? { entries: [{ type: "custom_message" as const, customType: "hint", content: "shorter, please" }] }
						: {}),
				};
			});
		};
	};

	it("a failed turn runs again once a message was added, without the failed reply", async () => {
		const transport = scriptedTransport([{ error: "HTTP 400" }, "short"]);
		const { agent, errors } = await setup(transport, [rerun("message")]);
		await collect(agent.prompt("hi"));
		assert.equal(transport.requests.length, 2);
		assert.deepEqual(
			transport.requests[1].messages.map((message) => message.role),
			["system", "user", "custom"],
		);
		assert.deepEqual(errors, []);
	});

	it("not when it would send the same request again", async () => {
		const transport = scriptedTransport([{ error: "HTTP 400" }, "never"]);
		const { agent, errors } = await setup(transport, [rerun("nothing")]);
		await collect(agent.prompt("hi"));
		assert.equal(transport.requests.length, 1);
		assert.match(errors.join(), /turn_end: .*without changing its request/);
	});
});

describe("input that fails or ends while a run goes on", () => {
	const failing: Extension = (api) => {
		api.on("input", (event) => {
			if (event.text === "bad") throw new Error("cannot read this");
			return undefined;
		});
	};

	it("steer(), followUp() and an extension's sendUserMessage() lose that input alone; it is reported", async () => {
		const sender: Extension = (api) => {
			api.on("message_end", (event) => {
				if (event.message.role === "assistant" && messageText(event.message) === "one") api.sendUserMessage("bad");
			});
		};
		const { agent, errors } = await setup(["one", "two"], [failing, sender]);
		const events: AgentEvent[] = [];
		let first = true;
		for await (const event of agent.prompt("hi")) {
			events.push(event);
			if (event.type !== "assistant_message" || !first) continue;
			first = false;
			await assert.rejects(agent.steer("bad"), /cannot read this/);
			await assert.rejects(agent.followUp("bad"), /cannot read this/);
			await agent.followUp("good");
		}
		endsOnce(events, false);
		assert.equal(messageText(lastReply(agent)), "two");
		assert.deepEqual(errors, Array(3).fill("input: cannot read this"));
	});

	it("prompt()'s own input still rejects prompt()", async () => {
		const { agent } = await setup(["one"], [failing]);
		await assert.rejects(collect(agent.prompt("bad")), /cannot read this/);
		assert.equal(agent.isIdle, true);
	});
});

describe("the host's finishTurn has the last word", () => {
	it("a turn_end continue it overrides is reported; the entries still land", async () => {
		const wants: Extension = (api) => {
			api.on("turn_end", () => ({
				continue: true,
				entries: [{ type: "custom_message", customType: "note", content: "one more" }],
			}));
		};
		const { agent, errors } = await setup(["done", "never"], [wants], { finishTurn: () => ({ action: "end" }) });
		endsOnce(await collect(agent.prompt("hi")), false);
		assert.equal(agent.messages.at(-1)?.role, "custom");
		assert.deepEqual(errors, ["turn_end: turn_end asked to continue, but the host's finishTurn ended the run"]);
	});
});

describe("queueing and resuming", () => {
	it("steer() and followUp() are refused while nothing runs, also when the run ended meanwhile", async () => {
		let release: () => void = () => {};
		const slow: Extension = (api) => {
			api.on("input", async (event) => {
				if (event.streamingBehavior) await new Promise<void>((resolve) => (release = resolve));
				return undefined;
			});
		};
		const { agent } = await setup(["one"], [slow]);
		await assert.rejects(agent.steer("x"), (error) => error instanceof TauError && error.code === "not_running");
		await assert.rejects(agent.followUp("x"), { code: "not_running" });
		let late: Promise<unknown> | undefined;
		for await (const event of agent.prompt("hi")) if (event.type === "assistant_message") late = agent.steer("late");
		const refused = assert.rejects(late as Promise<unknown>, { code: "not_running" });
		release();
		await refused;
		assert.equal(agent.hasQueuedMessages(), false);
	});

	it("a user message says how it came in, and a channel sees it only in the message object", async () => {
		const sender: Extension = (api) => {
			api.on("message_end", (event) => {
				if (event.message.role === "assistant" && messageText(event.message) === "2") api.sendUserMessage("d");
			});
		};
		const { agent } = await setup(["1", "2", "3", "4"], [sender]);
		let replies = 0;
		for await (const event of agent.prompt("a")) {
			if (event.type !== "assistant_message" || ++replies > 1) continue;
			await agent.steer("b");
			await agent.followUp("c");
		}
		assert.deepEqual(
			agent.messages.flatMap((message) => (message.role === "user" ? [`${message.content} ${message.origin}`] : [])),
			["a prompt", "b steer", "d extension", "c followUp"],
		);
	});

	it("resume() needs something to answer: a failed reply, a new or a waiting message", async () => {
		const { agent, registry } = await setup([{ error: "HTTP 500" }, "ok", "noted"]);
		const nothing = { code: "invalid_state", message: /^Nothing to resume/ };
		await assert.rejects(collect(agent.resume()), nothing);
		await collect(agent.prompt("hi"));
		await collect(agent.resume());
		assert.equal(messageText(lastReply(agent)), "ok");
		await assert.rejects(collect(agent.resume()), nothing);
		assert.equal(agent.isIdle, true);
		registry.hostAction("sendMessage")?.({ customType: "note", content: "fyi" }, { deliverAs: "nextTurn" });
		await collect(agent.resume());
		assert.equal(messageText(lastReply(agent)), "noted");
	});
});

describe("messages sent while idle", () => {
	it("pass message_start and message_end, in order, and are there after flush() and for the next prompt()", async () => {
		const seen: string[] = [];
		const filter: Extension = (api) => {
			api.on("message_start", (event) => {
				if (event.message.role === "custom") seen.push(`start ${messageText(event.message)}`);
			});
			api.on("message_end", async (event) => {
				if (event.message.role !== "custom") return undefined;
				// May await a session write: the log's writer is not held meanwhile.
				await api.setSessionName(`after ${messageText(event.message)}`);
				return { message: { ...event.message, content: messageText(event.message).toUpperCase() } };
			});
		};
		const { agent, registry } = await setup(["ok"], [filter]);
		const send = registry.hostAction("sendMessage");
		send?.({ customType: "note", content: "a" });
		send?.({ customType: "note", content: "b" });
		await agent.flush();
		const customs = () => agent.messages.filter((message) => message.role === "custom").map(messageText);
		assert.deepEqual(customs(), ["A", "B"]);
		send?.({ customType: "note", content: "c" });
		await collect(agent.prompt("hi"));
		assert.deepEqual(customs(), ["A", "B", "C"]);
		assert.deepEqual(
			agent.messages.map((message) => message.role).filter((role) => role !== "system"),
			["custom", "custom", "custom", "user", "assistant"],
		);
		assert.deepEqual(seen, ["start a", "start b", "start c"]);
	});

	it("a handler that throws fails that write: the host's next flush() says so", async () => {
		const { agent, registry } = await setup(
			[],
			[
				(api) =>
					void api.on("message_end", () => {
						throw new Error("filter broke");
					}),
			],
		);
		registry.hostAction("sendMessage")?.({ customType: "note", content: "a" });
		await assert.rejects(agent.flush(), /filter broke/);
		assert.equal(agent.messages.length, 0);
	});
});

describe("tool events carry the arguments the call runs with", () => {
	const args = (value: string) => ({ text: value });
	const say: Tool = {
		name: "say",
		description: "",
		parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
		execute: async (input) => textResult(String(input.text)),
	};
	const guard: Extension = (api) => {
		api.on("tool_call", (event) => {
			if (event.input.text === "no") return { block: true, reason: "not this one" };
			if (event.input.text === "bare") return { block: true };
			event.input.text = `${event.input.text}!`;
			return undefined;
		});
		api.on("before_tool_execution", (event) => (event.input.text === "ask!" ? { block: true } : undefined));
	};
	for (const toolExecution of ["parallel", "sequential"] as const) {
		it(`${toolExecution}: rewritten input on tool_start and tool_result; none for a call refused before`, async () => {
			const texts = ["yes", "no", "ask", "bare"];
			const { agent } = await setup(
				[{ toolCalls: texts.map((text) => ({ name: "say", arguments: args(text) })) }, "done"],
				[guard],
				{ tools: [say], toolExecution },
			);
			const events = await collect(agent.prompt("go"));
			const shown = (type: "tool_start" | "tool_result") =>
				events.flatMap((event) => (event.type === type ? [[event.toolCall.arguments.text, event.input?.text]] : []));
			const expected = [
				["yes", "yes!"],
				["no", undefined],
				["ask", "ask!"],
				["bare", undefined],
			];
			assert.deepEqual(shown("tool_start"), expected);
			assert.deepEqual(shown("tool_result"), expected);
			assert.deepEqual(
				agent.messages.flatMap((message) => (message.role === "toolResult" ? [messageText(message)] : [])),
				["yes!", "not this one", "Tool call blocked by extension", "Tool call blocked by extension"],
			);
		});
	}

	it("tool_start goes out before the approval step rules on the call", async () => {
		const order: string[] = [];
		const { agent } = await setup(
			[{ toolCalls: [{ name: "say", arguments: args("x") }] }, "done"],
			[(api) => void api.on("before_tool_execution", () => void order.push("approval"))],
			{ tools: [say] },
		);
		for await (const event of agent.prompt("go")) if (event.type === "tool_start") order.push("tool_start");
		assert.deepEqual(order, ["tool_start", "approval"]);
	});
});

it("a reply cut short keeps an aborted tool call out of the next request, whatever the channel", async () => {
	const requests: string[][] = [];
	let first = true;
	const transport: ChatTransport = async function* (request) {
		requests.push(request.messages.map((message) => message.role));
		if (first) {
			first = false;
			yield { type: "tool_call", toolCall: { type: "toolCall", id: "c1", name: "probe", arguments: {} } };
			yield { type: "text_delta", delta: "…" };
			throw new TauError("aborted", "Request aborted");
		}
		const content = [{ type: "text" as const, text: "ok" }];
		const labels = { api: "t", provider: "t", model: "m", usage: emptyUsage(), timestamp: Date.now() };
		yield { type: "response_end", message: { role: "assistant", content, stopReason: "stop", ...labels } };
	};
	const { agent } = await setup(transport);
	await collect(agent.prompt("one"));
	assert.equal(lastReply(agent).stopReason, "aborted");
	await collect(agent.prompt("two"));
	assert.deepEqual(requests[1], ["system", "user", "user"]);
});

it("a traced run that throws ends its spans as errors, not as left open", async () => {
	const spans: string[] = [];
	const { agent, registry } = await setup(() => {
		throw new Error("no such model");
	});
	registry.setTracer(createTracer({ sink: (span) => void spans.push(`${span.kind} ${span.outcome}`) }));
	await assert.rejects(collect(agent.prompt("hi")), /no such model/);
	assert.ok(spans.length >= 3, spans.join());
	assert.ok(
		spans.filter((span) => !span.startsWith("extension")).every((span) => span.endsWith(" error")),
		spans.join(),
	);
});
