// P127: one simulated life of a session. A seed picks the protocol, the faults and what the user
// does; the agent under test is the standard assembly over a real session file format. After every
// step the run is held against what must always be true (docs/specs/phase-127-fault-simulation.md).
import { createAssembly } from "@yophon/tau-assembly";
import {
	AbortHandle,
	type Agent,
	type AgentEvent,
	type AgentMessage,
	messageText,
	restoreSession,
	SessionRecorder,
	type SessionStore,
	TauError,
	type Tool,
	textResult,
	toError,
} from "@yophon/tau-kernel";
import { createDefaultPolicy, type PermissionMode } from "@yophon/tau-permissions";
import { JsonlSessionRepo } from "@yophon/tau-sessions";
import { VirtualClock } from "./clock.ts";
import { type ModelReply, PROTOCOLS, type ProtocolName, protocols } from "./protocols.ts";
import { Random } from "./random.ts";
import { DISK_FAILURE, Disk, type Faults, type ModelRequest, Network, NO_FAULTS, Process, Trace } from "./world.ts";

export interface SimulationOptions {
	seed: number;
	/** How many things the user does. Default: 4 to 14, from the seed. */
	steps?: number;
	protocol?: ProtocolName;
	/** Override the faults the seed picks. */
	faults?: Partial<Faults>;
	/** Whether the process may die. Default true. */
	crashes?: boolean;
	/** Keep the stacks of errors (slow): for looking into one seed. */
	stacks?: boolean;
}

export interface SimulationReport {
	seed: number;
	protocol: ProtocolName;
	/** What was broken; empty when the run was sound. */
	violations: string[];
	trace: string[];
	/** What the run went through, to see that seeds reach the paths they are meant to. */
	counts: Record<string, number>;
}

const START = Date.UTC(2026, 11, 22);
const DIR = "/sim/sessions";
const WORDS = ["你好", "，世界", "👩‍💻", "agent", " kernel ", "Ünïcödé", "𠮷野家", "\n\n", "```ts\n", "éa", "؟", "。"];
/** An aborted agent must be idle again within this much virtual time (a stubborn tool takes up to 1 s). */
const ABORT_GRACE = 2_500;
/** Everything the kernel may refuse an operation with while it does its job. */
const EXPECTED_CODES = new Set(["aborted", "cancelled", "compaction_failed", "busy", "not_running", "invalid_state"]);

interface Effect {
	op: string;
	starts: number;
}

/** What one process holds: the program as a host runs it. */
interface Program {
	process: Process;
	assembly: ReturnType<typeof createAssembly>;
	agent: Agent;
	store: SessionStore;
	/** agent_start and agent_end, turn_start and turn_end, as extensions saw them. */
	seen: { agentStart: number; agentEnd: number; turnStart: number; turnEnd: number; settled: number };
}

export async function simulate(options: SimulationOptions): Promise<SimulationReport> {
	const clock = new VirtualClock(START);
	const simulation = new Simulation(options, clock);
	// Every read cancels a stall clock with an error nobody looks at: its stack is most of the run's time.
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = options.stacks ? limit : 0;
	try {
		return await clock.withDate(() => simulation.run());
	} finally {
		Error.stackTraceLimit = limit;
	}
}

class Simulation {
	private readonly clock: VirtualClock;
	private readonly random: Random;
	private readonly trace: Trace;
	private readonly disk: Disk;
	private readonly network: Network;
	private readonly protocol: ProtocolName;
	private readonly faults: Faults;
	private readonly steps: number;
	private readonly crashes: boolean;
	private readonly seed: number;
	private readonly mode: PermissionMode;
	private readonly contextWindow: number;
	private readonly violations: string[] = [];
	private readonly counts: Record<string, number> = {};
	private readonly effects = new Map<string, Effect>();
	private readonly denied = new Set<string>();
	/** Which reply asked for an operation. */
	private readonly origin = new Map<string, string>();
	/** Texts given to steer() and followUp() and accepted, by the process that took them. */
	private readonly queued = new Map<string, Process>();
	/** Messages a host was told are part of the conversation: they must be in the file. */
	private readonly announced: { what: string; needle: string }[] = [];
	private serial = 0;
	private file: string | undefined;

	constructor(options: SimulationOptions, clock: VirtualClock) {
		this.seed = options.seed;
		this.clock = clock;
		this.random = new Random(options.seed);
		this.trace = new Trace(clock);
		const { random } = this;
		this.protocol = options.protocol ?? random.pick(PROTOCOLS);
		// Each seed turns on some of the faults and leaves the others out: with all of them on every run
		// would end early, and the deep states would never be reached.
		const rate = (): number => (random.chance(0.45) ? random.pick([0.03, 0.12, 0.35]) : 0);
		this.faults = {
			connect: rate(),
			limited: rate(),
			server: rate(),
			silent: rate(),
			errorBody: rate(),
			empty: rate(),
			cut: rate(),
			streamError: rate(),
			disk: random.chance(0.3) ? random.pick([0.02, 0.1]) : 0,
			...options.faults,
		};
		this.steps = options.steps ?? random.int(4, 14);
		this.crashes = options.crashes ?? true;
		this.mode = random.pick(["supervised", "autonomous"] as const);
		this.contextWindow = random.pick([1_500, 4_000, 200_000]);
		this.disk = new Disk(random.fork(), this.trace);
		this.network = new Network({
			clock,
			random: random.fork(),
			trace: this.trace,
			protocol: protocols[this.protocol],
			brain: (request) => this.think(request),
			limit: this.contextWindow * random.pick([4, 8, 40]) + 4_000,
		});
	}

	private violate(what: string): void {
		this.violations.push(what);
		this.trace.add(`VIOLATION: ${what}`);
	}

	private count(what: string): void {
		this.counts[what] = (this.counts[what] ?? 0) + 1;
	}

	private words(low: number, high: number): string[] {
		return Array.from({ length: this.random.int(low, high) }, () => this.random.pick(WORDS));
	}

	/** The model: some thinking, some text, sometimes tool calls. */
	private think(request: ModelRequest): ModelReply {
		const { random } = this;
		const id = `reply-${++this.serial}`;
		if (request.kind === "summary") return { id, thinking: [], text: ["## Goal\n", ...this.words(2, 12)], calls: [] };
		const calls: ModelReply["calls"] = [];
		if (random.chance(0.45)) {
			for (let i = random.pick([1, 1, 2, 4]); i > 0; i--) {
				const op = `op-${++this.serial}`;
				const name = random.pick(["record", "record", "look", "photo", "broken"]);
				calls.push({ id: `call_${op}`, name, args: { op, note: this.words(1, 6).join("") } });
				this.origin.set(op, id);
			}
		}
		const text = random.chance(calls.length > 0 ? 0.5 : 1) ? ["答", ...this.words(1, 12)] : [];
		return { id, thinking: random.chance(0.3) ? ["想", ...this.words(1, 5)] : [], text, calls };
	}

	private tools(program: () => Program): Tool[] {
		const { random } = this;
		const parameters = {
			type: "object",
			properties: { op: { type: "string" }, note: { type: "string" } },
			required: ["op"],
		};
		const begin = (args: Record<string, unknown>, aborted: boolean): void => {
			const op = String(args.op);
			this.trace.add(`tool: ${op} runs`);
			this.count("tool");
			const effect = this.effects.get(op) ?? { op, starts: 0 };
			effect.starts++;
			this.effects.set(op, effect);
			if (effect.starts > 1) this.violate(`${op} ran ${effect.starts} times`);
			if (aborted) this.violate(`${op} started after its run was aborted`);
			if (this.denied.has(op)) this.violate(`${op} ran although the user refused it`);
			const reply = this.origin.get(op);
			if (!reply || !this.network.replies.get(reply)?.whole)
				this.violate(`${op} ran from a reply that never arrived whole`);
			if (!this.written().includes(`"op":"${op}"`)) this.violate(`${op} ran before its call was in the file`);
		};
		const tool = (name: string, extra: Partial<Tool>, result: Tool["execute"]): Tool => ({
			name,
			description: `Simulated ${name}`,
			parameters,
			...extra,
			execute: async (args, signal, onUpdate, ctx) => {
				begin(args, signal?.aborted ?? false);
				const wait = random.pick([0, 0, 5, 300, 1_000]);
				if (wait > 0) {
					// Half of the tools do not listen to the signal.
					if (random.chance(0.5)) await this.clock.sleep(program().process, wait, signal);
					else await program().process.wait(wait, "a tool");
				}
				return result(args, signal, onUpdate, ctx);
			},
		});
		return [
			tool("record", {}, async (args) => textResult(`已记录 ${String(args.op)}`)),
			tool("look", { effects: { changes: "nothing" } }, async () => textResult("长文本。".repeat(random.int(1, 200)))),
			tool("photo", { effects: { changes: "nothing" } }, async () => ({
				content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
			})),
			tool("broken", { effects: { exclusive: random.chance(0.5) } }, async () => {
				throw new Error("这个工具坏了");
			}),
		];
	}

	/** What the session file holds now. */
	private written(): string {
		return (this.file && this.disk.files.get(this.file)) ?? "";
	}

	/** Start the program: over the session file when there is one. */
	private async start(process: Process): Promise<Program> {
		const { random, clock } = this;
		const platform = this.network.platform(process, this.faults);
		const repo = new JsonlSessionRepo(this.disk.mount(process, this.faults), platform, DIR, "/sim");
		const saved = (await repo.list())[0];
		this.trace.add(saved ? `program: reopens the session (${saved.messageCount} messages)` : "program: starts");
		const store = saved ? await repo.open(saved) : await repo.create();
		this.file = (await store.getMetadata()).filePath;
		const seen = { agentStart: 0, agentEnd: 0, turnStart: 0, turnEnd: 0, settled: 0 };
		const assembly = createAssembly({
			compaction: {
				settings: { reserveTokens: 400, keepRecentTokens: 300 },
			},
			permissions: {
				policy: createDefaultPolicy({ mode: this.mode }),
				ask: async (request, signal) => {
					if (signal?.aborted) this.violate(`asked about ${String(request.args.op)} after the abort`);
					if (random.chance(0.4)) {
						const waited = new AbortHandle();
						waited.follow(signal);
						await clock.sleep(process, random.int(1, 5_000), waited.signal).catch(() => {});
						waited.unfollow();
					}
					const answer = random.chance(0.8);
					if (!answer) this.denied.add(String(request.args.op));
					this.trace.add(`user: ${answer ? "allows" : "refuses"} ${String(request.args.op)}`);
					return answer;
				},
			},
		});
		const registry = await assembly.load(
			[
				(api) => {
					api.on("agent_start", () => void seen.agentStart++);
					api.on("agent_end", () => void seen.agentEnd++);
					api.on("turn_start", () => void seen.turnStart++);
					api.on("turn_end", () => void seen.turnEnd++);
					api.on("agent_settled", () => void seen.settled++);
				},
			],
			{ strict: true },
		);
		registry.setErrorSink((error) => {
			const { message } = error.error;
			if (!message.includes(DISK_FAILURE)) this.violate(`an extension failed in ${error.event}: ${message}`);
		});
		const program: Program = {
			process,
			assembly,
			store,
			seen,
			agent: assembly.createAgent({
				model: { id: "sim-1", contextWindow: this.contextWindow },
				transport: protocols[this.protocol].transport(platform, { model: "sim-1" }),
				platform,
				systemPrompt: "你是模拟里的助手。",
				tools: this.tools(() => program),
				initialMessages: (await restoreSession(store)).messages,
				session: await SessionRecorder.open(store),
				steeringMode: random.pick(["one-at-a-time", "all"] as const),
			}),
		};
		return program;
	}

	/** A failure that ends an operation must be one the simulation caused or the kernel documents. */
	private judge(what: string, thrown: unknown): void {
		const error = toError(thrown);
		this.trace.add(`${what} rejected: ${error.message}`);
		this.count(`${what} rejected`);
		if (error.message.includes(DISK_FAILURE)) return;
		if (error instanceof TauError && EXPECTED_CODES.has(error.code)) return;
		this.violate(`${what} rejected with ${error.name}: ${error.message}`);
	}

	/** Iterate a run as a host does, and check what it reports. */
	private async consume(program: Program, what: string, run: AsyncGenerator<AgentEvent>): Promise<void> {
		const { random } = this;
		const { agent, process, seen } = program;
		const before = { ...seen };
		const firstRequest = this.network.requests.length;
		const failuresBefore = this.disk.failures;
		const started = new Map<string, number>();
		const leaves = random.chance(0.05);
		let abortedAt: number | undefined;
		let requestsAtAbort = 0;
		let settled = 0;
		let left = false;
		let streamed = "";
		let last: AgentMessage | undefined;
		let threw = false;
		const cancel: (() => void)[] = [];
		const abort = (): void => {
			if (!agent.isIdle && abortedAt === undefined) {
				this.trace.add("user: aborts");
				this.count("abort");
				abortedAt = this.clock.now;
				agent.abort();
				requestsAtAbort = this.network.requests.length;
			}
		};
		if (random.chance(0.3)) {
			const wait = random.pick([0, 3, 200, 1_500, 6_000, 60_000]);
			cancel.push(this.clock.after(process, random.int(0, wait), "the user aborting", abort));
		}
		for (let i = random.pick([0, 0, 0, 1, 2]); i > 0; i--) {
			const how = random.pick(["steer", "followUp"] as const);
			const text = `插话-${++this.serial}`;
			cancel.push(
				this.clock.after(process, random.int(0, 3_000), "the user typing", () => {
					if (agent.isIdle) return;
					agent[how](text).then(
						() => {
							this.trace.add(`user: ${how} ${text}`);
							this.count(how);
							this.queued.set(text, process);
						},
						(error) => this.judge(how, error),
					);
				}),
			);
		}
		try {
			for await (const event of run) {
				if (settled > 0) this.violate(`${what}: ${event.type} after agent_settled`);
				switch (event.type) {
					case "text_delta":
						streamed += event.delta;
						break;
					case "user_message":
						this.announced.push({ what: "a user message", needle: messageText(event.message) });
						break;
					case "assistant_message":
						this.checkReply(event.message, streamed);
						last = event.message;
						streamed = "";
						break;
					case "tool_start":
						started.set(event.toolCall.id, (started.get(event.toolCall.id) ?? 0) + 1);
						break;
					case "tool_result": {
						const open = started.get(event.toolCall.id) ?? 0;
						if (open !== 1) this.violate(`${what}: a result for ${event.toolCall.id}, started ${open} times`);
						started.delete(event.toolCall.id);
						break;
					}
					case "agent_settled":
						settled++;
						this.trace.add(`agent: settled${event.aborted ? ", aborted" : ""}`);
						if (abortedAt === undefined && event.aborted) this.violate(`${what}: reported as aborted, but nobody did`);
						break;
				}
				if (leaves && random.chance(0.1)) {
					this.trace.add("host: stops reading the run");
					this.count("host left");
					left = true;
					break;
				}
				if (random.chance(0.02)) await process.wait(random.int(1, 50), "a slow host");
			}
		} catch (error) {
			threw = true;
			this.judge(what, error);
		}
		for (const stop of cancel) stop();
		if (!agent.isIdle) this.violate(`${what}: ended, but the agent is not idle`);
		if (abortedAt !== undefined) {
			const took = this.clock.now - abortedAt;
			if (took > ABORT_GRACE) this.violate(`${what}: took ${took} ms to stop after the abort`);
			const later = this.network.requests.slice(requestsAtAbort).filter((request) => request.process === process);
			if (later.length > 0) this.violate(`${what}: ${later.length} requests after the abort`);
		}
		if (!threw && !left) {
			if (settled !== 1) this.violate(`${what}: reported its end ${settled} times`);
			if (started.size > 0) this.violate(`${what}: no result for ${[...started.keys()].join(", ")}`);
		}
		const delta = (name: keyof typeof seen): number => seen[name] - before[name];
		if (delta("agentStart") !== delta("agentEnd"))
			this.violate(`${what}: ${delta("agentStart")} agent_start, ${delta("agentEnd")} agent_end`);
		// The documented exception: a turn cancelled in its turn_start handlers has no turn_end.
		const cutShort = abortedAt !== undefined || left ? [0, 1] : [0];
		if (!threw && !cutShort.includes(delta("turnStart") - delta("turnEnd")))
			this.violate(`${what}: ${delta("turnStart")} turn_start, ${delta("turnEnd")} turn_end`);
		if (delta("settled") > 1) this.violate(`${what}: extensions saw it settle ${delta("settled")} times`);
		// A retry needs to write: a disk that failed excuses giving up.
		const diskFailed = this.disk.failures > failuresBefore;
		if (
			!threw &&
			!left &&
			!diskFailed &&
			abortedAt === undefined &&
			last?.role === "assistant" &&
			last.stopReason === "error"
		)
			this.checkGivenUp(what, this.network.requests.slice(firstRequest), last.errorMessage);
	}

	/** A run may end in an error only once the retries are spent, or when repeating cannot help. */
	private checkGivenUp(what: string, requests: readonly ModelRequest[], message: string | undefined): void {
		const turns = requests.filter((request) => request.kind === "turn");
		this.count("run failed");
		let failures = 0;
		for (let i = turns.length - 1; i >= 0 && turns[i]?.outcome === "failed"; i--) failures++;
		if (failures === 0 || turns.at(-1)?.final) return;
		if (failures < 4) this.violate(`${what}: gave up after ${failures} attempts: ${message}`);
	}

	/** What the host was told the model said, against what the model said. */
	private checkReply(message: AgentMessage, streamed: string): void {
		if (message.role !== "assistant") return;
		const text = messageText(message);
		if (text.includes("\uFFFD")) this.violate(`a reply has a broken character: ${text}`);
		if (message.stopReason === "aborted" || message.stopReason === "error") {
			this.trace.add(`agent: reply ${message.stopReason}: ${message.errorMessage ?? ""}`);
			this.count(`reply ${message.stopReason}`);
			return;
		}
		this.count("reply");
		const sent = message.responseId === undefined ? undefined : this.network.replies.get(message.responseId);
		if (!sent) {
			this.violate(`a finished reply (${message.stopReason}) that the model never sent: "${text}"`);
			return;
		}
		this.trace.add(`agent: reply ${sent.reply.id} whole`);
		if (!sent.whole) this.violate(`${sent.reply.id} counts as finished, but did not arrive whole`);
		if (message.model !== sent.model) this.violate(`${sent.reply.id} is from ${sent.model}, but says ${message.model}`);
		const expected = sent.reply.text.join("");
		if (text !== expected)
			this.violate(`${sent.reply.id} reads ${JSON.stringify(text)}, not ${JSON.stringify(expected)}`);
		if (streamed !== expected) this.violate(`${sent.reply.id} streamed ${JSON.stringify(streamed)}`);
		const calls = message.content.flatMap((block) => (block.type === "toolCall" ? [block] : []));
		if (
			JSON.stringify(calls.map((call) => call.arguments)) !== JSON.stringify(sent.reply.calls.map((call) => call.args))
		)
			this.violate(`${sent.reply.id} has other tool calls than the model made`);
		for (const call of calls)
			this.announced.push({ what: `the call ${call.id}`, needle: JSON.stringify(call.arguments).slice(1, -1) });
	}

	/** The agent is idle: nothing may be left open, and the file must hold the conversation. */
	private async checkIdle(program: Program): Promise<void> {
		const { agent, process } = program;
		await agent.flush().catch((error) => this.judge("flush", error));
		const timers = this.clock.pending(process);
		if (timers.length > 0) this.violate(`idle, but still waiting for ${timers.join(", ")}`);
		const open = this.network.open(process);
		if (open.length > 0) this.violate(`idle, but ${open.join(", ")} is still open`);
		await this.checkFile(agent.messages);
	}

	/** Reopen the file as another process would; `expected`: the conversation it must restore. */
	private async checkFile(expected?: readonly AgentMessage[]): Promise<void> {
		const text = this.written();
		const platform = {
			...this.network.platform(new Process(this.clock), NO_FAULTS),
			randomBytes: (n: number) => new Uint8Array(n),
		};
		const repo = new JsonlSessionRepo(this.disk.view(), platform, DIR, "/sim");
		if (text !== "") {
			try {
				const listed = (await repo.list())[0];
				if (!listed) {
					// The very first write failed or was cut short: there is no session yet, and nothing to lose.
					if (this.announced.length === 0 && !expected?.length) return;
					throw new Error("the session is not listed");
				}
				const store = await repo.open(listed);
				const entries = JSON.stringify(await store.getEntries());
				for (const { what, needle } of this.announced) {
					if (!entries.includes(JSON.stringify(needle).slice(1, -1)) && !entries.includes(needle))
						this.violate(`${what} is not in the file: ${needle}`);
				}
				this.announced.length = 0;
				if (expected) {
					const restored = (await restoreSession(store)).messages;
					const strip = (messages: readonly AgentMessage[]): string[] =>
						messages.filter((message) => message.role !== "system").map((message) => JSON.stringify(message));
					const [kept, live] = [strip(restored), strip(expected)];
					if (JSON.stringify(kept) !== JSON.stringify(live))
						this.violate(`the file restores ${kept.length} messages, the agent holds ${live.length}`);
				}
			} catch (error) {
				this.violate(`the session file does not open: ${toError(error).message}`);
			}
		}
		// Only once: what is checked is checked.
		for (const problem of this.network.problems.splice(0)) this.violate(problem);
	}

	private async step(program: Program): Promise<void> {
		const { random } = this;
		const { agent, assembly } = program;
		const signal = (): AbortHandle => {
			const handle = new AbortHandle();
			if (random.chance(0.3))
				this.clock.after(program.process, random.int(0, 3_000), "the user aborting", () => handle.abort());
			return handle;
		};
		const pick = random.next();
		if (pick < 0.62) {
			const text = `提问-${++this.serial} ${this.words(1, random.pick([4, 40])).join("")}`;
			this.trace.add(`user: asks ${text.split(" ")[0]}`);
			this.count("prompt");
			await this.consume(program, "prompt", agent.prompt(text));
		} else if (pick < 0.72) {
			this.trace.add("user: continues");
			this.count("resume");
			await this.consume(program, "resume", agent.resume());
		} else if (pick < 0.8) {
			this.trace.add("user: compacts");
			this.count("compact");
			const handle = signal();
			await assembly.compaction?.compact(agent, { signal: handle.signal }).then(
				(result) => this.trace.add(result ? "agent: compacted" : "agent: nothing to compact"),
				(error) => this.judge("compact", error),
			);
		} else if (pick < 0.92) {
			const entries = (await program.store.getEntries()).filter((entry) => entry.type === "message");
			if (entries.length === 0) return;
			const target = random.pick(entries);
			this.trace.add(`user: moves to ${target.id}`);
			this.count("move");
			const summarizer = random.chance(0.5) ? assembly.compaction?.summarizer(agent) : undefined;
			await assembly.navigation
				?.navigate(agent, target.id, { signal: signal().signal, ...(summarizer ? { summarizer } : {}) })
				.catch((error) => this.judge("move", error));
		} else {
			const model = random.pick(["sim-1", "sim-2"]);
			this.trace.add(`user: switches to ${model}`);
			this.count("model");
			agent.setModel(model);
		}
	}

	/** Everything the user does until the process dies or the steps are done. */
	private async live(process: Process, steps: { left: number }): Promise<void> {
		const program = await this.start(process);
		while (steps.left > 0) {
			steps.left--;
			await this.step(program);
			// Late timers of the step (an abort that came too late) are the user's, not the agent's.
			this.clock.drop(process);
			await this.checkIdle(program);
		}
		const { steering, followUp } = program.agent.clearQueue();
		const held = [...steering, ...followUp].map((message) => messageText(message));
		// What a failed write left behind may hold the text too: it is no entry.
		const isEntry = (line: string): boolean => {
			try {
				JSON.parse(line);
				return true;
			} catch {
				return false;
			}
		};
		const entries = this.written().split("\n").filter(isEntry);
		for (const [text, owner] of this.queued) {
			if (owner !== process) continue;
			const times = entries.filter((line) => line.includes(`"${text}"`)).length;
			if (times + held.filter((other) => other === text).length !== 1)
				this.violate(
					`${text} was accepted, and is ${times} times in the file, with ${held.join(", ") || "nothing"} in the queue`,
				);
		}
	}

	async run(): Promise<SimulationReport> {
		const { clock, random } = this;
		const unhandled = (error: unknown): void => this.violate(`nobody handled: ${toError(error).message}`);
		process.on("unhandledRejection", unhandled);
		const steps = { left: this.steps };
		try {
			let failedStarts = 0;
			while (steps.left > 0 && this.violations.length === 0) {
				const program = new Process(clock);
				if (this.crashes && random.chance(0.5)) {
					const at = random.pick([50, 2_000, 20_000, 200_000]);
					const kill = (): void => {
						this.trace.add("program: dies");
						this.count("crash");
						program.kill();
					};
					clock.after(steps, random.int(0, at), "the crash", kill);
				}
				const life = this.live(program, steps).then(
					() => "done" as const,
					(error) => {
						if (!toError(error).message.includes(DISK_FAILURE) || ++failedStarts > 50) throw error;
						this.trace.add("program: could not start");
						return "failed" as const;
					},
				);
				await clock.drive(Promise.race([life, program.died]));
				clock.drop(steps);
				if (!program.alive) await this.checkFile();
			}
		} catch (error) {
			this.violate(toError(error).stack ?? String(error));
		}
		await clock.settle();
		process.off("unhandledRejection", unhandled);
		return {
			seed: this.seed,
			protocol: this.protocol,
			violations: this.violations,
			trace: this.trace.lines,
			counts: this.counts,
		};
	}
}
