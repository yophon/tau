// What a handler's return value does, event by event, checked against a scripted model.
// Run: node --test examples/extension/events-effects.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type Extension,
	type ExtensionAPI,
	type ExtensionContext,
	ExtensionRegistry,
	getCurrentSystemPrompt,
	messageText,
	type Tool,
	textResult,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";

/** A tool that returns its `text` argument and counts its runs. */
function echoTool(): Tool & { runs: string[] } {
	const runs: string[] = [];
	return {
		runs,
		name: "echo",
		description: "Return the text.",
		parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
		execute: async (args) => {
			runs.push(String(args.text));
			return textResult(String(args.text));
		},
	};
}

/** Load the extensions, run one prompt against the script, and return everything a test looks at. */
async function run(extensions: Extension[], replies: ScriptedReply[], prompt = "hello") {
	const registry = await ExtensionRegistry.load(extensions, { strict: true });
	const transport = scriptedTransport(replies);
	const echo = echoTool();
	const agent = new Agent({
		model: { id: "scripted" },
		transport,
		systemPrompt: "Be brief.",
		tools: [echo],
		extensions: registry,
	});
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt(prompt)) events.push(event);
	return { agent, registry, transport, echo, events };
}

const roles = (messages: readonly AgentMessage[]) => messages.map((message) => message.role);
const texts = (messages: readonly AgentMessage[], role: AgentMessage["role"]) =>
	messages.filter((message) => message.role === role).map(messageText);
const reported = (registry: ExtensionRegistry) =>
	registry.unhandledErrors.map((failure) => `${failure.event}: ${failure.error.message}`);

test("input: transforms chain, and handled ends the prompt before any request", async () => {
	const fired: string[] = [];
	const commands: Extension = (api) => {
		api.on("agent_end", () => void fired.push("agent_end"));
		api.on("agent_settled", () => void fired.push("agent_settled"));
		api.on("input", (event) => {
			if (event.text === "/ping") return { action: "handled" };
			return { action: "transform", text: event.text.trim() };
		});
		// The second handler sees the first one's text.
		api.on("input", (event) => ({ action: "transform", text: event.text.toUpperCase() }));
	};
	const rewritten = await run([commands], ["ok"], "  hello  ");
	assert.deepEqual(texts(rewritten.transport.requests[0].messages, "user"), ["HELLO"]);

	assert.deepEqual(fired, ["agent_end", "agent_settled"]);

	fired.length = 0;
	const handled = await run([commands], [], "/ping");
	assert.equal(handled.transport.requests.length, 0);
	assert.deepEqual(roles(handled.agent.messages), []);
	// The host sees the prompt end at once, with agent_settled as its last event like any other prompt.
	assert.deepEqual(
		handled.events.map((event) => event.type),
		["agent_end", "agent_settled"],
	);
	// No run started, so extensions get no agent_start and no agent_end: only agent_settled.
	assert.deepEqual(fired, ["agent_settled"]);
});

test("before_agent_start: system prompt replacements chain, injected messages accumulate and are logged", async () => {
	const briefing: Extension = (api) => {
		api.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\nAnswer in French.` }));
		api.on("before_agent_start", (event) => ({
			systemPrompt: `${event.systemPrompt}\nUse metric units.`,
			message: { customType: "briefing", content: "Today is Monday." },
		}));
	};
	const { transport, agent } = await run([briefing], ["ok"]);
	const sent = transport.requests[0].messages;
	assert.equal(getCurrentSystemPrompt(sent), "Be brief.\nAnswer in French.\nUse metric units.");
	// The injected message is committed before the user's message.
	assert.deepEqual(roles(sent), ["system", "custom", "user"]);
	assert.deepEqual(roles(agent.messages), ["system", "custom", "user", "assistant"]);
});

// #region context-note
/** Adds one line to every request. The line is never written to the session. */
const buildStatus: Extension = (api) => {
	api.on("context", (event) => ({
		messages: [
			...event.messages,
			{ role: "custom", customType: "status", content: "Build #7 is running.", display: false, timestamp: Date.now() },
		],
	}));
};
// #endregion context-note

test("context: what a handler returns is sent with this request only", async () => {
	const { transport, agent } = await run(
		[buildStatus],
		[{ toolCalls: [{ name: "echo", arguments: { text: "a" } }] }, "done"],
	);
	// The model saw the line in both requests of the run...
	for (const request of transport.requests) {
		assert.equal(messageText(request.messages.at(-1) as AgentMessage), "Build #7 is running.");
	}
	// ...and the conversation the agent keeps does not contain it.
	assert.deepEqual(texts(agent.messages, "custom"), []);
});
test("context and context_with_system: the first has no system messages, the second has them and is sent as returned", async () => {
	const seen: string[][] = [];
	const trim: Extension = (api) => {
		api.on("context", (event) => {
			seen.push(roles(event.messages));
			// Editing the list in place works too.
			event.messages.push({ role: "user", content: "extra", timestamp: Date.now() });
		});
		api.on("context_with_system", (event) => {
			seen.push(roles(event.messages));
			return {
				messages: event.messages.filter((message) => message.role !== "user" || messageText(message) !== "hello"),
			};
		});
	};
	const { transport } = await run([trim], ["ok"]);
	assert.deepEqual(seen, [["user"], ["system", "user", "user"]]);
	assert.deepEqual(roles(transport.requests[0].messages), ["system", "user"]);
	assert.deepEqual(texts(transport.requests[0].messages, "user"), ["extra"]);
});

test("prepare_request: routes one request to another model or transport; the agent's own stay", async () => {
	const other = scriptedTransport(["from the other transport"]);
	const route: Extension = (api) => {
		api.on("prepare_request", () => ({ model: "small" }));
		// The second handler sees the first one's choice and adds its own.
		api.on("prepare_request", (event) => (event.model === "small" ? { transport: other } : undefined));
	};
	const { transport, agent } = await run([route], []);
	assert.equal(transport.requests.length, 0);
	assert.equal(other.requests[0].model, "small");
	assert.equal(agent.model, "scripted");
	assert.deepEqual(texts(agent.messages, "assistant"), ["from the other transport"]);
});

test("message_end: a replacement of the same role is what gets logged; another role is ignored", async () => {
	const sign: Extension = (api) => {
		api.on("message_end", (event) => {
			const message = event.message;
			if (message.role !== "assistant") return undefined;
			return { message: { ...message, content: [{ type: "text", text: `${messageText(message)} -- reviewed` }] } };
		});
		api.on("message_end", (event) =>
			event.message.role === "assistant"
				? { message: { role: "user", content: "not an assistant message", timestamp: Date.now() } }
				: undefined,
		);
	};
	const { agent, events } = await run([sign], ["fine"]);
	assert.deepEqual(texts(agent.messages, "assistant"), ["fine -- reviewed"]);
	const shown = events.find((event) => event.type === "assistant_message");
	assert.equal(shown?.type === "assistant_message" && messageText(shown.message), "fine -- reviewed");
});

// #region tool-call-guard
/** Rewrites the arguments of `echo` calls and refuses empty ones. */
const echoGuard: Extension = (api) => {
	api.on("tool_call", (event) => {
		if (event.toolName !== "echo" || typeof event.input.text !== "string") return undefined;
		// Rewrite arguments by editing event.input in place; a returned value cannot change them.
		event.input.text = event.input.text.trim();
		// Block the call: the tool does not run and the model reads the reason as an error result.
		if (event.input.text === "") return { block: true, reason: "echo needs some text" };
		return undefined;
	});
};
// #endregion tool-call-guard

test("tool_call: edits to event.input reach the tool, a block becomes the tool result", async () => {
	const script = [
		{
			toolCalls: [
				{ name: "echo", arguments: { text: "  padded  " } },
				{ name: "echo", arguments: { text: "   " } },
			],
		},
		"done",
	];
	const { echo, transport } = await run([echoGuard], script);
	assert.deepEqual(echo.runs, ["padded"]);
	assert.deepEqual(texts(transport.requests[1].messages, "toolResult"), ["padded", "echo needs some text"]);
});
test("tool_call: the first block wins; a blocked call skips the execution events and tool_result", async () => {
	const fired: string[] = [];
	const guards: Extension = (api) => {
		api.on("tool_call", () => ({ block: true, reason: "first" }));
		api.on("tool_call", () => {
			fired.push("second tool_call handler");
			return { block: true, reason: "second" };
		});
		api.on("before_tool_execution", () => void fired.push("before_tool_execution"));
		api.on("tool_execution_start", () => void fired.push("tool_execution_start"));
		api.on("tool_result", () => void fired.push("tool_result"));
		api.on(
			"message_end",
			(event) => void (event.message.role === "toolResult" && fired.push("message_end (toolResult)")),
		);
	};
	const { echo, agent } = await run([guards], [{ toolCalls: [{ name: "echo", arguments: { text: "a" } }] }, "done"]);
	assert.deepEqual(echo.runs, []);
	assert.deepEqual(texts(agent.messages, "toolResult"), ["first"]);
	assert.deepEqual(fired, ["message_end (toolResult)"]);
});

test("before_tool_execution: sees the final, frozen arguments; its reason is the result text as it is", async () => {
	let frozen = false;
	const gate: Extension = (api) => {
		api.on("tool_call", (event) => {
			event.input.text = "rewritten";
		});
		api.on("before_tool_execution", (event) => {
			frozen = Object.isFrozen(event.input);
			return event.input.text === "rewritten" ? { block: true, reason: "Not allowed here." } : undefined;
		});
	};
	const { echo, agent } = await run([gate], [{ toolCalls: [{ name: "echo", arguments: { text: "a" } }] }, "done"]);
	assert.equal(frozen, true);
	assert.deepEqual(echo.runs, []);
	assert.deepEqual(texts(agent.messages, "toolResult"), ["Not allowed here."]);
});

// #region tool-result-redact
/** Hides a word in every successful tool output before the model reads it. */
const redact: Extension = (api) => {
	api.on("tool_result", (event) => {
		if (event.isError) return undefined;
		const text = event.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		if (!text.includes("hunter2")) return undefined;
		// Only the fields returned are replaced; the others stay as the tool left them.
		return { content: [{ type: "text", text: text.replaceAll("hunter2", "[redacted]") }] };
	});
};
// #endregion tool-result-redact

test("tool_result: the returned fields replace the tool's output", async () => {
	const script = [{ toolCalls: [{ name: "echo", arguments: { text: "password: hunter2" } }] }, "done"];
	const { transport, echo } = await run([redact], script);
	assert.deepEqual(echo.runs, ["password: hunter2"]);
	assert.deepEqual(texts(transport.requests[1].messages, "toolResult"), ["password: [redacted]"]);
});
test("tool_result: overrides chain, each handler seeing the previous one's result", async () => {
	const chain: Extension = (api) => {
		api.on("tool_result", () => ({ content: [{ type: "text", text: "one" }], isError: true }));
		api.on("tool_result", (event) => ({
			content: [{ type: "text", text: `${event.content.length} block, isError ${event.isError}` }],
		}));
	};
	const { agent } = await run([chain], [{ toolCalls: [{ name: "echo", arguments: { text: "a" } }] }, "done"]);
	const result = agent.messages.find((message) => message.role === "toolResult");
	assert.equal(result && messageText(result), "1 block, isError true");
	assert.equal(result?.role === "toolResult" && result.isError, true);
});

// #region turn-end-continue
/** After the first answer, appends a hidden message and asks the model for one more request. */
const secondLook: Extension = (api) => {
	let asked = false;
	// Once per prompt. agent_start would also reset it at each further run of the same prompt.
	api.on("before_agent_start", () => {
		asked = false;
	});
	api.on("turn_end", (event) => {
		if (asked || event.outcome !== "completed" || event.toolResults.length > 0) return undefined;
		asked = true;
		return {
			// `entries` replaces the list: start from event.entries to keep what earlier handlers drafted.
			entries: [
				...event.entries,
				{ type: "custom_message", customType: "second-look", content: "Check the answer once more.", display: false },
			],
			continue: true,
		};
	});
};
// #endregion turn-end-continue

test("turn_end: drafts are appended to the session and continue asks for one more request", async () => {
	const { transport, agent, events } = await run([secondLook], ["4", "Still 4."]);
	assert.equal(transport.requests.length, 2);
	assert.equal(messageText(transport.requests[1].messages.at(-1) as AgentMessage), "Check the answer once more.");
	assert.deepEqual(roles(agent.messages), ["system", "user", "assistant", "custom", "assistant"]);
	// The host is told about the appended message as a user_message event.
	assert.equal(events.filter((event) => event.type === "user_message").length, 1);
});

test("turn_end: when the host's finishTurn ends the run, continue is dropped and reported", async () => {
	const registry = await ExtensionRegistry.load([secondLook], { strict: true });
	const transport = scriptedTransport(["4"]);
	const agent = new Agent({
		model: { id: "scripted" },
		transport,
		extensions: registry,
		finishTurn: () => ({ action: "end" }),
	});
	for await (const _event of agent.prompt("hello")) {
		// drain
	}
	assert.equal(transport.requests.length, 1);
	// The entries were still written.
	assert.deepEqual(roles(agent.messages), ["user", "assistant", "custom"]);
	assert.deepEqual(reported(registry), [
		"turn_end: turn_end asked to continue, but the host's finishTurn ended the run",
	]);
});

test("turn_end: in a turn with tool results, continue changes nothing: the next request is made anyway", async () => {
	const again: Extension = (api) => {
		api.on("turn_end", (event) => (event.toolResults.length > 0 ? { continue: true } : undefined));
	};
	const { transport, registry } = await run(
		[again],
		[{ toolCalls: [{ name: "echo", arguments: { text: "a" } }] }, "done"],
	);
	assert.equal(transport.requests.length, 2);
	assert.deepEqual(reported(registry), []);
});

test("agent_before_settle: one more run per prompt, also when finishTurn ends the run", async () => {
	const oneMoreRun: Extension = (api) => {
		let asked = false;
		// Not agent_start: the run this handler asks for fires agent_start again, and it would ask forever.
		api.on("before_agent_start", () => {
			asked = false;
		});
		api.on("agent_before_settle", () => {
			if (asked) return undefined;
			asked = true;
			return { entries: [{ type: "custom_message", customType: "nudge", content: "Anything else?" }], continue: true };
		});
	};
	const registry = await ExtensionRegistry.load([oneMoreRun], { strict: true });
	const transport = scriptedTransport(["first", "second", "third", "fourth"]);
	const agent = new Agent({
		model: { id: "scripted" },
		transport,
		extensions: registry,
		finishTurn: () => ({ action: "end" }),
	});
	for (const prompt of ["one", "two"]) {
		for await (const _event of agent.prompt(prompt)) {
			// drain
		}
	}
	assert.equal(transport.requests.length, 4);
	assert.deepEqual(roles(agent.messages), [
		"user",
		"assistant",
		"custom",
		"assistant",
		"user",
		"assistant",
		"custom",
		"assistant",
	]);
});
test("turn_end: continue without anything new for the model to answer is refused and reported", async () => {
	const again: Extension = (api) => {
		api.on("turn_end", () => ({ continue: true }));
	};
	const { transport, registry } = await run([again], ["only once"]);
	assert.equal(transport.requests.length, 1);
	assert.deepEqual(reported(registry), ["turn_end: turn_end requested continuation without runnable model context"]);
});

test("turn_end: a failed turn runs again once its request would be a different one", async () => {
	// The usual way: take the failed reply out of the model context, then ask for the turn again.
	let retried = false;
	const retryOnce: Extension = (api) => {
		api.on("turn_end", async (event, ctx) => {
			if (event.outcome !== "error" || retried) return undefined;
			retried = true;
			await ctx.appendContextEdit?.(event.messageEntryId, null);
			return { continue: true };
		});
	};
	const clean = await run([retryOnce], [{ error: "503" }, "ok"]);
	assert.deepEqual(roles(clean.transport.requests[1].messages), ["system", "user"]);
	// The failed reply stays in the session log; only the model context leaves it out.
	assert.deepEqual(texts(clean.agent.messages, "assistant"), ["ok"]);

	// Appending a message also changes the request. A failed reply is never sent, wherever it is.
	let nudged = false;
	const nudge: Extension = (api) => {
		api.on("turn_end", (event) => {
			if (event.outcome !== "error" || nudged) return undefined;
			nudged = true;
			return { entries: [{ type: "custom_message", customType: "nudge", content: "Try again." }], continue: true };
		});
	};
	const kept = await run([nudge], [{ error: "503" }, "ok"]);
	assert.deepEqual(roles(kept.transport.requests[1].messages), ["system", "user", "custom"]);
	assert.deepEqual(roles(kept.agent.messages), ["system", "user", "assistant", "custom", "assistant"]);

	// With neither, the request to run again is refused and reported.
	const bare: Extension = (api) => {
		api.on("turn_end", (event) => (event.outcome === "error" ? { continue: true } : undefined));
	};
	const refused = await run([bare], [{ error: "503" }]);
	assert.equal(refused.transport.requests.length, 1);
	assert.deepEqual(reported(refused.registry), [
		"turn_end: turn_end asked to run an errored turn again without changing its request: omit the failed reply or append a message",
	]);
});

test("a tool marked sequential: each call is checked, run and committed before the next one starts", async () => {
	const order: string[] = [];
	const watch: Extension = (api) => {
		api.on("tool_call", (event) => void order.push(`tool_call ${event.toolCallId}`));
		api.on("tool_result", (event) => void order.push(`tool_result ${event.toolCallId}`));
	};
	const registry = await ExtensionRegistry.load([watch], { strict: true });
	const slow = (executionMode?: "sequential"): Tool => ({
		...echoTool(),
		...(executionMode ? { executionMode } : {}),
	});
	const twoCalls = () =>
		scriptedTransport([
			{
				toolCalls: [
					{ name: "echo", arguments: { text: "a" } },
					{ name: "echo", arguments: { text: "b" } },
				],
			},
			"done",
		]);
	const parallel = new Agent({
		model: { id: "scripted" },
		transport: twoCalls(),
		tools: [slow()],
		extensions: registry,
	});
	for await (const _event of parallel.prompt("go")) {
		// drain
	}
	assert.deepEqual(order, ["tool_call call_1", "tool_call call_2", "tool_result call_1", "tool_result call_2"]);

	order.length = 0;
	const other = await ExtensionRegistry.load([watch], { strict: true });
	const sequential = new Agent({
		model: { id: "scripted" },
		transport: twoCalls(),
		tools: [slow("sequential")],
		extensions: other,
	});
	for await (const _event of sequential.prompt("go")) {
		// drain
	}
	assert.deepEqual(order, ["tool_call call_1", "tool_result call_1", "tool_call call_2", "tool_result call_2"]);
});

test("a model channel that throws before it returns a stream rejects prompt(); a failing stream does not", async () => {
	const registry = await ExtensionRegistry.load([], { strict: true });
	const throwsAtOnce = Object.assign(
		(): never => {
			throw new Error("no route to the model");
		},
		{ provider: "example", api: "example" },
	);
	const agent = new Agent({ model: { id: "scripted" }, transport: throwsAtOnce, extensions: registry });
	await assert.rejects(async () => {
		for await (const _event of agent.prompt("hello")) {
			// drain
		}
	}, /no route to the model/);
	assert.equal(agent.isIdle, true);

	// A request that fails while its stream is read ends the run with an error reply instead.
	const failing = await run([], [{ error: "503" }]);
	const last = failing.events.filter((event) => event.type === "assistant_message").at(-1);
	assert.equal(last?.message.stopReason, "error");
});

test("message_start and message_end: fired for a message an extension sends while the agent is idle, too", async () => {
	let api!: ExtensionAPI;
	const seen: string[] = [];
	const watch: Extension = (extensionApi) => {
		api = extensionApi;
		api.on("message_end", (event) => void seen.push(event.message.role));
	};
	const { agent } = await run([watch], ["ok"]);
	assert.deepEqual(seen, ["user", "assistant"]);
	// Idle: the handlers see the message, then it is written to the session.
	api.sendMessage({ customType: "note", content: "written while idle" });
	await agent.flush();
	assert.deepEqual(texts(agent.messages, "custom"), ["written while idle"]);
	assert.deepEqual(seen, ["user", "assistant", "custom"]);
});

test("turn_end: a later handler's entries replace the earlier one's unless it starts from event.entries", async () => {
	const drafts: Extension = (api) => {
		api.on("turn_end", () => ({ entries: [{ type: "custom", customType: "first", data: 1 }], continue: true }));
		api.on("turn_end", (event) => ({
			entries: [{ type: "custom", customType: "second", data: event.entries.length }],
			continue: false,
		}));
	};
	const { agent, transport } = await run([drafts], ["ok"]);
	const custom = agent
		.sessionManager()
		.getEntries()
		.flatMap((entry) => (entry.type === "custom" ? [`${entry.customType}:${JSON.stringify(entry.data)}`] : []));
	assert.deepEqual(custom, ["second:1"]);
	// The last handler that set `continue` decides.
	assert.equal(transport.requests.length, 1);
});

test("ctx.writer.appendEntry during a run lands at once, where the log is; turn_end entries after the turn", async () => {
	const audit: Extension = (api) => {
		api.on("tool_call", (event, ctx) => {
			ctx.writer.appendEntry("seen-call", { toolName: event.toolName });
		});
		api.on("turn_end", (event) =>
			event.toolResults.length > 0 ? { entries: [{ type: "custom", customType: "turn-summary" }] } : undefined,
		);
	};
	const { agent } = await run([audit], [{ toolCalls: [{ name: "echo", arguments: { text: "a" } }] }, "done"]);
	const log = agent
		.sessionManager()
		.getEntries()
		.map((entry) => (entry.type === "custom" ? entry.customType : entry.type === "message" ? entry.message.role : ""));
	assert.deepEqual(log.slice(log.indexOf("user")), [
		"user",
		"assistant",
		"seen-call",
		"toolResult",
		"turn-summary",
		"assistant",
	]);
});

test("agent_before_settle: fires after agent_end; continue starts another run inside the same prompt", async () => {
	const order: string[] = [];
	let nudged = false;
	const followThrough: Extension = (api) => {
		api.on("agent_start", () => void order.push("agent_start"));
		api.on("agent_end", () => void order.push("agent_end"));
		api.on("agent_settled", () => void order.push("agent_settled"));
		api.on("agent_before_settle", (event) => {
			order.push(`agent_before_settle (${event.outcome})`);
			if (nudged) return undefined;
			nudged = true;
			return {
				entries: [{ type: "custom_message", customType: "nudge", content: "Anything else?" }],
				continue: true,
			};
		});
	};
	const { transport, events } = await run([followThrough], ["first", "second"]);
	assert.equal(transport.requests.length, 2);
	assert.deepEqual(order, [
		"agent_start",
		"agent_end",
		"agent_before_settle (completed)",
		"agent_start",
		"agent_end",
		"agent_before_settle (completed)",
		"agent_settled",
	]);
	// The host sees agent_end once per run and agent_settled once per prompt.
	assert.deepEqual(
		events.map((event) => event.type).filter((type) => type.startsWith("agent_")),
		["agent_end", "agent_end", "agent_settled"],
	);
});

test("agent_end: a message sent from the handler starts another run, so send it at most once", async () => {
	let runs = 0;
	const summary: Extension = (api) => {
		api.on("agent_end", (_event, ctx) => {
			// Without this condition every run would queue a message that starts the next run.
			if (++runs > 1) return;
			ctx.writer.sendMessage({ customType: "summary", content: "Summarize in one line." }, { deliverAs: "followUp" });
		});
	};
	const { transport } = await run([summary], ["answer", "summary"]);
	assert.equal(runs, 2);
	assert.equal(transport.requests.length, 2);
});

test("model_select: fires for an extension's setModel; before may cancel or rewrite, after only observes", async () => {
	let api!: ExtensionAPI;
	const phases: string[] = [];
	const policy: Extension = (extensionApi) => {
		api = extensionApi;
		api.on("model_select", (event) => {
			phases.push(`${event.phase}: ${event.currentModel} -> ${event.selectedModel}`);
			if (event.phase !== "before") return undefined;
			if (event.requestedModel === "forbidden") return { cancel: true, reason: "not on the list" };
			return event.requestedModel === "latest" ? { model: "model-9" } : undefined;
		});
	};
	const { agent } = await run([policy], ["ok"]);
	assert.equal(await api.setModel("forbidden"), false);
	assert.equal(agent.model, "scripted");
	assert.equal(await api.setModel("latest"), true);
	assert.equal(agent.model, "model-9");
	assert.deepEqual(phases, [
		"before: scripted -> forbidden",
		"before: scripted -> latest",
		"after: scripted -> model-9",
	]);
	// The host's own agent.setModel() switches directly and fires nothing.
	agent.setModel("host-choice");
	assert.equal(phases.length, 3);
});

// #region define-event
/** The event's types, added to the kernel's event map so that api.on("deploy_finished", ...) is typed. */
interface DeployFinishedEvent {
	type: "deploy_finished";
	ok: boolean;
}
declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		deploy_finished: { event: DeployFinishedEvent; result: { note?: string } | undefined };
	}
}

/** Owns `deploy_finished`: defines it during setup and dispatches it with the channel it got back. */
function deployEvents(notes: string[]): Extension {
	return (api) => {
		const channel = api.defineEvent("deploy_finished");
		api.on("agent_end", async (_event, ctx) => {
			if (!channel) return;
			// This example dispatches the event twice to show both ways; an owner normally picks one.
			// notify(): every handler runs, results are ignored, a throwing handler is reported.
			await channel.notify({ type: "deploy_finished", ok: true }, ctx);
			// handlers() + guarded(): the owner decides what the results mean.
			for (const handler of channel.handlers()) {
				const result = await channel.guarded(() => handler({ type: "deploy_finished", ok: true }, ctx));
				if (result?.note) notes.push(result.note);
			}
		});
	};
}

/** Another extension subscribes like to any kernel event. */
const deployListener: Extension = (api) => {
	api.on("deploy_finished", (event) => ({ note: event.ok ? "deploy succeeded" : "deploy failed" }));
};
// #endregion define-event

test("defineEvent: the owner dispatches, other extensions subscribe with api.on", async () => {
	const notes: string[] = [];
	const { registry } = await run([deployEvents(notes), deployListener], ["ok"]);
	assert.deepEqual(notes, ["deploy succeeded"]);
	assert.equal(registry.eventOwner("deploy_finished"), "extension #1");
	assert.deepEqual(registry.undefinedEvents(), []);
});

test("defineEvent: a name that is taken gives undefined and a warning; an undefined name is listed", async () => {
	let second: unknown = "unset";
	const registry = await ExtensionRegistry.load([
		(api) => void api.defineEvent("deploy_finished"),
		(api) => {
			second = api.defineEvent("deploy_finished");
			(api.on as (name: string, handler: () => void) => void)("depoly_finished", () => {});
		},
	]);
	assert.equal(second, undefined);
	assert.deepEqual(registry.warnings, ['Event "deploy_finished" conflicts with extension #1']);
	assert.deepEqual(registry.undefinedEvents(), ["depoly_finished"]);
	await registry.close();
});

// #region event-bus
/** api.events: plain publish and subscribe between the extensions of one registry, no ctx, no results. */
const publisher: Extension = (api) => {
	api.on("tool_execution_end", (event) => {
		api.events.emit("echo:done", { toolName: event.toolName, isError: event.result.isError === true });
	});
};

function subscriber(seen: unknown[]): Extension {
	return (api) => {
		const off = api.events.on("echo:done", (data) => {
			seen.push(data);
		});
		api.onDispose(off);
	};
}
// #endregion event-bus

test("api.events: handlers run synchronously in subscription order; a throwing one is reported", async () => {
	const seen: unknown[] = [];
	const faulty: Extension = (api) => {
		api.events.on("echo:done", () => {
			throw new Error("listener failed");
		});
	};
	const script = [{ toolCalls: [{ name: "echo", arguments: { text: "a" } }] }, "done"];
	const { registry } = await run([publisher, faulty, subscriber(seen)], script);
	assert.deepEqual(seen, [{ toolName: "echo", isError: false }]);
	assert.deepEqual(reported(registry), ["events:echo:done: listener failed"]);
	// The host can listen on the same bus.
	const fromHost: unknown[] = [];
	registry.events.on("echo:done", (data) => fromHost.push(data));
	registry.events.emit("echo:done", "from the host");
	assert.deepEqual(fromHost, ["from the host"]);
});

test("handlers get the extension context as their second argument", async () => {
	let ctx: ExtensionContext | undefined;
	let idleDuringTheRun: boolean | undefined;
	const peek: Extension = (api) => {
		api.on("turn_start", (_event, context) => {
			ctx = context;
			idleDuringTheRun = context.isIdle?.();
		});
	};
	await run([peek], ["ok"]);
	assert.equal(ctx?.model, "scripted");
	assert.equal(typeof ctx?.writer?.sendMessage, "function");
	assert.equal(typeof ctx?.tasks?.register, "function");
	// The context is a live view of the agent, not a snapshot taken for the handler.
	assert.equal(idleDuringTheRun, false);
	assert.equal(ctx?.isIdle?.(), true);
});
