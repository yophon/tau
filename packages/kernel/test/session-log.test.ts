// P113: the session log contract (AgentLog). A log with only the three required members — messages,
// record, flushWrites — answers prompts, runs tools and cancels as the default Agent does; what needs
// an optional member it lacks is refused with TauError("unsupported") or takes the documented degrade
// path, and nothing is written or dropped on the way; a log that adds members gets the entries they
// back; an interrupted batch is recovered by the agent when the log has no recovery of its own.
// Review fixes: a log that never calls onRecorded is confirmed by the agent; nextTurn messages a failed
// write left behind go back to their queue; a factory may call onBranchLoaded before it returns; a move
// cancelled while it waited for the writer does not move.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AgentCore,
	type AgentLog,
	createSessionLog,
	type LoopFactory,
	type LoopPorts,
	type SessionFactory,
} from "../src/compose.ts";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	type ExtensionAPI,
	type ExtensionContext,
	ExtensionRegistry,
	emptyUsage,
	InMemorySessionStore,
	messageText,
	type SessionEntry,
	SessionRecorder,
	TauError,
	type Tool,
	type ToolCall,
	type TransportRequest,
	textResult,
} from "../src/index.ts";
import { batchToolExecution, createTurnLoop } from "../src/standard.ts";
import { fakePlatform, seededRandomBytes } from "./helpers.ts";

interface Reply {
	text: string;
	toolCalls?: ToolCall[];
	/** Stream the text, then wait for the run's abort. */
	hang?: boolean;
}

function scripted(replies: Reply[], seen: TransportRequest[] = []): ChatTransport {
	const transport = async function* (request: TransportRequest): AsyncGenerator<ChatStreamEvent> {
		seen.push(request);
		const reply = replies.shift() ?? { text: "done" };
		yield { type: "text_delta", delta: reply.text };
		if (reply.hang) {
			await new Promise<void>((resolve) => request.signal?.addEventListener("abort", resolve, { once: true }));
			throw new TauError("aborted", "Request aborted");
		}
		for (const toolCall of reply.toolCalls ?? []) yield { type: "tool_call", toolCall };
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: reply.text }, ...(reply.toolCalls ?? [])],
			api: "script",
			provider: "script",
			model: request.model ?? "unknown",
			usage: emptyUsage(),
			stopReason: reply.toolCalls?.length ? "toolUse" : "stop",
			timestamp: Date.now(),
		};
		yield { type: "response_end", message };
	} as ChatTransport;
	transport.provider = "script";
	transport.api = "script";
	return transport;
}

async function collect(run: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

const unsupported =
	(member: keyof AgentLog) =>
	(error: unknown): boolean =>
		error instanceof TauError && error.code === "unsupported" && error.message.includes(` ${member} `);

const call: ToolCall = { type: "toolCall", id: "c1", name: "echo", arguments: {} };
const echo: Tool = {
	name: "echo",
	description: "echo",
	parameters: { type: "object", properties: {} },
	execute: async () => textResult("echoed"),
};

type Draft = Parameters<NonNullable<AgentLog["appendEntry"]>>[0];

/** What a test reads back from a log it built. */
interface Probe {
	/** Every message record() stored, in order. */
	readonly written: AgentMessage[];
	/** Every draft appendEntry() stored (a log built with `entries`). */
	readonly drafts: Draft[];
	/** The next record() rejects with this, once. */
	failNext?: Error;
	/** The next record() of a message this matches rejects, once. */
	failOn?: (message: AgentMessage) => boolean;
	recoveries: number;
}

/**
 * A session log of the three required members over an array, as a host that stores messages only would
 * write it. `background`, `entries` and `recovery` add those optional members; `silent` leaves
 * onRecorded uncalled, as the shortest correct log does.
 */
function arrayLog(
	more: { background?: boolean; entries?: boolean; recovery?: boolean; silent?: boolean } = {},
	probe: Probe = { written: [], drafts: [], recoveries: 0 },
): { session: SessionFactory; probe: Probe } {
	const session: SessionFactory = ({ seed }) => {
		let messages: readonly AgentMessage[] = Object.freeze([...seed]);
		let failure: Error | undefined;
		const log: AgentLog = {
			get messages() {
				return messages;
			},
			async record(message, onRecorded) {
				const failing = probe.failNext;
				if (failing) {
					probe.failNext = undefined;
					throw failing;
				}
				if (probe.failOn?.(message)) {
					probe.failOn = undefined;
					throw new Error("disk full");
				}
				messages = Object.freeze([...messages, message]);
				probe.written.push(message);
				if (!more.silent) onRecorded?.();
				return String(messages.length);
			},
			async flushWrites() {
				// Let the writes handed to background() settle (they resolve within a microtask here).
				await Promise.resolve();
				const failed = failure;
				failure = undefined;
				if (failed) throw failed;
			},
			...(more.background
				? {
						background(write: Promise<unknown>) {
							write.catch((error: unknown) => {
								failure ??= error as Error;
							});
						},
					}
				: {}),
			...(more.entries
				? {
						async appendEntry(draft: Draft) {
							probe.drafts.push(draft);
						},
					}
				: {}),
			...(more.recovery
				? {
						async recoverInterruptedBatch() {
							probe.recoveries++;
						},
					}
				: {}),
		};
		return log;
	};
	return { session, probe };
}

const roles = (messages: readonly AgentMessage[]): string[] => messages.map((message) => message.role);

/** No assistant turn in a request is left with a tool call that has no result. */
function assertPaired(request: TransportRequest): void {
	const answered = new Set(request.messages.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : [])));
	for (const message of request.messages) {
		if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") continue;
		for (const block of message.content) {
			if (block.type === "toolCall") assert.ok(answered.has(block.id), `tool call ${block.id} has no result`);
		}
	}
}

test("P113: a log of the three required members runs a prompt with tools, event for event like the default Agent", async () => {
	const script = (): Reply[] => [{ text: "calling", toolCalls: [call] }, { text: "done" }];
	const seen: TransportRequest[] = [];
	const { session, probe } = arrayLog();
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted(script(), seen), tools: [echo], systemPrompt: "be brief" },
		{ loop: createTurnLoop, session, tools: batchToolExecution },
	);
	const events = await collect(agent.prompt("hi"));

	assert.deepEqual(roles(agent.messages), ["system", "user", "assistant", "toolResult", "assistant"]);
	assert.equal(messageText(agent.messages.at(-1) as AgentMessage), "done");
	assert.deepEqual(probe.written, [...agent.messages], "every message of the conversation went through record()");
	assert.equal(seen.length, 2);
	assert.deepEqual(roles(seen[1].messages).slice(-3), ["user", "assistant", "toolResult"]);
	assert.deepEqual(events.at(-1), { type: "agent_settled", aborted: false });

	const standard = new Agent({
		model: { id: "m" },
		transport: scripted(script()),
		tools: [echo],
		systemPrompt: "be brief",
	});
	const expected = await collect(standard.prompt("hi"));
	assert.deepEqual(
		events.map((event) => event.type),
		expected.map((event) => event.type),
	);
	assert.deepEqual(roles(agent.messages), roles(standard.messages));

	// A second prompt continues the same log.
	await collect(agent.prompt("again"));
	assert.deepEqual(roles(agent.messages).slice(-2), ["user", "assistant"]);
	assert.equal(seen[2].messages.filter((message) => message.role === "user").length, 2);
});

test("P113: the three required members are enough to cancel a run and to prompt again", async () => {
	const seen: TransportRequest[] = [];
	const { session } = arrayLog();
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted([{ text: "thinking", hang: true }, { text: "after" }], seen) },
		{ loop: createTurnLoop, session },
	);
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt("hi")) {
		events.push(event);
		if (event.type === "text_delta") agent.abort();
	}
	assert.deepEqual(events.at(-1), { type: "agent_settled", aborted: true });
	assert.equal(agent.isIdle, true);
	const aborted = agent.messages.at(-1) as AssistantMessage;
	assert.equal(aborted.role, "assistant");
	assert.equal(aborted.stopReason, "aborted");

	const next = await collect(agent.prompt("go on"));
	assert.deepEqual(next.at(-1), { type: "agent_settled", aborted: false });
	assert.equal(messageText(agent.messages.at(-1) as AgentMessage), "after");
	assertPaired(seen[1]);
});

test("P113: a consumer that stops mid-batch leaves a log the next prompt can continue", async () => {
	const waiting: Tool = {
		...echo,
		execute: (_args, signal) =>
			new Promise((resolve) => signal?.addEventListener("abort", () => resolve(textResult("stopped")), { once: true })),
	};
	const seen: TransportRequest[] = [];
	const { session } = arrayLog();
	const agent = new AgentCore(
		{
			model: { id: "m" },
			transport: scripted([{ text: "calling", toolCalls: [call] }, { text: "after" }], seen),
			tools: [waiting],
		},
		{ loop: createTurnLoop, session, tools: batchToolExecution },
	);
	for await (const event of agent.prompt("hi")) {
		if (event.type === "tool_start") break;
	}
	assert.equal(agent.isIdle, true);
	await collect(agent.prompt("go on"));
	assert.equal(messageText(agent.messages.at(-1) as AgentMessage), "after");
	assertPaired(seen[1]);
	assert.equal(agent.messages.filter((message) => message.role === "toolResult").length, 1);
});

test("P113: without recoverInterruptedBatch the agent records the results an interrupted batch owes, once", async () => {
	const interrupted: AgentMessage[] = [
		{ role: "user", content: "run it", timestamp: 1 },
		{
			role: "assistant",
			content: [{ type: "text", text: "calling" }, call, { ...call, id: "c2" }],
			api: "script",
			provider: "script",
			model: "m",
			usage: emptyUsage(),
			stopReason: "toolUse",
			timestamp: 2,
		},
		{ role: "toolResult", toolCallId: "c2", toolName: "echo", content: [], isError: false, timestamp: 3 },
	];
	const seen: TransportRequest[] = [];
	const { session, probe } = arrayLog();
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted([], seen), tools: [echo], initialMessages: interrupted },
		{ loop: createTurnLoop, session, tools: batchToolExecution },
	);
	await collect(agent.prompt("what happened?"));

	const recovered = probe.written[0];
	assert.equal(recovered.role, "toolResult");
	assert.ok(recovered.role === "toolResult" && recovered.toolCallId === "c1" && recovered.isError);
	assert.match(messageText(recovered), /unknown after interruption/);
	assertPaired(seen[0]);

	await collect(agent.prompt("and now?"));
	assert.equal(
		agent.messages.filter((message) => message.role === "toolResult").length,
		2,
		"recovered once, not again",
	);

	// A log with its own recovery is asked instead, and the agent writes nothing for it.
	const own = arrayLog({ recovery: true });
	const resumed = new AgentCore(
		{ model: { id: "m" }, transport: scripted([]), initialMessages: interrupted.slice(0, 1) },
		{ loop: createTurnLoop, session: own.session },
	);
	await collect(resumed.resume());
	assert.equal(own.probe.recoveries, 1);
	assert.deepEqual(roles(own.probe.written), ["assistant"]);
});

test("P113: what needs an optional member the log lacks is refused as unsupported, and nothing is written", async () => {
	let api: ExtensionAPI | undefined;
	const registry = await ExtensionRegistry.load([
		(extensionApi) => {
			api = extensionApi;
		},
	]);
	const { session, probe } = arrayLog();
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted([{ text: "first" }]), extensions: registry },
		{ loop: createTurnLoop, session },
	);
	await collect(agent.prompt("hi"));
	const written = probe.written.length;
	const usage = { kind: "aside", provider: "script", model: "m", usage: emptyUsage() };

	// The host's entries.
	assert.throws(() => agent.sessionManager(), unsupported("sessionManager"));
	assert.throws(() => agent.getSessionUsage(), unsupported("sessionUsage"));
	assert.equal(agent.entryIdOf(agent.messages[0]), undefined, "a log without entry ids knows none");
	await assert.rejects(agent.setSessionName("name"), unsupported("appendEntry"));
	await assert.rejects(agent.setLabel("1", "label"), unsupported("sessionManager"));
	await assert.rejects(agent.appendUsage(usage), unsupported("appendEntry"));
	await assert.rejects(
		agent.appendCompaction({ summary: "s", firstKeptEntryId: "1", tokensBefore: 1 }),
		unsupported("appendCompaction"),
	);
	await assert.rejects(agent.appendContextEdit("1", null), unsupported("appendContextEdit"));
	await assert.rejects(
		agent.moveLeaf(() => ({ leafId: null })),
		unsupported("moveLeaf"),
	);
	assert.equal(agent.isIdle, true, "a refused move never held the agent");

	// An extension's entries.
	assert.ok(api);
	const note = { customType: "note", content: "from a command", display: true };
	assert.throws(() => api?.sendMessage(note), unsupported("background"));
	assert.throws(() => api?.sendMessage(note, { triggerTurn: true }), unsupported("background"));
	assert.throws(() => api?.appendEntry("kind", { a: 1 }), unsupported("appendEntry"));
	assert.throws(() => api?.setLabel("1", "label"), unsupported("sessionManager"));
	await assert.rejects(async () => api?.setSessionName("name"), unsupported("appendEntry"));
	assert.equal(api.getSessionName(), undefined);

	// The context has no member the log cannot back: an extension degrades as on a context without an agent.
	const ctx: ExtensionContext = agent.extensionContext();
	assert.equal(ctx.sessionManager, undefined);
	assert.equal(ctx.appendUsage, undefined);
	assert.equal(ctx.appendCompaction, undefined);
	assert.equal(ctx.appendContextEdit, undefined);
	assert.equal(typeof ctx.nextRequest, "function");

	await agent.flush();
	assert.equal(probe.written.length, written, "a refused entry wrote nothing");
	assert.equal(agent.isIdle, true);

	// verifyTranscript follows the log: off by default (the run above), refused when asked for.
	assert.throws(
		() =>
			new AgentCore(
				{ model: { id: "m" }, transport: scripted([]), verifyTranscript: true },
				{ loop: createTurnLoop, session: arrayLog().session },
			),
		unsupported("assertTranscriptMatchesLog"),
	);
});

test("P113: a log without background writes still takes queued messages, and a model switch needs no entry", async () => {
	let api: ExtensionAPI | undefined;
	const registry = await ExtensionRegistry.load([
		(extensionApi) => {
			api = extensionApi;
			// While the loop runs, sendMessage is queued input: committed through record(), no background write.
			let steered = false;
			extensionApi.on("turn_start", () => {
				if (steered) return;
				steered = true;
				extensionApi.sendMessage({ customType: "note", content: "steered", display: true });
			});
		},
	]);
	const seen: TransportRequest[] = [];
	const { session, probe } = arrayLog();
	const agent = new AgentCore(
		{
			model: { id: "m" },
			transport: scripted([{ text: "one" }, { text: "two" }, { text: "three" }], seen),
			extensions: registry,
		},
		{ loop: createTurnLoop, session },
	);
	// Held for the next turn: it lands with that run's writes.
	api?.sendMessage({ customType: "note", content: "held", display: true }, { deliverAs: "nextTurn" });
	await collect(agent.prompt("hi"));
	const notes = agent.messages.flatMap((message) => (message.role === "custom" ? [message.content] : []));
	assert.ok(notes.includes("held") && notes.includes("steered"), `queued messages were logged: ${notes.join(", ")}`);

	// The log's own notes of a switch are skipped (it takes no entries); the switch takes effect.
	const before = probe.written.length;
	agent.setModel("m2");
	agent.setThinkingLevel("high");
	await agent.flush();
	assert.equal(probe.written.length, before);
	assert.equal(agent.model, "m2");
	await collect(agent.prompt("again"));
	assert.equal(seen.at(-1)?.model, "m2");
	assert.equal(seen.at(-1)?.thinkingLevel, "high");
});

test("P113: a custom loop's session port refuses what the log lacks and recovers through the agent", async () => {
	const outcomes: unknown[] = [];
	const loop: LoopFactory = (ports: LoopPorts) => ({
		prompt: async function* () {
			for (const attempt of [
				() => ports.session.appendCustom("kind", 1),
				() => ports.session.assertTranscriptMatchesLog(),
				() => ports.session.recoverInterruptedBatch(),
			]) {
				outcomes.push(
					await attempt().then(
						() => "ok",
						(error: unknown) => error,
					),
				);
			}
			return "completed" as const;
		},
		// biome-ignore lint/correctness/useYield: nothing to resume
		resume: async function* () {
			return "completed" as const;
		},
	});
	const { session, probe } = arrayLog();
	const agent = new AgentCore({ model: { id: "m" }, transport: scripted([]) }, { loop, session });
	await collect(agent.prompt("hi"));
	assert.ok(unsupported("appendEntry")(outcomes[0]));
	assert.ok(unsupported("assertTranscriptMatchesLog")(outcomes[1]));
	assert.equal(outcomes[2], "ok");
	assert.deepEqual(probe.written, []);
});

test("P113: a log that adds background writes and entries backs the entries they are for", async () => {
	let api: ExtensionAPI | undefined;
	const registry = await ExtensionRegistry.load([
		(extensionApi) => {
			api = extensionApi;
		},
	]);
	const { session, probe } = arrayLog({ background: true, entries: true });
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted([]), extensions: registry },
		{ loop: createTurnLoop, session },
	);
	assert.ok(api);

	api.sendMessage({ customType: "note", content: "idle", display: true });
	await agent.flush();
	assert.deepEqual(roles(agent.messages), ["custom"]);

	api.appendEntry("kind", { a: 1 });
	await agent.setSessionName("name");
	await agent.appendUsage({ kind: "aside", provider: "script", model: "m", usage: emptyUsage() });
	agent.setModel("m2");
	agent.setThinkingLevel("none");
	await agent.flush();
	assert.deepEqual(probe.drafts, [
		{ type: "custom", customType: "kind", data: { a: 1 } },
		{ type: "session_info", name: "name" },
		{ type: "usage", kind: "aside", provider: "script", model: "m", usage: emptyUsage() },
		{ type: "model_change", provider: "script", modelId: "m2" },
		{ type: "thinking_level_change", thinkingLevel: "off" },
	]);
	assert.equal(typeof agent.extensionContext().appendUsage, "function");

	// Still no view of the session: labels stay refused, by the member they need.
	assert.throws(() => api?.setLabel("1", "label"), unsupported("sessionManager"));

	// A background write that fails is the log's to report at the next flush — not lost, not thrown late elsewhere.
	probe.failNext = new Error("disk full");
	api.sendMessage({ customType: "note", content: "lost?", display: true });
	await assert.rejects(agent.flush(), /disk full/);
	await agent.flush();
	assert.deepEqual(roles(agent.messages), ["custom"]);
});

test("P113: createSessionLog has every member of the contract", () => {
	// Exhaustive by type: a member added to AgentLog must be listed here.
	const members: Record<keyof AgentLog, "required" | "optional"> = {
		messages: "required",
		record: "required",
		flushWrites: "required",
		background: "optional",
		appendEntry: "optional",
		sessionManager: "optional",
		entryIdOf: "optional",
		sessionUsage: "optional",
		appendCompaction: "optional",
		appendContextEdit: "optional",
		moveLeaf: "optional",
		activePath: "optional",
		assertTranscriptMatchesLog: "optional",
		recoverInterruptedBatch: "optional",
	};
	const log: Required<AgentLog> = createSessionLog({
		session: undefined,
		seed: [],
		platform: fakePlatform([]),
		onBranchLoaded() {},
	});
	for (const member of Object.keys(members) as (keyof AgentLog)[]) {
		assert.notEqual(log[member], undefined, `createSessionLog().${member}`);
	}
	assert.equal(Object.values(members).filter((kind) => kind === "required").length, 3);
	assert.equal(Object.keys(members).length, 14);
});

const texts = (messages: readonly AgentMessage[], role: "user" | "custom"): string[] =>
	messages.flatMap((message) => (message.role === role ? [messageText(message)] : []));

test("P113: a log that never calls onRecorded gets steer() and a follow-up written once each", async () => {
	const { session, probe } = arrayLog({ silent: true });
	let queued = false;
	const agent: AgentCore = new AgentCore(
		{
			model: { id: "m" },
			maxTurnsPerPrompt: 6,
			transport: async function* (request) {
				if (!queued) {
					queued = true;
					await agent.steer("steered");
					await agent.followUp("followed");
				}
				yield* scripted([{ text: "ok" }])(request);
			},
		},
		{ loop: createTurnLoop, session },
	);
	const delivered: string[] = [];
	for await (const event of agent.prompt("hi")) {
		if (event.type === "user_message") delivered.push(messageText(event.message));
		// Unfixed, the same input is committed again and again: stop instead of filling the heap.
		if (delivered.length > 4) break;
	}
	assert.deepEqual(delivered, ["steered", "followed"]);
	assert.deepEqual(texts(probe.written, "user"), ["hi", "steered", "followed"]);
	assert.equal(agent.hasQueuedMessages(), false);
});

test("P113: a custom loop's record() is confirmed once, whether or not the log calls onRecorded", async () => {
	for (const silent of [true, false]) {
		let confirmations = 0;
		const loop: LoopFactory = (ports: LoopPorts) => ({
			prompt: async function* () {
				await ports.session.record({ role: "user", content: "hi", timestamp: 1 }, () => {
					confirmations++;
				});
				yield { type: "agent_end", messages: ports.session.messages };
				return "completed" as const;
			},
			// biome-ignore lint/correctness/useYield: nothing to resume
			resume: async function* () {
				return "completed" as const;
			},
		});
		const agent = new AgentCore(
			{ model: { id: "m" }, transport: scripted([]) },
			{ loop, session: arrayLog({ silent }).session },
		);
		await collect(agent.prompt("hi"));
		assert.equal(confirmations, 1, silent ? "the agent confirmed for the log" : "the log's own confirmation");
	}
});

test("P113: a log may confirm before it resolves; the agent never confirms the same write twice", async () => {
	// onRecorded twice (a careless log) must not skip the next queued input.
	const session: SessionFactory = ({ seed }) => {
		let messages: readonly AgentMessage[] = [...seed];
		return {
			get messages() {
				return messages;
			},
			async record(message, onRecorded) {
				messages = [...messages, message];
				onRecorded?.();
				onRecorded?.();
				return String(messages.length);
			},
			async flushWrites() {},
		};
	};
	let queued = false;
	const agent: AgentCore = new AgentCore(
		{
			model: { id: "m" },
			maxTurnsPerPrompt: 6,
			steeringMode: "all",
			transport: async function* (request) {
				if (!queued) {
					queued = true;
					await agent.steer("one");
					await agent.steer("two");
				}
				yield* scripted([{ text: "ok" }])(request);
			},
		},
		{ loop: createTurnLoop, session },
	);
	await collect(agent.prompt("hi"));
	assert.deepEqual(texts(agent.messages, "user"), ["hi", "one", "two"]);
});

/** Two messages held for the next turn; the first one's write fails once. Returns the custom texts logged after a second prompt. */
async function heldAcrossFailure(
	build: (registry: ExtensionRegistry) => AgentCore,
	failOnce: () => void,
): Promise<string[]> {
	let api: ExtensionAPI | undefined;
	const registry = await ExtensionRegistry.load([
		(extensionApi) => {
			api = extensionApi;
		},
	]);
	const agent = build(registry);
	await agent.flush();
	api?.sendMessage({ customType: "note", content: "first", display: true }, { deliverAs: "nextTurn" });
	api?.sendMessage({ customType: "note", content: "second", display: true }, { deliverAs: "nextTurn" });
	failOnce();
	await assert.rejects(collect(agent.prompt("hi")), /disk full/);
	assert.deepEqual(texts(agent.messages, "custom"), [], "the failed write logged nothing");
	// Sent after the failure: it lands behind the two that went back.
	api?.sendMessage({ customType: "note", content: "third", display: true }, { deliverAs: "nextTurn" });
	await collect(agent.prompt("again"));
	return texts(agent.messages, "custom");
}

test("P113: nextTurn messages a failed write left uncommitted go back in order (minimal log)", async () => {
	const { session, probe } = arrayLog();
	const logged = await heldAcrossFailure(
		(extensions) =>
			new AgentCore({ model: { id: "m" }, transport: scripted([]), extensions }, { loop: createTurnLoop, session }),
		() => {
			probe.failOn = (message) => message.role === "custom";
		},
	);
	assert.deepEqual(logged, ["first", "second", "third"]);
});

test("P113: nextTurn messages a failed write left uncommitted go back in order (default log)", async () => {
	const store = new InMemorySessionStore({ id: "s", cwd: "/", timestamp: "2026-12-14T00:00:00Z" }, seededRandomBytes());
	const append = store.appendEntry.bind(store);
	let failing = false;
	store.appendEntry = async (entry) => {
		if (failing && entry.type === "custom_message") {
			failing = false;
			throw new Error("disk full");
		}
		await append(entry);
	};
	const logged = await heldAcrossFailure(
		(extensions) =>
			new Agent({
				model: { id: "m" },
				transport: scripted([]),
				extensions,
				session: SessionRecorder.attach(store, null),
			}),
		() => {
			failing = true;
		},
	);
	assert.deepEqual(logged, ["first", "second", "third"]);
});

test("P113: a session factory may call onBranchLoaded before it returns; the tools are restored once the log is in place", () => {
	const other: Tool = { ...echo, name: "other" };
	const recorded: SessionEntry = {
		type: "message",
		id: "1",
		parentId: null,
		timestamp: "2026-12-14T00:00:00Z",
		message: {
			role: "system",
			content: "",
			toolsAdded: [{ name: "echo", description: "echo", parameters: { type: "object", properties: {} } }],
			timestamp: 1,
		},
	};
	const session: SessionFactory = (options) => {
		const base = arrayLog().session(options);
		const log: AgentLog = {
			get messages() {
				return base.messages;
			},
			record: (message, onRecorded) => base.record(message, onRecorded),
			flushWrites: () => base.flushWrites(),
			activePath: [recorded],
		};
		// A log that loaded its branch before the agent exists.
		options.onBranchLoaded(true);
		return log;
	};
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted([]), tools: [echo, other] },
		{ loop: createTurnLoop, session, tools: batchToolExecution },
	);
	assert.deepEqual(agent.getActiveTools(), ["echo"], "the branch recorded echo only");
});

test("P113: a move cancelled while it waited for the writer does not move the leaf", async () => {
	const store = new InMemorySessionStore({ id: "s", cwd: "/", timestamp: "2026-12-14T00:00:00Z" }, seededRandomBytes());
	const agent = new Agent({
		model: { id: "m" },
		transport: scripted([{ text: "one" }, { text: "two" }]),
		session: await SessionRecorder.open(store),
	});
	await collect(agent.prompt("q1"));
	await collect(agent.prompt("q2"));
	const first = (await store.getEntries())[0];
	const before = agent.messages.length;

	// A session write holds the writer while the move queues behind it.
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let blocked: (() => void) | undefined;
	const reached = new Promise<void>((resolve) => {
		blocked = resolve;
	});
	const append = store.appendEntry.bind(store);
	store.appendEntry = async (entry) => {
		if (entry.type === "model_change") {
			blocked?.();
			await held;
		}
		await append(entry);
	};
	const controller = new AbortController();
	const moving = agent.moveLeaf(
		() => {
			agent.setModel("m2");
			return { leafId: first.id };
		},
		{ signal: controller.signal },
	);
	await reached;
	controller.abort();
	release();
	const result = await moving;

	assert.equal(result.moved, false);
	assert.notEqual(await store.getLeafId(), first.id, "the leaf stayed on the branch");
	await agent.flush();
	assert.equal(agent.messages.length, before);
	assert.equal(agent.isIdle, true);
});
