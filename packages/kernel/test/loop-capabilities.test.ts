// P108: what a loop takes and dispatches. The hook port is a frozen object of the loop's hook calls, not
// the registry; a run that entered the loop leaves it and settles once also when its driver threw or was
// stopped; input a loop declares it does not take is refused before an input handler or a queue sees it;
// an agent that runs no tools refuses tools passed in its options; the standard loop declares every run
// event, and one run dispatches each of them (a declaration is checked by running it).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AgentCore,
	createSessionLog,
	type LoopCapabilities,
	type LoopDriver,
	type LoopFactory,
	type LoopPorts,
	noToolExecution,
	type TurnLoopSettings,
} from "../src/compose.ts";
import {
	Agent,
	type AgentEvent,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	type EventName,
	type ExtensionContext,
	ExtensionRegistry,
	emptyUsage,
	TauError,
	type Tool,
	type ToolCall,
	type TransportRequest,
	textResult,
} from "../src/index.ts";
import { LoopInput } from "../src/loop-input.ts";
import { batchToolExecution, createTurnLoop } from "../src/standard.ts";

interface Reply {
	text: string;
	toolCalls?: ToolCall[];
}

function scripted(replies: Reply[], seen: TransportRequest[] = []): ChatTransport {
	const transport = async function* (request: TransportRequest): AsyncGenerator<ChatStreamEvent> {
		seen.push(request);
		const reply = replies.shift() ?? { text: "done" };
		yield { type: "text_delta", delta: reply.text };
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

const hasCode =
	(code: string, pattern = /./) =>
	(error: unknown): boolean =>
		error instanceof TauError && error.code === code && pattern.test(error.message);

const echo: Tool = {
	name: "echo",
	description: "echo",
	parameters: { type: "object", properties: {} },
	execute: async (_args, _signal, onUpdate) => {
		onUpdate?.("half");
		return textResult("echoed");
	},
};

/** A registry that records each agent_settled (one per agent: a registry serves one agent, P107). */
async function settledRegistry(settled: boolean[]): Promise<ExtensionRegistry> {
	return ExtensionRegistry.load([
		(api) => {
			api.on("agent_settled", (event) => {
				settled.push(event.aborted);
			});
		},
	]);
}

/** A driver whose prompt is `body` (with the ports); resume does nothing. */
function driver(body: (ports: LoopPorts) => AsyncGenerator<AgentEvent, undefined>): LoopFactory {
	return (ports): LoopDriver => ({
		prompt: () => body(ports),
		// biome-ignore lint/correctness/useYield: these drivers have nothing to resume
		resume: async function* () {
			return "completed" as const;
		},
	});
}

test("P108: the hook port is a frozen object of the loop's hook calls, never the registry", async () => {
	const log: string[] = [];
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("input", () => void log.push("input"));
			api.on("turn_start", () => void log.push("turn_start"));
			api.on("agent_settled", () => void log.push("agent_settled"));
		},
	]);
	let hooks: LoopPorts["hooks"]["extensions"];
	const spy: LoopFactory = (ports, settings) => {
		hooks = ports.hooks.extensions;
		return createTurnLoop(ports, settings);
	};
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted([{ text: "ok" }]), extensions: registry },
		{ loop: spy, session: createSessionLog, tools: noToolExecution },
	);
	assert.equal((await collect(agent.prompt("hi"))).at(-1)?.type, "agent_settled");
	assert.ok(hooks && Object.isFrozen(hooks));
	assert.notEqual(hooks as object, registry);
	assert.deepEqual(Object.keys(hooks).sort(), [
		"notifyAgentEnd",
		"notifyAgentStart",
		"notifyMessageStart",
		"notifyMessageUpdate",
		"notifyTurnStart",
		"reportError",
		"runBeforeAgentStart",
		"runBeforeSettle",
		"runContext",
		"runInput",
		"runPrepareRequest",
		"runTurnEnd",
	]);
	for (const member of ["tools", "bindAgent", "dispose", "hostAction", "runMessageEnd", "notifyAgentSettled"]) {
		assert.equal(member in hooks, false, `the hook port has no ${member}`);
	}
	// The standard loop's hook calls reach the registry through it.
	assert.deepEqual(log, ["input", "turn_start", "agent_settled"]);
	await registry.dispose();

	let bare: unknown = "unset";
	new AgentCore(
		{ model: { id: "m" }, transport: scripted([]) },
		{
			loop: (ports, settings) => {
				bare = ports.hooks.extensions;
				return createTurnLoop(ports, settings);
			},
			session: createSessionLog,
			tools: noToolExecution,
		},
	);
	assert.equal(bare, undefined, "no registry, no hooks");
});

test("P108: a run that entered the loop leaves it and settles once when its driver throws or is stopped", async () => {
	const settled: boolean[] = [];
	const throwing = new AgentCore(
		{ model: { id: "m" }, transport: scripted([]), extensions: await settledRegistry(settled) },
		{
			loop: driver(async function* (ports) {
				ports.run.enterLoop();
				yield { type: "text_delta", delta: "x" };
				throw new Error("driver failed");
			}),
			session: createSessionLog,
			tools: noToolExecution,
		},
	);
	await assert.rejects(collect(throwing.prompt("hi")), /driver failed/);
	assert.deepEqual(settled, [false]);
	assert.equal(throwing.isIdle, true);
	// Not busy: the run left the loop although the driver never called exitLoop().
	await throwing.appendMessage({ role: "user", content: "again", timestamp: 1 });
	assert.equal(throwing.messages.at(-1)?.role, "user");
	await assert.rejects(collect(throwing.prompt("twice")), /driver failed/);
	assert.deepEqual(settled, [false, false], "each run settles once");

	const stoppedSettled: boolean[] = [];
	const endless = new AgentCore(
		{ model: { id: "m" }, transport: scripted([]), extensions: await settledRegistry(stoppedSettled) },
		{
			loop: driver(async function* (ports) {
				ports.run.enterLoop();
				for (;;) yield { type: "text_delta", delta: "x" };
			}),
			session: createSessionLog,
			tools: noToolExecution,
		},
	);
	for await (const _event of endless.prompt("hi")) break;
	// P114: dropping the generator cancels the run before its driver is closed, so it settles as aborted
	// (until then only a consumer that left inside a tool batch did; here the value was false).
	assert.deepEqual(stoppedSettled, [true], "settled without the consumer that stopped");
	await endless.appendMessage({ role: "user", content: "after", timestamp: 1 });
	assert.equal(endless.isIdle, true);

	// P122: a run that never entered the loop (its input consumed elsewhere) settles too.
	const quiet: boolean[] = [];
	const lazy = new AgentCore(
		{ model: { id: "m" }, transport: scripted([]), extensions: await settledRegistry(quiet) },
		{
			// biome-ignore lint/correctness/useYield: a driver whose input was consumed before any loop
			loop: driver(async function* () {
				return undefined;
			}),
			session: createSessionLog,
			tools: noToolExecution,
		},
	);
	assert.deepEqual(await collect(lazy.prompt("hi")), [{ type: "agent_settled", aborted: false }]);
	assert.deepEqual(quiet, [false]);
});

test("P108: enterLoop() outside a prompt or resume is refused and leaves the agent idle", async () => {
	let run: LoopPorts["run"] | undefined;
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted([]) },
		{
			loop: driver(async function* (ports) {
				run = ports.run;
				ports.run.enterLoop();
				ports.run.exitLoop();
				yield { type: "agent_end", messages: ports.session.messages };
				return undefined;
			}),
			session: createSessionLog,
			tools: noToolExecution,
		},
	);
	assert.equal((await collect(agent.prompt("hi"))).at(-1)?.type, "agent_settled");
	// A driver that kept its run port cannot mark a loop once its run ended, nor during a navigation.
	assert.throws(() => run?.enterLoop(), hasCode("invalid_state", /idle/));
	await agent.moveLeaf(() => {
		assert.throws(() => run?.enterLoop(), hasCode("invalid_state", /navigate/));
		return undefined;
	});
	run?.exitLoop(); // a no-op while idle
	await agent.appendMessage({ role: "user", content: "later", timestamp: 1 });
	assert.equal(agent.isIdle, true);
});

test("P108: input a loop does not take is refused before an input handler or a queue sees it", async () => {
	const inputs: string[] = [];
	const attempts: Record<string, string> = {};
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("input", (event) => {
				inputs.push(event.text);
			});
			api.on("turn_start", () => {
				const tries: Record<string, () => void> = {
					steer: () => api.sendMessage({ customType: "note", content: "steer" }),
					followUp: () => api.sendMessage({ customType: "note", content: "later" }, { deliverAs: "followUp" }),
					user: () => api.sendUserMessage("typed"),
					afterTurn: () => api.sendMessage({ customType: "note", content: "after" }, { triggerTurn: false }),
					nextTurn: () => api.sendMessage({ customType: "note", content: "next" }, { deliverAs: "nextTurn" }),
				};
				for (const [name, attempt] of Object.entries(tries)) {
					try {
						attempt();
						attempts[name] = "accepted";
					} catch (error) {
						attempts[name] = error instanceof TauError ? error.code : String(error);
					}
				}
			});
		},
	]);
	const capabilities: LoopCapabilities = { steering: false, followUp: false };
	const loop = Object.assign(
		driver(async function* (ports) {
			const ctx = ports.hooks.context();
			ports.run.enterLoop();
			try {
				await ports.hooks.extensions?.notifyTurnStart(0, ctx);
			} finally {
				ports.run.exitLoop();
			}
			yield { type: "agent_end", messages: ports.session.messages };
			return undefined;
		}),
		{ capabilities },
	);
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted([]), extensions: registry },
		{ loop, session: createSessionLog, tools: noToolExecution },
	);
	await assert.rejects(agent.steer("now"), hasCode("unsupported", /steering/));
	await assert.rejects(agent.followUp("later"), hasCode("unsupported", /follow-up/));
	await collect(agent.prompt("go"));
	assert.deepEqual(attempts, {
		steer: "unsupported",
		followUp: "unsupported",
		user: "unsupported",
		afterTurn: "accepted",
		nextTurn: "accepted",
	});
	assert.deepEqual(inputs, [], "no input handler saw refused input");
	assert.equal(agent.hasQueuedMessages(), false, "nothing waits in a queue the loop never consumes");
	await registry.dispose();
});

test("P108: LoopInput refuses at every entry of a queue its loop does not consume, and only there", async () => {
	let handled = 0;
	const host = {
		extensions: {
			runInput: async (text: string) => {
				handled++;
				return { handled: false, text };
			},
		} as unknown as ExtensionRegistry,
		extensionContext: () => ({}) as ExtensionContext,
		takesInput: () => true,
	};
	const message = { role: "custom", customType: "note", content: "x", display: true, timestamp: 1 } as const;
	const input = new LoopInput(host, { steeringMode: "all", followUpMode: "all", steering: false });
	assert.throws(() => input.steering.enqueue(message), hasCode("unsupported", /steering/));
	assert.throws(() => input.enqueueExtensionInput("x", "steer"), hasCode("unsupported"));
	await assert.rejects(input.queueInput("x", "steer", "interactive"), hasCode("unsupported"));
	assert.equal(handled, 0);
	await input.finishInputs();
	assert.equal(await input.queueInput("y", "followUp", "interactive"), "queued");
	assert.equal(handled, 1);
	assert.equal(input.followUp.drain().length, 1);

	// An undeclared queue is consumed, as before P108.
	const legacy = new LoopInput(host, { steeringMode: "all", followUpMode: "all" });
	legacy.steering.enqueue(message);
	assert.equal(legacy.hasQueuedMessages(), true);
});

test("P108: an agent that runs no tools refuses tools passed in its options and declares none", async () => {
	const noTools = Object.assign((ports: LoopPorts, settings: TurnLoopSettings) => createTurnLoop(ports, settings), {
		capabilities: { tools: false },
	});
	// Either part may run no tools: a loop that declares none, or a composition without tool execution.
	for (const parts of [
		{ loop: noTools, session: createSessionLog, tools: batchToolExecution },
		{ loop: createTurnLoop, session: createSessionLog, tools: noToolExecution },
	]) {
		assert.throws(
			() => new AgentCore({ model: { id: "m" }, transport: scripted([]), tools: [echo] }, parts),
			hasCode("unsupported", /AgentOptions\.tools \(echo\)/),
		);
	}
	// Tools extensions register stay in the catalog, undeclared.
	const registry = await ExtensionRegistry.load([(api) => api.registerTool({ ...echo, name: "plug" })]);
	const seen: TransportRequest[] = [];
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted([{ text: "plain" }], seen), extensions: registry },
		{ loop: noTools, session: createSessionLog, tools: batchToolExecution },
	);
	assert.deepEqual(agent.getDeclaredTools(), []);
	assert.deepEqual(
		agent.getAllTools().map((tool) => tool.name),
		["plug"],
	);
	await collect(agent.prompt("hi"));
	assert.equal(seen.length, 1);
	for (const message of seen[0].messages) {
		if (message.role === "system") assert.equal(message.toolsAdded, undefined, "no tool is declared");
	}
	await registry.dispose();

	// A loop that runs tools, declared or not, with a tool execution that runs them: unchanged.
	const names = (agent: AgentCore): string[] => agent.getDeclaredTools().map((tool) => tool.name);
	assert.deepEqual(names(new Agent({ model: { id: "m" }, transport: scripted([]), tools: [echo] })), ["echo"]);
	const undeclared: LoopFactory = (ports, settings) => createTurnLoop(ports, settings);
	const parts = { loop: undeclared, session: createSessionLog, tools: batchToolExecution };
	assert.deepEqual(names(new AgentCore({ model: { id: "m" }, transport: scripted([]), tools: [echo] }, parts)), [
		"echo",
	]);
});

test("P108: the standard loop declares every run event, and one run dispatches each of them", async () => {
	const capabilities = createTurnLoop.capabilities;
	assert.ok(capabilities?.events && Object.isFrozen(capabilities) && Object.isFrozen(capabilities.events));
	assert.deepEqual(
		{ steering: capabilities.steering, followUp: capabilities.followUp, tools: capabilities.tools },
		{ steering: true, followUp: true, tools: true },
	);
	const events = capabilities.events;
	const fired = new Set<string>();
	const registry = await ExtensionRegistry.load([
		(api) => {
			for (const name of events) {
				api.on(name as EventName, () => {
					fired.add(name);
				});
			}
		},
	]);
	const call: ToolCall = { type: "toolCall", id: "c1", name: "echo", arguments: {} };
	const agent = new Agent({
		model: { id: "m" },
		transport: scripted([{ text: "calling", toolCalls: [call] }, { text: "done" }]),
		tools: [echo],
		extensions: registry,
	});
	assert.equal((await collect(agent.prompt("go"))).at(-1)?.type, "agent_settled");
	assert.deepEqual([...fired].sort(), [...events].sort());
	await registry.dispose();
});
