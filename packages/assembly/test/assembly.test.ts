// P80 (D80): @yophon/tau-assembly — the stripped-down use (no standard extensions, only the agent's
// preflight lock and the subagents' wiring) and the full one (order of the extensions, the channel's
// layers, children, permissions, sessions and /tree), over scripted transports and a fake platform.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	type Extension,
	ExtensionRegistry,
	emptyUsage,
	type FileSystem,
	HttpError,
	type ImageProcessor,
	messageText,
	type Platform,
	PreflightLock,
	SessionRecorder,
	TauError,
	type Tool,
	type TransportRequest,
	toolResultText,
} from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import {
	createDefaultPolicy,
	type PermissionMode,
	type PermissionPolicy,
	type ToolPolicy,
} from "@yophon/tau-permissions";
import { unwrapProviderEvents } from "@yophon/tau-providers";
import { InMemorySessionRepo } from "@yophon/tau-sessions";
import { fakePlatform } from "../../kernel/test/helpers.ts";
import { createAssembly } from "../src/index.ts";

const platform: Platform = { ...fakePlatform([]), sleep: async () => undefined };
const model = { id: "m", provider: "fake", api: "fake" };

function reply(text: string): ChatStreamEvent[] {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "fake",
		provider: "fake",
		model: "m",
		usage: { ...emptyUsage(), input: 1_000_000 },
		stopReason: "stop",
		timestamp: Date.now(),
	};
	return [
		{ type: "text_delta", delta: text },
		{ type: "response_end", message },
	];
}

/** A transport that runs the provider-event hooks as a protocol does (onPayload before it sends). */
function transport(label: string, answer: () => ChatStreamEvent[] | Error, seen: string[] = []): ChatTransport {
	const send = async function* (request: TransportRequest & { onPayload?: (payload: unknown) => unknown }) {
		seen.push(label);
		await request.onPayload?.({ label });
		const result = answer();
		if (result instanceof Error) throw result;
		yield* result;
	} as ChatTransport & { supportsProviderEvents?: boolean };
	send.supportsProviderEvents = true;
	return send;
}

/** before_provider_request's payloads, by the label the transport put there. */
function payloadRecorder(labels: string[]): Extension {
	return (api) => {
		api.on("before_provider_request", (event) => {
			labels.push((event.payload as { label: string }).label);
			return undefined;
		});
	};
}

async function run(agent: Agent, text: string): Promise<void> {
	for await (const _event of agent.prompt(text)) {
		// drain
	}
}

const replies = (agent: Agent): string[] =>
	agent.messages.filter((m) => m.role === "assistant").map((m) => messageText(m as AssistantMessage));
// Observe the locks actually entered by preflight, including a host-supplied one.
it("P96: preflight shares the parent's lock with children and isolates other agents", async (t) => {
	const seen: PreflightLock[] = [];
	const enter = PreflightLock.prototype.run;
	t.mock.method(PreflightLock.prototype, "run", function (this: PreflightLock, work: () => Promise<unknown>) {
		seen.push(this);
		return enter.call(this, work);
	});
	// P117: no approval step here — the probe runs in the children as it does in the parents.
	const assembly = createAssembly({
		compaction: false,
		retry: false,
		providerEvents: false,
		navigation: false,
		permissions: false,
	});
	let issue = true;
	const base = transport("tools", () => {
		issue = !issue;
		if (issue) return reply("done");
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "t", name: "probe", arguments: {} }],
			api: "fake",
			provider: "fake",
			model: "m",
			usage: emptyUsage(),
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
		return [{ type: "response_end", message }];
	});
	const build = (preflightLock?: PreflightLock) =>
		assembly.createAgent({
			model,
			platform,
			transport: base,
			preflightLock,
			tools: [
				{
					name: "probe",
					description: "probe",
					parameters: { type: "object", properties: {} },
					execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
				},
			],
		});
	const a = build();
	const supplied = new PreflightLock();
	const b = build(supplied);
	for (const parent of [a, b]) {
		const child = await assembly.createChildAgent({}, parent.extensionContext());
		await run(parent, "parent");
		await run(child, "child");
	}
	// Each call enters it twice (P122): for its arguments, then for the guards.
	assert.equal(seen.length, 8);
	assert.ok(seen[0] instanceof PreflightLock);
	assert.notEqual(seen[0], supplied);
	assert.ok(seen.slice(0, 4).every((lock) => lock === seen[0]));
	assert.ok(seen.slice(4).every((lock) => lock === supplied));
});

describe("P80 createAssembly: stripped down", () => {
	it("registers nothing, keeps the transport, gives each agent a lock its children share", async () => {
		const assembly = createAssembly({
			compaction: false,
			retry: false,
			providerEvents: false,
			navigation: false,
			permissions: false,
		});
		assert.deepEqual(assembly.first(), []);
		assert.deepEqual(assembly.last(), []);
		assert.equal(assembly.compaction, undefined);
		assert.equal(assembly.retry, undefined);
		assert.equal(assembly.providerEvents, undefined);
		assert.equal(assembly.navigation, undefined);
		assert.equal(assembly.contextUsage, undefined);
		const base = transport("main", () => reply("hi"));
		const agent = assembly.createAgent({ model, transport: base, platform, extensions: await assembly.load([]) });
		assert.equal(agent.transport, base);
		await run(agent, "hello");
		assert.deepEqual(replies(agent), ["hi"]);

		const child = await assembly.createChildAgent({}, agent.extensionContext());

		assert.equal(child.transport, base);
	});

	it("a child before any agent was built is refused", async () => {
		const ctx = new Agent({ model, platform, transport: transport("main", () => reply("hi")) }).extensionContext();
		await assert.rejects(
			async () => createAssembly({ compaction: false, retry: false }).createChildAgent({}, ctx),
			/Subagents are not available in this host/,
		);
	});
});

describe("P80 createAssembly: full", () => {
	it("first(): compaction, provider events, navigation, subagents; last(): permissions, images, tail, retries", () => {
		const images: ImageProcessor = { process: async (bytes, mimeType) => ({ bytes, mimeType }) as never };
		const tail: Extension = () => undefined;
		const assembly = createAssembly({
			permissions: { policy: () => createDefaultPolicy({ mode: "supervised" }) },
			images,
			subagents: {},
		});
		const first = assembly.first();
		assert.equal(first.length, 4);
		assert.deepEqual(
			assembly.firstPlan().map((entry) => entry.id),
			["tau:compaction", "tau:provider-events", "tau:navigation", "tau:subagents"],
			"compaction first",
		);
		const last = assembly.last([tail]);
		assert.equal(last.length, 4, "approval step, images, tail, retries");
		assert.equal(last[2], tail, "the host's event stream after the images");
		assert.equal(createAssembly({ images }).last().length, 3, "P117: the approval step is there by default");
		assert.equal(createAssembly({ images, permissions: false }).last().length, 2, "and gone when turned off");
		assert.notEqual(assembly.contextUsage, undefined, "read's budget from the compaction");
		const names = assembly.codingTools({ fs: {} as FileSystem }).map((tool) => tool.name);
		assert.ok(names.includes("read") && names.includes("write"));
		assert.ok(
			!assembly.codingTools({ fs: {} as FileSystem }, { readOnly: true }).some((tool) => tool.name === "write"),
		);
	});

	it("the channel: provider events around the prices; fallback models in the agent's events; children skip the events", async () => {
		const seen: string[] = [];
		const payloads: string[] = [];
		let mainUp = false;
		const main = transport("main", () => (mainUp ? reply("from main") : new HttpError(503, "busy")), seen);
		const spare = transport("spare", () => reply("from spare"), seen);
		const assembly = createAssembly({
			retry: {
				retry: { enabled: false },
				fallback: { routes: [{ transport: spare, model: "small", label: "q/small" }] },
			},
		});
		const registry = await assembly.load([payloadRecorder(payloads)]);
		const agent = assembly.createAgent({
			model,
			transport: main,
			platform,
			extensions: registry,
			pricing: { inputPerMTok: 2, outputPerMTok: 0 },
		});
		const priced = unwrapProviderEvents(agent.transport);
		assert.notEqual(priced, agent.transport, "the provider events are the outer layer");
		assert.notEqual(priced, main, "the prices are under them");
		await run(agent, "first");
		assert.deepEqual(seen, ["main", "spare"]);
		assert.deepEqual(payloads, ["main", "spare"], "the fallback model's request ran the agent's provider events");
		mainUp = true;
		await run(agent, "second");
		assert.deepEqual(replies(agent), ["from spare", "from main"]);
		const last = agent.messages.at(-1) as AssistantMessage;
		assert.equal(last.usage.cost.total, 2, "priced from the host's prices");
		const child = await assembly.createChildAgent({}, agent.extensionContext());
		assert.equal(child.transport, priced, "a child's requests skip the parent's provider events, its prices stay");
		await run(child, "hi");
		assert.deepEqual(payloads, ["main", "spare", "main"], "the child's request ran no provider events");
	});

	it("children: compaction and retries of their own that report nothing to the parent; permissions narrowed and marked; host extras", async () => {
		const parentEvents: string[] = [];
		const modes: (PermissionMode | undefined)[] = [];
		const base = createDefaultPolicy({ mode: "supervised" });
		const policy: PermissionPolicy = {
			...base,
			forChild: (mode) => {
				modes.push(mode);
				return base.forChild(mode);
			},
		};
		let failures = 1;
		const flaky = transport("flaky", () => (failures-- > 0 ? new HttpError(503, "busy") : reply("ok")));
		const extras: (string | undefined)[] = [];
		const assembly = createAssembly({
			compaction: { onEvent: (event) => parentEvents.push(event.type) },
			retry: { retry: { maxRetries: 2, baseDelayMs: 1 }, onEvent: (event) => parentEvents.push(event.type) },
			permissions: { policy: () => createDefaultPolicy({ mode: "autonomous" }) },
		});
		const parent = assembly.createAgent({
			model,
			transport: flaky,
			platform,
			extensions: await assembly.load([]),
			policy,
			childExtensions: (request) => {
				extras.push(request.label);
				return [];
			},
		});
		const child = await assembly.createChildAgent({ mode: "read-only", label: "helper" }, parent.extensionContext());
		assert.deepEqual(modes, ["read-only"], "the child's policy is the parent's, narrowed to its mode");
		assert.deepEqual(extras, ["helper"]);
		await run(child, "hi");
		assert.deepEqual(replies(child), ["ok"], "the child retried on its own");
		assert.deepEqual(parentEvents, [], "and told the parent's listeners nothing");
		failures = 1;
		await run(parent, "hi");
		assert.deepEqual(replies(parent), ["ok"]);
		assert.deepEqual(parentEvents, ["auto_retry_start", "auto_retry_end"]);
	});

	it("sessions and /tree: the recorder is the host's, navigation runs the tree events in the registry", async () => {
		const store = await new InMemorySessionRepo(platform).create();
		const trees: string[] = [];
		const assembly = createAssembly({ retry: false });
		const registry = await assembly.load([
			(api) => {
				api.on("session_tree", (event) => {
					trees.push(event.newLeafId ?? "root");
				});
			},
		]);
		const answers = ["one", "two"];
		const agent = assembly.createAgent({
			model,
			transport: transport("main", () => reply(answers.shift() ?? "")),
			platform,
			extensions: registry,
			session: await SessionRecorder.open(store),
		});
		await run(agent, "first");
		await run(agent, "second");
		const entries = await store.getEntries();
		const firstReply = entries.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		assert.ok(firstReply);
		const result = await assembly.navigation?.navigate(agent, firstReply.id, { summarize: false });
		assert.equal(result?.cancelled, false);
		assert.deepEqual(trees, [firstReply.id]);
		assert.deepEqual(replies(agent), ["one"]);
	});
});
it("P96: interleaved child creation uses the caller's transport and policy", async () => {
	const seen: string[] = [];
	const assembly = createAssembly({
		compaction: false,
		retry: false,
		providerEvents: false,
		navigation: false,
		permissions: { policy: () => createDefaultPolicy({ mode: "supervised" }) },
	});
	const build = async (id: string) => {
		const registry = await assembly.load([]);
		const policy = createDefaultPolicy({ mode: "supervised" });
		const original = policy.forChild.bind(policy);
		return assembly.createAgent({
			model,
			platform,
			extensions: registry,
			transport: transport(id, () => reply(id)),
			policy: {
				...policy,
				forChild(mode?: PermissionMode) {
					seen.push(id);
					return original(mode);
				},
			},
		});
	};
	const a = await build("a");
	const b = await build("b");
	for (const parent of [a, b, a]) {
		const child = await assembly.createChildAgent({}, parent.extensionContext());
		assert.equal(child.transport, parent.transport);
	}
	assert.deepEqual(seen, ["a", "b", "a"]);
});

it("P98: inherited preflight uses the spawning parent's policy and fails closed on child setup errors", async () => {
	const assembly = createAssembly({
		compaction: false,
		retry: false,
		navigation: false,
		providerEvents: false,
		permissions: { policy: () => createDefaultPolicy({ mode: "bypass" }) },
	});
	const registry = await assembly.load([]);
	let count = 0;
	const base = createDefaultPolicy({ mode: "supervised" });
	const parent = assembly.createAgent({
		platform,
		model,
		extensions: registry,
		transport: transport("parent", () => reply("ok")),
		policy: {
			...base,
			assess() {
				count++;
				return { action: "deny", risk: "high", reason: "parent policy" };
			},
		},
	});
	const other = assembly.createAgent({
		platform,
		model,
		extensions: await assembly.load([]),
		transport: parent.transport,
		policy: createDefaultPolicy({ mode: "bypass" }),
		childExtensions: () => [
			() => {
				throw Error("missing guard");
			},
		],
	});
	const child = await assembly.createChildAgent({}, parent.extensionContext());
	const call = { type: "tool_call" as const, toolName: "probe", toolCallId: "id", input: {} };
	const result = await registry.runBeforeToolExecution(
		{
			...call,
			type: "before_tool_execution",
			call,
			inherited: true,
			tool: {
				name: "probe",
				description: "probe",
				parameters: { type: "object", properties: {} },
				execute: async () => ({ content: [] }),
			},
		},
		child.extensionContext(),
	);
	assert.match(result ?? "", /parent policy/);
	assert.equal(count, 1);
	await assert.rejects(async () => assembly.createChildAgent({}, other.extensionContext()), /missing guard/);
});

describe("P117 createAssembly: the approval step is there unless turned off", () => {
	const ADVICE =
		"Only the host can change this: give the approval step an ask handler, declare what the tool changes (effects), or use a more permissive mode.";
	const runs: string[] = [];
	const tool = (name: string, risk?: "low"): Tool => ({
		name,
		description: name,
		parameters: { type: "object", properties: {} },
		...(risk ? { effects: { risk } } : {}),
		execute: async () => {
			runs.push(name);
			return { content: [{ type: "text", text: `${name} ran` }] };
		},
	});
	/** One reply calling `plain` (no declared risk) and `safe` (declared low risk), then a closing text. */
	const calling = (): ChatTransport => {
		let step = 0;
		return transport("tools", () => {
			if (step++ % 2 === 1) return reply("done");
			const message: AssistantMessage = {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c1", name: "plain", arguments: {} },
					{ type: "toolCall", id: "c2", name: "safe", arguments: {} },
				],
				api: "fake",
				provider: "fake",
				model: "m",
				usage: emptyUsage(),
				stopReason: "toolUse",
				timestamp: Date.now(),
			};
			return [{ type: "response_end", message }];
		});
	};
	const outputs = async (agent: Agent): Promise<string[]> => {
		runs.length = 0;
		const texts: string[] = [];
		for await (const event of agent.prompt("go")) {
			if (event.type === "tool_result") texts.push(toolResultText(event.result));
		}
		return texts;
	};
	const quiet = { compaction: false, retry: false, providerEvents: false, navigation: false } as const;
	const build = async (assembly: ReturnType<typeof createAssembly>): Promise<Agent> =>
		assembly.createAgent({
			model,
			platform,
			transport: calling(),
			tools: [tool("plain"), tool("safe", "low")],
			extensions: await assembly.load([]),
		});

	it("no permissions given: supervised, nobody to ask — an undeclared tool is denied and told how, risk: low runs", async () => {
		const texts = await outputs(await build(createAssembly(quiet)));
		assert.deepEqual(texts, [
			`Denied by policy: approval required (medium-risk tool call in supervised mode), but no approval handler is available. ${ADVICE}`,
			"safe ran",
		]);
		assert.deepEqual(runs, ["safe"]);
	});

	it("permissions: false — no approval step, every call runs", async () => {
		const assembly = createAssembly({ ...quiet, permissions: false });
		assert.deepEqual(assembly.last(), []);
		assert.deepEqual(await outputs(await build(assembly)), ["plain ran", "safe ran"]);
	});

	it("only ask given: the supervised default policy asks it, with the call's abort signal", async () => {
		const asked: string[] = [];
		let signalled = false;
		const assembly = createAssembly({
			...quiet,
			permissions: {
				ask: async (request, signal) => {
					asked.push(`${request.toolName}:${request.risk}`);
					signalled = signal !== undefined;
					return true;
				},
			},
		});
		const agent = await build(assembly);
		const controller = new AbortController();
		runs.length = 0;
		for await (const _event of agent.prompt("go", controller.signal)) {
			// drain
		}
		assert.deepEqual(asked, ["plain:medium"]);
		assert.equal(signalled, true);
		assert.deepEqual(runs, ["plain", "safe"]);
	});

	it("policy: an object, or a function read at every call; a policy with only assess() will do", async () => {
		const only = (action: "allow" | "deny"): ToolPolicy => ({ assess: () => ({ risk: "medium", action }) });
		const fixed = await build(createAssembly({ ...quiet, permissions: { policy: only("allow") } }));
		assert.deepEqual(await outputs(fixed), ["plain ran", "safe ran"]);
		let current = only("deny");
		const read = await build(createAssembly({ ...quiet, permissions: { policy: () => current } }));
		assert.deepEqual(await outputs(read), [
			"Denied by policy: medium-risk tool call",
			"Denied by policy: medium-risk tool call",
		]);
		current = only("allow");
		assert.deepEqual(await outputs(read), ["plain ran", "safe ran"], "the next call reads the policy again");
	});

	it("a policy with only assess() reaches the children, narrowed to their mode", async () => {
		const allowAll: ToolPolicy = { assess: () => ({ risk: "medium", action: "allow" }) };
		const byAssembly = createAssembly({ ...quiet, permissions: { policy: allowAll } });
		const byAgent = createAssembly(quiet);
		const parents = [
			[byAssembly, await build(byAssembly)],
			[
				byAgent,
				byAgent.createAgent({
					model,
					platform,
					transport: calling(),
					tools: [tool("plain"), tool("safe", "low")],
					extensions: await byAgent.load([]),
					policy: allowAll,
				}),
			],
		] as const;
		for (const [assembly, parent] of parents) {
			const same = await assembly.createChildAgent({}, parent.extensionContext());
			assert.deepEqual(await outputs(same), ["plain ran", "safe ran"]);
			const narrowed = await assembly.createChildAgent({ mode: "read-only" }, parent.extensionContext());
			assert.deepEqual(await outputs(narrowed), [
				"Denied by policy: medium-risk tool call in read-only mode",
				"safe ran",
			]);
			const ci = await assembly.createChildAgent({ mode: "ci" }, parent.extensionContext());
			assert.match((await outputs(ci))[0] ?? "", /and ci mode never asks$/);
		}
	});

	it("children inherit it: a child of a default assembly is supervised too; permissions: false frees it", async () => {
		const child = async (assembly: ReturnType<typeof createAssembly>): Promise<Agent> => {
			const parent = await build(assembly);
			return assembly.createChildAgent({ label: "helper" }, parent.extensionContext());
		};
		const guarded = await outputs(await child(createAssembly(quiet)));
		assert.match(guarded[0] ?? "", /^Denied by policy: approval required \(medium-risk tool call in supervised mode\)/);
		assert.equal(guarded[1], "safe ran");
		assert.deepEqual(await outputs(await child(createAssembly({ ...quiet, permissions: false }))), [
			"plain ran",
			"safe ran",
		]);
	});
});

describe("P117 Assembly.load: strict", () => {
	const broken: Extension = () => {
		throw new Error("no config");
	};

	it("by default a failing extension is reported and the rest load", async () => {
		const registry = await createAssembly().load([broken]);
		assert.deepEqual(
			registry.loadErrors.map((item) => item.error.message),
			["no config"],
		);
		await registry.dispose();
	});

	it("strict: the first failure releases what was loaded and rejects", async () => {
		let released = 0;
		const first: Extension = (api) => {
			api.onDispose(() => {
				released++;
			});
		};
		await assert.rejects(
			createAssembly().load([first, broken], { strict: true }),
			(error: unknown) =>
				error instanceof TauError &&
				error.code === "invalid_extension" &&
				error.message === "Required extension extension #2 failed: no config" &&
				(error.cause as Error).message === "no config",
		);
		assert.equal(released, 1);
	});

	it("a standard or tail extension that fails, and a plan that cannot be ordered, reject with the same code", async () => {
		const invalid = (match: RegExp) => (error: unknown) =>
			error instanceof TauError && error.code === "invalid_extension" && match.test(error.message);
		await assert.rejects(createAssembly().load([], { tail: [broken] }), invalid(/tau:tail:0 failed: no config/));
		const noop: Extension = () => undefined;
		await assert.rejects(
			createAssembly().load([{ id: "a", extension: noop, requires: ["b"] }]),
			invalid(/Missing required extension: a -> b/),
		);
	});
});

describe("P119 createAgent: the registry is this assembly's", () => {
	const options = { platform, model: { id: "m" }, transport: scriptedTransport([]) };

	it("takes the registry load() returned: the approval step applies without passing extensions", async () => {
		const assembly = createAssembly();
		const registry = await assembly.load([]);
		let ran = 0;
		const risky: Tool = {
			name: "risky",
			description: "",
			parameters: { type: "object", properties: {} },
			execute: async () => {
				ran++;
				return { content: [{ type: "text", text: "done" }] };
			},
		};
		const transport = scriptedTransport([{ toolCalls: [{ name: "risky" }] }, "ok"]);
		const agent = assembly.createAgent({ ...options, transport, tools: [risky] });
		const results: string[] = [];
		for await (const event of agent.prompt("go")) {
			if (event.type === "tool_result") results.push(toolResultText(event.result));
		}
		assert.equal(ran, 0);
		assert.match(results[0] ?? "", /^Denied by policy: approval required/);
		await registry.close();
	});

	it("with standard extensions and no registry it refuses to build an agent", () => {
		assert.throws(() => createAssembly().createAgent(options), /needs the registry of this assembly/);
	});

	it("refuses a registry its standard extensions are not in, and names them", async () => {
		const refusal = (match: RegExp) => (error: unknown) =>
			error instanceof TauError && error.code === "invalid_options" && match.test(error.message);
		const foreign = await ExtensionRegistry.load([]);
		assert.throws(
			() => createAssembly().createAgent({ ...options, extensions: foreign }),
			refusal(/lacks tau:compaction, tau:provider-events, tau:navigation, tau:permissions, tau:retry/),
		);
		const other = await createAssembly().load([]);
		assert.throws(
			() => createAssembly().createAgent({ ...options, extensions: other }),
			refusal(/the registry load\(\) returned/),
			"another assembly's registry carries that one's settings",
		);
		const assembly = createAssembly();
		const half = await ExtensionRegistry.load(assembly.first());
		assert.throws(
			() => assembly.createAgent({ ...options, extensions: half }),
			refusal(/lacks tau:permissions, tau:retry/),
		);
	});

	it("takes a registry the host built from first() and last(), and a closed one is reported as closed", async () => {
		const assembly = createAssembly();
		const registry = await ExtensionRegistry.load([...assembly.first(), ...assembly.last()], { strict: true });
		assert.ok(assembly.createAgent({ ...options, extensions: registry }) instanceof Agent);
		await registry.close();
		assert.throws(
			() => assembly.createAgent({ ...options, extensions: registry }),
			(error: unknown) => error instanceof TauError && error.code === "stale_extension",
		);
	});

	it("a second agent on the registry is refused with the way to switch; handover() takes it", async () => {
		const assembly = createAssembly();
		const registry = await assembly.load([]);
		const first = assembly.createAgent(options);
		assert.throws(
			() => assembly.createAgent(options),
			(error: unknown) =>
				error instanceof TauError &&
				error.code === "busy" &&
				error.message.includes("registry.handover(() => assembly.createAgent(…))"),
		);
		const second = await registry.handover(() => assembly.createAgent(options));
		assert.notEqual(second, first);
		assert.throws(() => assembly.createAgent(options), /registry\.handover/);
		await registry.close();
	});

	it("stripped down, there is nothing to load and no registry is needed", () => {
		const bare = createAssembly({
			compaction: false,
			retry: false,
			providerEvents: false,
			navigation: false,
			permissions: false,
		});
		assert.ok(bare.createAgent(options) instanceof Agent);
	});
});
