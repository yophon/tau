// Controlling a run: reading its events, leaving early, running without a reader, cancelling,
// and the two limits a host meets (one run at a time, a cap on turns).
// Run: node examples/embed/control-runs.ts
// The model is scripted, so this needs no API key and prints the same text every time.
import {
	Agent,
	type AgentEvent,
	type AgentOptions,
	defaultPlatform,
	errorResult,
	messageText,
	type TauAbortSignal,
	TauError,
	type Tool,
	textResult,
	toolResultText,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";

/** Wait `ms`, or until the signal fires. */
const pause = (ms: number, signal?: TauAbortSignal): Promise<void> =>
	new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			resolve();
		});
	});

// #region slow-tool
/** A tool that works page by page, reports each page, and stops when its run is cancelled. */
const crawl: Tool = {
	name: "crawl",
	description: "Fetch the pages of a site.",
	parameters: {
		type: "object",
		properties: { site: { type: "string" } },
		required: ["site"],
	},
	async execute(args, signal, onUpdate) {
		for (let page = 1; page <= 3; page++) {
			onUpdate?.(`${String(args.site)}: page ${page} of 3`);
			await pause(20, signal);
			// The kernel does not stop a running tool: the tool watches the signal and returns.
			// What it returns is recorded as its result, so say how far it got.
			if (signal?.aborted) return errorResult(`Stopped at page ${page} of 3.`);
		}
		return textResult("3 pages fetched.");
	},
};
// #endregion

// #region helpers
/** The scripted model's first reply in most parts below: one call of the tool. */
const crawlDocs = { toolCalls: [{ name: "crawl", arguments: { site: "docs" } }] };

/** An agent with the tool above and a model that follows `replies`, its text sent 12 characters at a time. */
function newAgent(replies: ScriptedReply[], options: Partial<AgentOptions> = {}) {
	const transport = scriptedTransport(replies, { chunkSize: 12 });
	const agent = new Agent({
		platform: defaultPlatform(),
		model: { id: "scripted" },
		transport,
		tools: [crawl],
		...options,
	});
	return { agent, transport };
}

/** One line for each event of these runs. */
function print(event: AgentEvent): void {
	const name = event.type.padEnd(18);
	if (event.type === "text_delta") console.log(`${name}${JSON.stringify(event.delta)}`);
	else if (event.type === "assistant_message") console.log(`${name}stopReason: ${event.message.stopReason}`);
	else if (event.type === "tool_start") console.log(`${name}${event.toolCall.name}`);
	else if (event.type === "tool_update") console.log(`${name}${event.partialOutput}`);
	else if (event.type === "tool_result") console.log(`${name}${toolResultText(event.result)}`);
	else if (event.type === "agent_end") console.log(`${name}${event.messages.length} messages`);
	else if (event.type === "agent_settled") console.log(`${name}aborted: ${event.aborted}`);
}
// #endregion

/** The roles in the conversation, tool results with their text. */
function transcript(agent: Agent): string {
	return agent.messages
		.filter((message) => message.role !== "system")
		.map((message) => (message.role === "toolResult" ? `toolResult "${messageText(message)}"` : message.role))
		.join(", ");
}

console.log("== 1. prompt(): the run advances as you read its events ==");
{
	// #region read
	const { agent } = newAgent([crawlDocs, "The docs have 3 pages."]);
	// prompt() returns an async iterator and starts nothing by itself: the run begins with the
	// first read, and the loop takes its next step only when you ask for the next event.
	for await (const event of agent.prompt("How many pages do the docs have?")) {
		print(event);
	}
	// The loop is over: the agent is idle and takes the next prompt.
	console.log(`idle: ${agent.isIdle}`);
	// #endregion
}

console.log("\n== 2. Leaving the loop early cancels the run ==");
{
	// #region early-exit
	const { agent, transport } = newAgent([crawlDocs, "never requested"]);
	for await (const event of agent.prompt("How many pages do the docs have?")) {
		print(event);
		// `break`, `return` and a throw inside the loop all cancel the run.
		if (event.type === "tool_update") break;
	}
	// The loop is left only after the tool returned and its result was recorded.
	console.log(`idle: ${agent.isIdle}, requests sent: ${transport.requests.length}`);
	console.log(`conversation: ${transcript(agent)}`);
	// #endregion
}

console.log("\n== 3. startPrompt(): the run goes on whether or not anyone listens ==");
{
	// #region start-prompt
	const { agent } = newAgent([crawlDocs, "The docs have 3 pages."]);
	// startPrompt() starts the run right away and returns a handle instead of an iterator.
	const run = agent.startPrompt("How many pages do the docs have?");
	// A listener receives the events from now on. Events that fired before it subscribed are not replayed.
	const unsubscribe = run.subscribe((event) => {
		print(event);
		if (event.type === "tool_update") {
			// The window closes: stop listening. Unlike leaving a for-await loop, this cancels nothing.
			unsubscribe();
			console.log("(unsubscribed)");
		}
	});
	// `done` resolves once the run is over. It rejects when the run threw.
	await run.done;
	console.log(`idle: ${agent.isIdle}`);
	console.log(`answer: ${messageText(agent.messages.at(-1)!)}`);
	// #endregion
}

console.log("\n== 4. abort(): what a cancelled run leaves behind ==");
{
	// #region abort
	const twoCalls = {
		toolCalls: [
			{ name: "crawl", arguments: { site: "docs" } },
			{ name: "crawl", arguments: { site: "blog" } },
		],
	};
	// Tools of one reply run in parallel by default. "sequential" runs them one after the other, so
	// the second call has not started when the run is cancelled.
	const { agent, transport } = newAgent([twoCalls, "never requested"], { toolExecution: "sequential" });
	for await (const event of agent.prompt("Crawl the docs and the blog.")) {
		print(event);
		// abort() only signals. The run still ends through agent_end and agent_settled.
		if (event.type === "tool_update") agent.abort();
	}
	console.log(`idle: ${agent.isIdle}, requests sent: ${transport.requests.length}`);
	// #endregion
}

console.log("\n== 5. A signal of your own ==");
{
	// #region signal
	const { agent } = newAgent(["The docs have 3 pages."]);
	// prompt(), resume(), startPrompt() and startResume() take a signal as their last argument: a
	// standard AbortSignal fits. Firing it cancels the run exactly as agent.abort() does.
	const controller = new AbortController();
	for await (const event of agent.prompt("How many pages do the docs have?", controller.signal)) {
		print(event);
		if (event.type === "text_delta") controller.abort();
	}
	// #endregion
}

console.log("\n== 6. One run at a time ==");
{
	// #region busy
	const { agent } = newAgent(["First answer.", "Second answer."]);
	const first = agent.startPrompt("First question.");
	// The first run holds the agent. A second one is refused, not queued.
	const second = agent.startPrompt("Second question.");
	try {
		await second.done;
	} catch (error) {
		if (error instanceof TauError) console.log(`second run: ${error.code}: ${error.message}`);
	}
	// To add to a run in progress use steer() or followUp(); to ask next, wait for the run to end.
	await first.done;
	await agent.startPrompt("Second question.").done;
	console.log(`answers: ${agent.messages.filter((message) => message.role === "assistant").length}`);
	// #endregion
}

console.log("\n== 7. maxTurnsPerPrompt: a cap on turns ==");
{
	// #region max-turns
	// The scripted model calls the tool in each of its first two replies. With a cap of two turns
	// the third request, which would bring the answer, is never sent.
	const { agent, transport } = newAgent([crawlDocs, crawlDocs, "The docs have 3 pages."], { maxTurnsPerPrompt: 2 });
	try {
		for await (const _event of agent.prompt("How many pages do the docs have?")) {
			// Two turns run here.
		}
	} catch (error) {
		if (error instanceof TauError) console.log(`${error.code}: ${error.message}`);
	}
	// Everything up to the limit is in the conversation, and the agent is idle.
	console.log(`idle: ${agent.isIdle}, requests sent: ${transport.requests.length}`);
	console.log(`conversation: ${transcript(agent)}`);
	// resume() runs the loop on the conversation as it stands, with a fresh budget of turns.
	for await (const _event of agent.resume()) {
		// The model answers the last tool result.
	}
	console.log(`answer: ${messageText(agent.messages.at(-1)!)}`);
	// #endregion
}
