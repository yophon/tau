// P115: one set of scenarios every host environment runs (Node, both QuickJS generations, headless
// Chromium, the mini-program bundle, the React Native adapter), each with the lightweight loop and
// with the default Agent. Pure ECMAScript over the kernel's public entries: the model channel and
// the platform come from the caller (ScenarioHost), and nothing here touches a host API or a timer.
// A run is reduced to a summary without timestamps or ids, which every environment compares with
// the one Node produced.
import { createStructuredOutput, OUTPUT_TOOL, outputTool } from "@yophon/tau-ext-output";
import {
	AbortHandle,
	Agent,
	type AgentEvent,
	type AgentMessage,
	type ChatTransport,
	ExtensionRegistry,
	InMemorySessionStore,
	messageText,
	type Platform,
	restoreSession,
	SessionRecorder,
	type Tool,
	textResult,
} from "@yophon/tau-kernel";
import { runLoop } from "@yophon/tau-kernel/loop";
import { fixedTools } from "@yophon/tau-kernel/loop/tools";

/** What the scripted model answers one request with. */
export interface ScenarioReply {
	/** The text it streams, one piece a stream event. */
	text?: readonly string[];
	/** A tool call instead of an answer. */
	call?: { id: string; name: string; args: Record<string, unknown> };
	/** After the text the stream stays open: it ends only when the request is cancelled. */
	hold?: boolean;
}

export interface ScenarioChannel {
	transport: ChatTransport;
	/** How many requests reached the scripted model. */
	requests(): number | Promise<number>;
	/**
	 * `listener` runs once a held reply is reached: everything before the hold was read and the read
	 * that follows is waiting. The cancellation scenario cancels from here, so no clock is involved.
	 */
	onHold(listener: () => void): void;
}

export interface ScenarioHost {
	/** The default Agent's platform; the loop takes none. */
	platform: Platform;
	/** A model channel that answers each request with the next reply. */
	open(replies: readonly ScenarioReply[]): ScenarioChannel | Promise<ScenarioChannel>;
}

/** One run, as every environment must reproduce it. */
export interface RunSummary {
	/** Requests the scripted model received. */
	requests: number;
	/** The roles of the messages each request carried. */
	sent: string[];
	/** Event types, in order. */
	events: string[];
	/** The streamed text. */
	text: string;
	/** The roles of the conversation the run ended with (agent_end). */
	roles: string[];
	/** The last reply's stop reason. */
	stop: string;
	/** agent_settled.aborted. */
	aborted: boolean;
	/** The arguments the tool ran with. */
	ran: string[];
	/** The tool results the conversation holds. */
	results: string[];
	/**
	 * What was stored. The loop: each appended message's role, with "!" when it ended the run
	 * (info.final). The Agent: the session's entries, a message entry as its role.
	 */
	stored: string[];
}

export type ScenarioName = "stream" | "tool" | "cancel" | "continue" | "output";
export type ScenarioSummary = Record<ScenarioName, { loop: RunSummary; agent: RunSummary }>;

const MODEL = "scenario-model";
const SYSTEM = "你是场景里的助手，回答要短。";

const REPLIES = {
	stream: [{ text: ["你好，", "世界 ☀️"] }],
	tool: [{ call: { id: "call_1", name: "lookup", args: { city: "北京" } } }, { text: ["北京今天", "晴，25°C"] }],
	cancel: [{ text: ["先说", "一半"], hold: true }],
	first: [{ text: ["记住了"] }],
	second: [{ text: ["暗号是", "青柠 🍋"] }],
	output: [
		{ call: { id: "call_1", name: OUTPUT_TOOL, args: { city: "北京", high: 99 } } },
		{ call: { id: "call_2", name: OUTPUT_TOOL, args: { city: "北京", high: 25 } } },
	],
} satisfies Record<string, ScenarioReply[]>;

function lookup(ran: string[]): Tool {
	return {
		name: "lookup",
		description: "查一个城市的天气",
		parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
		execute: async (args) => {
			ran.push(String(args.city));
			return textResult(`${String(args.city)}：晴，25°C`);
		},
	};
}

interface Probe {
	channel: ScenarioChannel;
	/** The host's transport, noting what each request carried. */
	transport: ChatTransport;
	sent: string[];
}

async function connect(host: ScenarioHost, replies: readonly ScenarioReply[]): Promise<Probe> {
	const channel = await host.open(replies);
	const sent: string[] = [];
	const transport: ChatTransport = (request) => {
		sent.push(request.messages.map((message) => message.role).join(","));
		return channel.transport(request);
	};
	transport.provider = channel.transport.provider;
	transport.api = channel.transport.api;
	return { channel, transport, sent };
}

async function summarize(
	run: AsyncIterable<AgentEvent>,
	probe: Probe,
	ran: string[],
	stored: string[],
): Promise<RunSummary> {
	const events: string[] = [];
	let text = "";
	let aborted = false;
	let messages: readonly AgentMessage[] = [];
	for await (const event of run) {
		events.push(event.type);
		if (event.type === "text_delta") text += event.delta;
		else if (event.type === "agent_end") messages = event.messages;
		else if (event.type === "agent_settled") aborted = event.aborted;
	}
	let stop = "";
	const results: string[] = [];
	for (const message of messages) {
		if (message.role === "assistant") stop = message.stopReason;
		else if (message.role === "toolResult") results.push(messageText(message));
	}
	return {
		requests: await probe.channel.requests(),
		sent: probe.sent,
		events,
		text,
		roles: messages.map((message) => message.role),
		stop,
		aborted,
		ran,
		results,
		stored,
	};
}

interface LoopRun {
	summary: RunSummary;
	/** The host's own store: one JSON row a message, as `append` received them. */
	rows: string[];
}

/** The lightweight loop: the host keeps the messages, and cancels through its own signal. */
async function loopRun(
	host: ScenarioHost,
	replies: readonly ScenarioReply[],
	input: string,
	options: { rows?: string[]; cancel?: boolean } = {},
): Promise<LoopRun> {
	const probe = await connect(host, replies);
	const ran: string[] = [];
	const stored: string[] = [];
	const rows = options.rows ?? [];
	const cancel = new AbortHandle();
	if (options.cancel) probe.channel.onHold(() => cancel.abort());
	const run = runLoop({
		model: MODEL,
		transport: probe.transport,
		systemPrompt: SYSTEM,
		input,
		history: rows.map((row) => JSON.parse(row) as AgentMessage),
		tools: fixedTools([lookup(ran)]),
		signal: cancel.signal,
		append(message, info) {
			stored.push(info.final ? `${message.role}!` : message.role);
			rows.push(JSON.stringify(message));
		},
	});
	return { summary: await summarize(run, probe, ran, stored), rows };
}

interface AgentRunResult {
	summary: RunSummary;
	store: InMemorySessionStore;
}

/** The default Agent over a session; with `store`, one restored as a host resumes it. */
async function agentRun(
	host: ScenarioHost,
	replies: readonly ScenarioReply[],
	input: string,
	options: { store?: InMemorySessionStore; cancel?: boolean } = {},
): Promise<AgentRunResult> {
	const probe = await connect(host, replies);
	const ran: string[] = [];
	const store =
		options.store ?? new InMemorySessionStore({ id: "scenario", cwd: "/", timestamp: "" }, host.platform.randomBytes);
	const agent = new Agent({
		model: { id: MODEL },
		transport: probe.transport,
		platform: host.platform,
		systemPrompt: SYSTEM,
		tools: [lookup(ran)],
		initialMessages: (await restoreSession(store)).messages,
		session: await SessionRecorder.open(store),
	});
	if (options.cancel) probe.channel.onHold(() => agent.abort());
	const summary = await summarize(agent.prompt(input), probe, ran, []);
	for (const entry of await store.getEntries()) {
		summary.stored.push(entry.type === "message" ? entry.message.role : entry.type);
	}
	return { summary, store };
}

/** Continue a conversation an earlier run left: the loop from the host's rows, the Agent from its session. */
async function continued(host: ScenarioHost): Promise<{ loop: RunSummary; agent: RunSummary }> {
	const earlier = await loopRun(host, REPLIES.first, "记住暗号：青柠");
	const loop = await loopRun(host, REPLIES.second, "暗号是什么？", { rows: earlier.rows });
	const session = await agentRun(host, REPLIES.first, "记住暗号：青柠");
	const agent = await agentRun(host, REPLIES.second, "暗号是什么？", { store: session.store });
	return { loop: loop.summary, agent: agent.summary };
}

const WEATHER = {
	type: "object",
	properties: { city: { type: "string", pattern: "^\\p{Script=Han}+$" }, high: { type: "integer", maximum: 60 } },
	required: ["city", "high"],
	additionalProperties: false,
};

/** P123: a value that matches a schema, handed in wrong once. `ran` holds the value each usage got. */
async function structured(host: ScenarioHost): Promise<{ loop: RunSummary; agent: RunSummary }> {
	const input = "北京今天最高多少度？";
	const loopProbe = await connect(host, REPLIES.output);
	const output = outputTool({ schema: WEATHER });
	const run = runLoop({
		model: MODEL,
		transport: loopProbe.transport,
		systemPrompt: SYSTEM,
		input,
		tools: fixedTools([output.tool]),
	});
	const loop = await summarize(run, loopProbe, [], []);
	loop.ran.push(JSON.stringify(output.result()?.value));

	const agentProbe = await connect(host, REPLIES.output);
	const structuredOutput = createStructuredOutput();
	const agent = new Agent({
		model: { id: MODEL },
		transport: agentProbe.transport,
		platform: host.platform,
		systemPrompt: SYSTEM,
		extensions: await ExtensionRegistry.load([structuredOutput.extension], { strict: true }),
	});
	const events: AgentEvent[] = [];
	const value = await structuredOutput.request(agent, input, {
		schema: WEATHER,
		onEvent: (event) => void events.push(event),
	});
	async function* replay(): AsyncGenerator<AgentEvent> {
		yield* events;
	}
	return { loop, agent: await summarize(replay(), agentProbe, [JSON.stringify(value)], []) };
}

/** Every scenario with both usages, one after the other. */
export async function runScenarios(host: ScenarioHost): Promise<ScenarioSummary> {
	return {
		stream: {
			loop: (await loopRun(host, REPLIES.stream, "打个招呼")).summary,
			agent: (await agentRun(host, REPLIES.stream, "打个招呼")).summary,
		},
		tool: {
			loop: (await loopRun(host, REPLIES.tool, "北京天气怎么样？")).summary,
			agent: (await agentRun(host, REPLIES.tool, "北京天气怎么样？")).summary,
		},
		cancel: {
			loop: (await loopRun(host, REPLIES.cancel, "慢慢说", { cancel: true })).summary,
			agent: (await agentRun(host, REPLIES.cancel, "慢慢说", { cancel: true })).summary,
		},
		continue: await continued(host),
		output: await structured(host),
	};
}
