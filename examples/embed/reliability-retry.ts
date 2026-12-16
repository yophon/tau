// Retries of failed model requests on a bare Agent, and how a host reads the outcome of a run.
// Run: node examples/embed/reliability-retry.ts

import { createRetry, type RetryEvent } from "@yophon/tau-ext-retry";
import {
	Agent,
	type AgentEvent,
	type AssistantMessage,
	type ChatTransport,
	defaultPlatform,
	type Extension,
	ExtensionRegistry,
	messageText,
	TauError,
	type Tool,
	textResult,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";

/** The lines a run produced, in order: the host's events and the retry events together. */
let trace: string[] = [];

// #region install
// The retry events reach the host through this callback. They are not in the agent's event stream.
const onEvent = (event: RetryEvent): void => {
	if (event.type === "auto_retry_start") {
		trace.push(`retry ${event.attempt}/${event.maxAttempts} in ${event.delayMs} ms: ${event.errorMessage}`);
	} else {
		trace.push(`retry end: ${event.success ? "recovered" : `gave up (${event.finalError})`}`);
	}
};

async function agentWith(transport: ChatTransport, fallback?: { transport: ChatTransport; model: string }) {
	const retry = createRetry({
		// Up to 3 retries; the first waits baseDelayMs, each later one twice as long. The waits are
		// real (Platform.sleep), so this example shortens the default of 2000 ms.
		retry: { maxRetries: 3, baseDelayMs: 10 },
		// Optional: the models to move to once the retries on the current one are spent.
		...(fallback
			? {
					fallback: {
						routes: [{ ...fallback, label: `backup/${fallback.model}` }],
						onSwitch: (event) => trace.push(`switch ${event.from} -> ${event.to} (${event.reason})`),
					},
				}
			: {}),
		onEvent,
	});
	// createRetry() returns an object; the extension is its `extension` member. It goes last in
	// the list, after every other extension.
	const registry = await ExtensionRegistry.load([retry.extension], { strict: true });
	return new Agent({ platform: defaultPlatform(), model: { id: "main" }, transport, extensions: registry });
}
// #endregion

// #region outcome
type Outcome = { status: "answered"; text: string } | { status: "failed"; error: string } | { status: "cancelled" };

/** Right: follow the run to its end, then read the last reply the model gave. */
async function ask(agent: Agent, input: string): Promise<Outcome> {
	// The text of the replies that stand, and the text of the reply being streamed right now.
	let text = "";
	let streaming = "";
	let last: AssistantMessage | undefined;
	let aborted = false;
	for await (const event of agent.prompt(input)) {
		trace.push(describe(event));
		if (event.type === "text_delta") streaming += event.delta;
		if (event.type === "assistant_message") {
			// Remember the reply and decide nothing yet: a failed attempt may be run again.
			last = event.message;
			// What a failed attempt streamed before it failed is not part of the answer: only the
			// text of a reply that did not fail is kept.
			if (event.message.stopReason !== "error") text += streaming;
			streaming = "";
		}
		if (event.type === "agent_settled") aborted = event.aborted;
	}
	// The run is over. Cancelled or not is agent_settled's flag; failed or not is the last reply's stopReason.
	if (aborted) return { status: "cancelled" };
	if (last?.stopReason === "error") return { status: "failed", error: last.errorMessage ?? "Model request failed" };
	return { status: "answered", text };
}

/** Wrong: treat the first failed attempt as the result. Leaving the loop cancels the run, so no retry happens. */
async function askAndGiveUpEarly(agent: Agent, input: string): Promise<Outcome> {
	for await (const event of agent.prompt(input)) {
		if (event.type === "assistant_message" && event.message.stopReason === "error") {
			return { status: "failed", error: event.message.errorMessage ?? "Model request failed" };
		}
	}
	return { status: "answered", text: "" };
}
// #endregion

function describe(event: AgentEvent): string {
	if (event.type === "text_delta") return `text_delta ${JSON.stringify(event.delta)}`;
	if (event.type === "assistant_message") {
		const error = event.message.errorMessage ? ` (${event.message.errorMessage})` : "";
		return `assistant_message stopReason=${event.message.stopReason}${error}`;
	}
	if (event.type === "agent_end") return `agent_end, last message: ${event.messages.at(-1)?.role}`;
	if (event.type === "agent_settled") return `agent_settled aborted=${event.aborted}`;
	if (event.type === "tool_start" || event.type === "tool_result") return `${event.type} ${event.toolCall.name}`;
	return event.type;
}

async function scene(title: string, run: () => Promise<Outcome>, showTrace = true): Promise<void> {
	trace = [];
	const outcome = await run();
	console.log(`\n${title}`);
	if (showTrace) for (const line of trace) console.log(`  ${line}`);
	const detail =
		outcome.status === "answered"
			? `: ${JSON.stringify(outcome.text)}`
			: outcome.status === "failed"
				? `: ${outcome.error}`
				: "";
	console.log(`  => ${outcome.status}${detail}`);
}

// #region breaks-off
/** A model whose first reply breaks off in the middle of the text. */
function breaksOffOnce(then: ScriptedReply): ChatTransport {
	const rest = scriptedTransport([then]);
	let first = true;
	return (request) => {
		if (!first) return rest(request);
		first = false;
		return (async function* () {
			yield { type: "text_delta" as const, delta: "The capital of Fr" };
			throw new TauError("stream_error", "stream was interrupted");
		})();
	};
}
// #endregion

const rateLimited = { error: "HTTP 429: rate limit exceeded" };
const alwaysRateLimited = () => scriptedTransport(Array.from({ length: 4 }, () => rateLimited));

await scene("A reply that breaks off, then succeeds", async () =>
	ask(await agentWith(breaksOffOnce("The capital of France is Paris.")), "What is the capital of France?"),
);

const wrong = scriptedTransport([rateLimited, "Paris."]);
await scene(
	"The same kind of failure, read the wrong way",
	async () => askAndGiveUpEarly(await agentWith(wrong), "What is the capital of France?"),
	false,
);
console.log(`  model requests: ${wrong.requests.length}`);

await scene("A failure that is not transient: no retry and no retry event", async () =>
	ask(await agentWith(scriptedTransport([{ error: "HTTP 401: invalid API key" }])), "Hello?"),
);

await scene("A request that keeps failing: the retries run out", async () =>
	ask(await agentWith(alwaysRateLimited()), "Hello?"),
);

await scene("The same, with a fallback model", async () =>
	ask(
		await agentWith(alwaysRateLimited(), {
			transport: scriptedTransport(["Hello from the backup model."]),
			model: "backup",
		}),
		"Hello?",
	),
);

await scene("Without the retry extension a transient failure ends the run", async () =>
	ask(new Agent({ model: { id: "main" }, transport: scriptedTransport([rateLimited]) }), "Hello?"),
);

// A failure in a later turn: the text of the earlier reply, which stood, is kept.
const lookUp: Tool = {
	name: "look_up",
	description: "Look a fact up.",
	parameters: { type: "object", properties: {} },
	execute: async () => textResult("Paris"),
};
await scene("The second turn of a run fails once: the first turn's text is kept", async () => {
	const transport = scriptedTransport([
		{ text: "Let me look that up. ", toolCalls: [{ name: "look_up" }] },
		rateLimited,
		"It is Paris.",
	]);
	const retry = createRetry({ retry: { baseDelayMs: 10 }, onEvent });
	const registry = await ExtensionRegistry.load([retry.extension], { strict: true });
	const agent = new Agent({ model: { id: "main" }, transport, tools: [lookUp], extensions: registry });
	return ask(agent, "What is the capital of France?");
});

// #region no-switch
// The fallback model is asked only while nothing of this run has come from any model. Here the
// first request (a tool call) succeeds and every later one fails: the retries run out, and the
// run fails without a single request to the fallback model.
const unavailable = { error: "HTTP 503: service unavailable" };
const backup = scriptedTransport(["It is Paris, says the backup model."]);
const withFallback = () =>
	createRetry({
		retry: { baseDelayMs: 10 },
		fallback: { routes: [{ transport: backup, model: "backup", label: "backup/backup" }] },
		onEvent,
	});
// #endregion
const failsAfterTool = () => scriptedTransport([{ toolCalls: [{ name: "look_up" }] }, ...Array(4).fill(unavailable)]);

await scene("A later turn fails: the fallback model is not asked", async () => {
	const registry = await ExtensionRegistry.load([withFallback().extension], { strict: true });
	const agent = new Agent({
		model: { id: "main" },
		transport: failsAfterTool(),
		tools: [lookUp],
		extensions: registry,
	});
	return ask(agent, "What is the capital of France?");
});
console.log(`  requests to the fallback model: ${backup.requests.length}`);

await scene("Continuing the failed run on another model", async () => {
	// #region continue-elsewhere
	// Where the next requests go, while the host wants them somewhere else.
	let reroute: { transport: ChatTransport; model: string } | undefined;
	// A prepare_request handler may send one request to another transport and model. The agent's own
	// model and transport stay as they are. Register it before the retry extension.
	const routing: Extension = (api) => {
		api.on("prepare_request", () => reroute);
	};
	const registry = await ExtensionRegistry.load([routing, withFallback().extension], { strict: true });
	const agent = new Agent({
		model: { id: "main" },
		transport: failsAfterTool(),
		tools: [lookUp],
		extensions: registry,
	});

	const outcome = await ask(agent, "What is the capital of France?");
	if (outcome.status !== "failed") return outcome;
	// The run failed after its tool call. resume() runs the loop again on the conversation as it
	// stands, without a new user message; while `reroute` is set its requests go to the backup model.
	reroute = { transport: backup, model: "backup" };
	try {
		for await (const event of agent.resume()) trace.push(describe(event));
	} finally {
		reroute = undefined;
	}
	// #endregion
	// Print only what resume() brought: the failed run is the one above.
	trace = ["(the first run fails as above)", ...trace.slice(trace.indexOf("agent_settled aborted=false") + 1)];
	const last = agent.messages.at(-1);
	return last?.role === "assistant" && last.stopReason !== "error"
		? { status: "answered", text: messageText(last) }
		: { status: "failed", error: "still failing" };
});
console.log(`  the backup model was asked for: ${backup.requests.at(-1)?.model}`);
