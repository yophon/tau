// P114 review: what the lightweight loop got right also holds for the default Agent. The reply an
// assistant_message event carries is the object the loop runs tools from, frozen once the message_end
// handlers are done, so a consumer cannot edit it into another tool call; a consumer that drops
// prompt()'s generator cancels the run before the driver is closed, so a model channel that waits for
// the cancellation does not hold it; and custom messages held until a turn ends go back to their queue
// when a write fails, as the ones held for the next turn do (P113).
import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentCore, type SessionFactory } from "../src/compose.ts";
import {
	AbortHandle,
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AssistantMessage,
	type ChatTransport,
	type Extension,
	type ExtensionAPI,
	ExtensionRegistry,
	emptyUsage,
	InMemorySessionStore,
	SessionRecorder,
	type TauAbortSignal,
	type TextContent,
	type Tool,
	type ToolCall,
	type ToolResult,
	type ToolResultMessage,
	type TransportRequest,
	textResult,
} from "../src/index.ts";
import { batchToolExecution, createTurnLoop } from "../src/standard.ts";
import { seededRandomBytes } from "./helpers.ts";

const callOf = (id: string): ToolCall => ({ type: "toolCall", id, name: "tool", arguments: { id } });

function tool(ran: string[] = []): Tool {
	return {
		name: "tool",
		description: "tool",
		parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
		execute: async ({ id }) => {
			ran.push(String(id));
			return textResult(String(id));
		},
	};
}

/** One reply per request: a text answer or the tool calls of one batch. */
function script(replies: (string | ToolCall[])[], requests: TransportRequest[] = []): ChatTransport {
	return async function* (request) {
		requests.push(request);
		const reply = replies.shift() ?? "done";
		yield {
			type: "response_end",
			message: {
				role: "assistant",
				api: "mock",
				provider: "mock",
				model: "m",
				usage: emptyUsage(),
				timestamp: 1,
				stopReason: typeof reply === "string" ? "stop" : "toolUse",
				content: typeof reply === "string" ? [{ type: "text", text: reply }] : reply,
			},
		};
	};
}

async function collect(run: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

const replies = (messages: readonly AgentMessage[]): AssistantMessage[] =>
	messages.filter((message): message is AssistantMessage => message.role === "assistant");

test("P114: a consumer cannot edit the Agent's reply event into running another tool", async () => {
	const ran: string[] = [];
	const requests: TransportRequest[] = [];
	const agent = new Agent({
		model: { id: "m" },
		transport: script([[callOf("a")], "answer"], requests),
		tools: [tool(ran)],
	});
	for await (const event of agent.prompt("go")) {
		if (event.type === "assistant_message" && event.message.stopReason === "toolUse") {
			assert.throws(() => event.message.content.push(callOf("b")), TypeError);
			assert.throws(() => {
				(event.message.content[0] as ToolCall).arguments.id = "edited";
			}, TypeError);
		}
		if (event.type === "tool_start") {
			assert.throws(() => {
				event.toolCall.id = "edited";
			}, TypeError);
		}
	}
	assert.deepEqual(ran, ["a"]);
	assert.equal(replies(agent.messages)[0].content.length, 1);
	// One result for the one logged call: the request after the batch is a valid conversation.
	assert.deepEqual(
		requests[1].messages.filter((m) => m.role !== "system").map((m) => m.role),
		["user", "assistant", "toolResult"],
	);
});

test("P114: message_end handlers still rewrite the reply; what they left is frozen, published, logged and run", async () => {
	const ran: string[] = [];
	const rewriting: Extension = (api) => {
		api.on("message_end", (event) => {
			if (event.message.role !== "assistant" || event.message.stopReason !== "toolUse") return undefined;
			// Edit in place and replace: both are a handler's to do before the reply is committed.
			(event.message.content[0] as ToolCall).arguments.id = "rewritten";
			return { message: { ...event.message, content: [...event.message.content, callOf("added")] } };
		});
	};
	const agent = new Agent({
		model: { id: "m" },
		transport: script([[callOf("a")], "answer"]),
		tools: [tool(ran)],
		extensions: await ExtensionRegistry.load([rewriting]),
	});
	let published: AssistantMessage | undefined;
	for await (const event of agent.prompt("go")) {
		if (event.type === "assistant_message" && event.message.stopReason === "toolUse") published = event.message;
	}
	assert.ok(published && Object.isFrozen(published) && Object.isFrozen(published.content));
	assert.ok(Object.isFrozen((published.content[0] as ToolCall).arguments));
	assert.deepEqual(ran.sort(), ["added", "rewritten"]);
	assert.deepEqual(replies(agent.messages)[0].content, published.content);
});

test("P114: a consumer that drops the Agent's generator is not held by a transport that waits for the cancellation", async () => {
	for (const leave of ["return", "throw"] as const) {
		let cancelled = false;
		const waiting: ChatTransport = async function* ({ signal }) {
			try {
				yield { type: "text_delta", delta: "partial" };
				yield { type: "text_delta", delta: "more" };
			} finally {
				// A channel that only lets go once its request was cancelled.
				if (!signal?.aborted) await new Promise<void>((done) => signal?.addEventListener("abort", () => done()));
				cancelled = signal?.aborted === true;
			}
		};
		const settled: boolean[] = [];
		const watching: Extension = (api) => {
			api.on("agent_settled", (event) => void settled.push(event.aborted));
		};
		const agent = new Agent({
			model: { id: "m" },
			transport: waiting,
			extensions: await ExtensionRegistry.load([watching]),
		});
		const run = agent.prompt("go");
		assert.equal((await run.next()).value?.type, "text_delta");
		const left =
			leave === "return"
				? run.return(undefined).then(() => "left")
				: run.throw(new Error("consumer failed")).then(
						() => "left",
						(error: Error) => error.message,
					);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const held = new Promise<string>((done) => {
			timer = setTimeout(() => done("held"), 2000);
		});
		const outcome = await Promise.race([left, held]);
		clearTimeout(timer);
		assert.equal(outcome, leave === "return" ? "left" : "consumer failed");
		assert.equal(cancelled, true);
		assert.equal(agent.isIdle, true);
		// The run was cut short by its consumer: it settles as a cancelled one.
		assert.deepEqual(settled, [true]);
	}
});

test("P114: a run that throws, a run read to its end and a detached run are not cancelled by the fix", async () => {
	const settled: boolean[] = [];
	const watching: Extension = (api) => {
		api.on("agent_settled", (event) => void settled.push(event.aborted));
	};
	const build = async (maxTurnsPerPrompt?: number) =>
		new Agent({
			model: { id: "m" },
			transport: script([[callOf("a")], "answer"]),
			tools: [tool()],
			extensions: await ExtensionRegistry.load([watching]),
			...(maxTurnsPerPrompt ? { maxTurnsPerPrompt } : {}),
		});
	// The run's own failure is not a cancellation.
	await assert.rejects(collect((await build(1)).prompt("go")), { code: "max_turns" });
	assert.deepEqual(settled.splice(0), [false]);
	// Read to the end.
	const events = await collect((await build()).prompt("go"));
	assert.deepEqual(events.at(-1), { type: "agent_settled", aborted: false });
	assert.deepEqual(settled.splice(0), [false]);
	// P83: a listener that unsubscribes from a started run leaves it running to its end.
	const agent = await build();
	const run = agent.startPrompt("go");
	const unsubscribe = run.subscribe(() => unsubscribe());
	await run.done;
	assert.deepEqual(settled.splice(0), [false]);
	assert.equal(replies(agent.messages).length, 2);
});

/** A default-log agent whose store refuses the next `failures` custom_message writes. */
async function agentWithFailingNotes(extension: Extension, transport: ChatTransport) {
	const store = new InMemorySessionStore({ id: "s", cwd: "/", timestamp: "2026-12-15T00:00:00Z" }, seededRandomBytes());
	const append = store.appendEntry.bind(store);
	const state = { failures: 0 };
	store.appendEntry = async (entry) => {
		if (state.failures > 0 && entry.type === "custom_message") {
			state.failures--;
			throw new Error("disk full");
		}
		await append(entry);
	};
	const agent = new Agent({
		model: { id: "m" },
		transport,
		extensions: await ExtensionRegistry.load([extension]),
		session: SessionRecorder.attach(store, null),
	});
	return { agent, state };
}

const notes = (messages: readonly AgentMessage[]): unknown[] =>
	messages.flatMap((message) => (message.role === "custom" ? [message.content] : []));

test("P114: messages held until the turn ends go back to their queue, in order, when a write fails", async () => {
	let api: ExtensionAPI | undefined;
	let send: string[] = [];
	const sending: Extension = (extensionApi) => {
		api = extensionApi;
		// While the loop runs, triggerTurn:false holds a message until the current turn ended.
		extensionApi.on("turn_start", () => {
			for (const content of send.splice(0)) {
				extensionApi.sendMessage({ customType: "note", content, display: true }, { triggerTurn: false });
			}
		});
	};
	// Once: the turn's own landing fails, and the run's last landing (as it leaves the loop) stores both.
	const once = await agentWithFailingNotes(sending, script(["one"]));
	send = ["first", "second"];
	once.state.failures = 1;
	await assert.rejects(collect(once.agent.prompt("hi")), /disk full/);
	assert.deepEqual(notes(once.agent.messages), ["first", "second"]);

	// Twice: neither landing stores anything; both wait, in order, for the next run's turn.
	const twice = await agentWithFailingNotes(sending, script(["one", "two"]));
	send = ["first", "second"];
	twice.state.failures = 2;
	await assert.rejects(collect(twice.agent.prompt("hi")), /disk full/);
	assert.deepEqual(notes(twice.agent.messages), [], "the failed writes logged nothing");
	send = ["third"];
	await collect(twice.agent.prompt("again"));
	assert.deepEqual(notes(twice.agent.messages), ["first", "second", "third"]);
	assert.ok(api);
});

// Second review (2026-12-15).

const results = (messages: readonly AgentMessage[]): ToolResultMessage[] =>
	messages.filter((message): message is ToolResultMessage => message.role === "toolResult");
const textOf = (message: { content: ToolResult["content"] } | undefined): string =>
	(message?.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");

test("P114: an abort listener that throws stops neither the other listeners nor abort()", () => {
	const handle = new AbortHandle();
	const heard: string[] = [];
	handle.signal.addEventListener("abort", () => {
		heard.push("first");
		throw new Error("listener broke");
	});
	handle.signal.addEventListener("abort", () => void heard.push("second"));
	assert.doesNotThrow(() => handle.abort("stop"));
	assert.deepEqual(heard, ["first", "second"]);
	assert.equal(handle.signal.aborted, true);
	assert.equal(handle.signal.reason, "stop");
});

/** A tool that reports progress, then finishes once `finish` is called; its abort listener throws. */
function noisyTool() {
	let finish: () => void = () => {};
	const gate = new Promise<void>((done) => {
		finish = done;
	});
	const noisy: Tool = {
		...tool(),
		execute: async ({ id }, signal, onUpdate) => {
			signal?.addEventListener("abort", () => {
				throw new Error("listener broke");
			});
			onUpdate?.("working");
			await gate;
			return textResult(String(id));
		},
	};
	return { noisy, finish };
}

/** A host signal whose removeEventListener throws: cancelling a run that follows it throws. */
const brokenSignal = (): TauAbortSignal => ({
	aborted: false,
	addEventListener() {},
	removeEventListener() {
		throw new Error("cannot remove");
	},
});

test("P114: a consumer that leaves during a tool whose abort listener throws still gets the tool's result logged (Agent)", async () => {
	const { noisy, finish } = noisyTool();
	const agent = new Agent({ model: { id: "m" }, transport: script([[callOf("a")], "answer"]), tools: [noisy] });
	for await (const event of agent.prompt("go")) {
		if (event.type === "tool_update") {
			finish();
			break;
		}
	}
	assert.equal(agent.isIdle, true);
	assert.deepEqual(results(agent.messages).map(textOf), ["a"]);

	// Even when cancelling itself throws, the driver is closed: the batch in flight is recorded.
	const second = noisyTool();
	const other = new Agent({ model: { id: "m" }, transport: script([[callOf("b")], "answer"]), tools: [second.noisy] });
	await assert.rejects(async () => {
		for await (const event of other.prompt("go", brokenSignal())) {
			if (event.type === "tool_update") {
				second.finish();
				break;
			}
		}
	}, /cannot remove/);
	assert.deepEqual(results(other.messages).map(textOf), ["b"]);
});

/** A tool that keeps the result object it returned, as a tool caching its output would. */
function keepingTool() {
	const kept: ToolResult[] = [];
	const keeping: Tool = {
		...tool(),
		execute: async ({ id }) => {
			const result: ToolResult = { content: [{ type: "text", text: String(id) }], details: { lines: [String(id)] } };
			kept.push(result);
			return result;
		},
	};
	return { keeping, kept };
}

/** Edit the result of a tool_result event every way a consumer could, and the tool's own object too. */
function tamper(event: Extract<AgentEvent, { type: "tool_result" }>, kept: ToolResult[]): void {
	assert.throws(() => {
		(event.result.content[0] as TextContent).text = "edited";
	}, TypeError);
	assert.throws(() => event.result.content.push({ type: "text", text: "added" }), TypeError);
	assert.throws(() => {
		(event.result.details as { lines: string[] }).lines.push("edited");
	}, TypeError);
	// The event's own shell is the consumer's; replacing a member there reaches nothing.
	event.result.content = [{ type: "text", text: "replaced" }];
	// The tool's object stays the tool's: not frozen, and editing it afterwards changes no history.
	const own = kept.at(-1);
	assert.ok(own && !Object.isFrozen(own.content) && !Object.isFrozen(own.details));
	(own.content[0] as TextContent).text = "tool edited";
	(own.details as { lines: string[] }).lines.push("tool edited");
}

test("P114: a tool_result event cannot be used to edit the committed result (default log)", async () => {
	const { keeping, kept } = keepingTool();
	const atTurnEnd: string[] = [];
	const watching: Extension = (api) => {
		api.on("turn_end", (event) => {
			for (const result of event.toolResults) atTurnEnd.push(`${textOf(result)}|${JSON.stringify(result.details)}`);
		});
	};
	const requests: TransportRequest[] = [];
	const agent = new Agent({
		model: { id: "m" },
		transport: script([[callOf("a")], "answer"], requests),
		tools: [keeping],
		extensions: await ExtensionRegistry.load([watching]),
	});
	for await (const event of agent.prompt("go")) {
		if (event.type === "tool_result") tamper(event, kept);
	}
	assert.deepEqual(atTurnEnd, ['a|{"lines":["a"]}']);
	assert.deepEqual(results(agent.messages).map(textOf), ["a"]);
	assert.deepEqual(results(requests[1].messages).map(textOf), ["a"]);
});

test("P114: a tool_result event cannot be used to edit the committed result (a log that keeps messages by reference)", async () => {
	// The smallest AgentLog (P113): it stores the very object record() got.
	const session: SessionFactory = ({ seed }) => {
		let messages: readonly AgentMessage[] = [...seed];
		return {
			get messages() {
				return messages;
			},
			async record(message) {
				messages = [...messages, message];
				return String(messages.length);
			},
			async flushWrites() {},
		};
	};
	const { keeping, kept } = keepingTool();
	const requests: TransportRequest[] = [];
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: script([[callOf("a")], "answer"], requests), tools: [keeping] },
		{ loop: createTurnLoop, session, tools: batchToolExecution },
	);
	for await (const event of agent.prompt("go")) {
		if (event.type === "tool_result") tamper(event, kept);
	}
	const [stored] = results(agent.messages);
	assert.equal(textOf(stored), "a");
	assert.deepEqual(stored.details, { lines: ["a"] });
	assert.ok(Object.isFrozen(stored) && Object.isFrozen(stored.content));
	assert.deepEqual(results(requests[1].messages).map(textOf), ["a"]);
});

test("P114: a message_end handler still rewrites a tool result; what it left is frozen, published and logged", async () => {
	const shrinking: Extension = (api) => {
		api.on("message_end", (event) => {
			if (event.message.role !== "toolResult") return undefined;
			// In place, as @yophon/tau-tools shrinks a result's images, or by replacing the message.
			(event.message.content[0] as TextContent).text = "shrunk";
			return event.message.toolCallId === "b"
				? { message: { ...event.message, details: { replaced: true } } }
				: undefined;
		});
	};
	const { keeping } = keepingTool();
	const agent = new Agent({
		model: { id: "m" },
		transport: script([[callOf("a"), callOf("b")], "answer"]),
		tools: [keeping],
		extensions: await ExtensionRegistry.load([shrinking]),
	});
	const published: ToolResult[] = [];
	for await (const event of agent.prompt("go")) {
		if (event.type === "tool_result") published.push(event.result);
	}
	assert.deepEqual(published.map(textOf), ["shrunk", "shrunk"]);
	assert.deepEqual(published[1].details, { replaced: true });
	assert.ok(published.every((result) => Object.isFrozen(result.content)));
	assert.deepEqual(results(agent.messages).map(textOf), ["shrunk", "shrunk"]);
	assert.deepEqual(results(agent.messages)[1].details, { replaced: true });
});
