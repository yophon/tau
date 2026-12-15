// The lightweight loop: one function call answers one question, and the host keeps the messages.
// There is no Agent object, no session log and no extension registry: runLoop() takes the history
// you stored, asks the model, runs the tools you gave it, and hands you every new message to store.
//
// Run it without an API key (a scripted model answers):   node examples/loop/main.ts
// Run it against your own OpenAI-compatible endpoint:      TAU_BASE_URL=… TAU_MODEL=… node examples/loop/main.ts --live
// (--live is required: a shell that happens to have these variables set never sends a billed request by accident.)
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentEvent,
	type AgentMessage,
	type AssistantMessage,
	type ChatTransport,
	defaultPlatform,
	errorResult,
	type Tool,
	type ToolResultMessage,
	textResult,
	toolResultText,
} from "@yophon/tau-kernel";
import { inspectHistory, runLoop } from "@yophon/tau-kernel/loop";
import { fixedTools } from "@yophon/tau-kernel/loop/tools";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

// #region channel
/**
 * The model channel of one run. With --live it is the endpoint TAU_BASE_URL and TAU_MODEL name; otherwise
 * a scripted one that answers the n-th request with the n-th reply, so the example runs offline and
 * prints the same text every time.
 */
function channel(replies: ScriptedReply[]): { model: string; transport: ChatTransport } {
	if (!process.argv.includes("--live")) return { model: "scripted", transport: scriptedTransport(replies) };
	const { TAU_BASE_URL: baseUrl, TAU_MODEL: model, TAU_API_KEY: apiKey } = process.env;
	if (!baseUrl || !model) throw new Error("--live needs TAU_BASE_URL and TAU_MODEL");
	return { model, transport: createOpenAICompatTransport({ baseUrl, apiKey, model }, defaultPlatform()) };
}
// #endregion

// #region show
/**
 * Print a run as it happens. The events are for display only: the messages themselves arrive
 * through `append`, also when the run throws or this loop is left early.
 */
async function show(run: AsyncIterable<AgentEvent>): Promise<void> {
	let reply: AssistantMessage | undefined;
	for await (const event of run) {
		if (event.type === "text_delta") process.stdout.write(event.delta);
		else if (event.type === "tool_start") {
			console.log(`[tool] ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
		} else if (event.type === "tool_result") {
			console.log(`[tool ${event.result.isError ? "error" : "result"}] ${toolResultText(event.result)}`);
		} else if (event.type === "assistant_message") {
			reply = event.message;
		}
	}
	// The last reply tells how the run ended. A failed request does not throw: it is a reply with
	// stopReason "error".
	if (reply?.stopReason === "error") console.log(`[failed] ${reply.errorMessage}`);
	else console.log();
}
// #endregion

const SYSTEM_PROMPT = "Keep every answer to one sentence.";

console.log("== 1. Two questions, messages kept in an array ==");

// #region memory
// The host owns the conversation: here it is just an array.
const history: AgentMessage[] = [];

// `append` is called once for each new message, in order: the question, then every reply and tool
// result. The first run also stores a system message, which records the system prompt and the tools
// the model was told about: keep it with the rest. runLoop() works on a private copy of `history`,
// so pushing to the same array while it runs is safe.
const remember = (message: AgentMessage): void => {
	history.push(message);
};

console.log("> What is the capital of France?");
await show(
	runLoop({
		...channel(["The capital of France is Paris."]),
		systemPrompt: SYSTEM_PROMPT,
		history,
		input: "What is the capital of France?",
		append: remember,
	}),
);

// The second call passes what the first one stored, so the model sees the whole conversation.
console.log("> And of Italy?");
await show(
	runLoop({
		...channel([(request) => `Rome. (This request carried ${request.messages.length} messages.)`]),
		systemPrompt: SYSTEM_PROMPT,
		history,
		input: "And of Italy?",
		append: remember,
	}),
);
console.log(`stored: ${history.map((message) => message.role).join(", ")}`);
// #endregion

// #region tools
const FORECASTS: Record<string, string> = { Paris: "light rain, 18 C", Rome: "sunny, 27 C" };

const getWeather: Tool = {
	name: "get_weather",
	description: "Today's weather in a city.",
	// A JSON Schema object. Arguments are checked against it before execute() runs.
	parameters: {
		type: "object",
		properties: { city: { type: "string", description: "City name, e.g. Paris" } },
		required: ["city"],
	},
	async execute(args) {
		const forecast = FORECASTS[String(args.city)];
		// An error result goes back to the model like any other result, so it can correct itself.
		return forecast ? textResult(forecast) : errorResult(`No forecast for ${String(args.city)}`);
	},
};

// fixedTools() turns a list of tools into what runLoop() accepts. These tools run as soon as the
// model calls them: the lightweight loop has no approval step.
const tools = fixedTools([getWeather]);
// #endregion

// #region file-store
/** One line of the file: a message, and whether it ended its run. */
interface Row {
	message: AgentMessage;
	final: boolean;
}

function readRows(file: string): Row[] {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Row);
}

/**
 * `final` is true when, with this message stored, the history asks the model nothing more: normally
 * a reply that calls no tool. Writing it in the same line as the message means a restart can tell a
 * finished run from one that was cut off, whatever the moment the process died.
 */
function appendRow(file: string, message: AgentMessage, final: boolean): void {
	appendFileSync(file, `${JSON.stringify({ message, final })}\n`);
}
// #endregion

// #region resume
/**
 * What a restarted process does before it asks anything: read the file and settle what a crash left
 * behind. Returns true when the stored history is still waiting for the model.
 */
function recover(file: string): boolean {
	const rows = readRows(file);
	// inspectHistory() pairs tool calls with their results. `pending` lists the calls whose result never
	// reached the file. runLoop() refuses such a history, so the host stores a result for each first.
	const { pending } = inspectHistory(rows.map((row) => row.message));
	for (const call of pending) {
		console.log(`[recover] ${call.name} (${call.id}) has no stored result; storing an error result`);
		// Whether the tool ran is unknown here. This tool only reads, so asking the model to call it again
		// is harmless. For a tool with side effects, find out what happened before you answer for it.
		const interrupted: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "Interrupted before the result was stored. Call the tool again." }],
			isError: true,
			timestamp: Date.now(),
		};
		appendRow(file, interrupted, false);
	}
	// A system message can be stored on its own (the prompt or the tools changed), so skip those.
	const last = rows.findLast((row) => row.message.role !== "system");
	return pending.length > 0 || (last !== undefined && !last.final);
}

/** Continue the conversation in `file` with one more question. */
async function continueChat(file: string, replies: ScriptedReply[], input: string): Promise<void> {
	// One channel for both runs below: the resumed run and the new question take their replies from
	// the same script, in order.
	const model = channel(replies);
	const run = (question?: string) =>
		show(
			runLoop({
				...model,
				systemPrompt: SYSTEM_PROMPT,
				tools,
				history: readRows(file).map((row) => row.message),
				// Without `input` the loop answers the history as it stands.
				input: question,
				append: (message, { final }) => appendRow(file, message, final),
			}),
		);
	if (recover(file)) {
		console.log("[recover] the last run did not finish; resuming it");
		await run();
	}
	console.log(`> ${input}`);
	await run(input);
}
// #endregion

const dir = mkdtempSync(join(tmpdir(), "tau-example-loop-"));
const chatFile = join(dir, "chat.jsonl");

try {
	console.log("\n== 2. A tool loop, every message appended to a JSONL file ==");
	console.log("> Do I need an umbrella in Paris today?");
	// #region file-run
	await show(
		runLoop({
			...channel([
				{ toolCalls: [{ name: "get_weather", arguments: { city: "Paris" } }] },
				"Yes, take one: Paris has light rain today.",
			]),
			systemPrompt: SYSTEM_PROMPT,
			tools,
			history: readRows(chatFile).map((row) => row.message),
			input: "Do I need an umbrella in Paris today?",
			// When append throws or rejects, the run stops before the message is published or its tool starts.
			append: (message, { final }) => appendRow(chatFile, message, final),
		}),
	);
	// #endregion
	for (const row of readRows(chatFile)) console.log(`stored: ${row.message.role}${row.final ? " (final)" : ""}`);

	console.log("\n== 3. After a restart: read the file back, check it, ask again ==");
	await continueChat(
		chatFile,
		[
			{ toolCalls: [{ name: "get_weather", arguments: { city: "Rome" } }] },
			(request) => `No: Rome is sunny. (This request carried ${request.messages.length} messages.)`,
		],
		"And in Rome?",
	);

	console.log("\n== 4. A crash between a tool call and its result ==");
	// Simulate it: keep the file up to and including the first reply that calls a tool, as if the
	// process had died right after storing that reply.
	const rows = readRows(chatFile);
	const cut = rows.findIndex((row) => row.message.role === "assistant" && !row.final);
	if (cut === -1) {
		console.log("(the model called no tool in part 2, so there is nothing to cut)");
	} else {
		const crashedFile = join(dir, "crashed.jsonl");
		writeFileSync(
			crashedFile,
			rows
				.slice(0, cut + 1)
				.map((row) => `${JSON.stringify(row)}\n`)
				.join(""),
		);
		console.log(`the file ends with: ${rows[cut].message.role} calling ${getWeather.name}`);
		await continueChat(
			crashedFile,
			[
				{ toolCalls: [{ name: "get_weather", arguments: { city: "Paris" } }] },
				"Yes, take one: Paris has light rain today.",
				{ toolCalls: [{ name: "get_weather", arguments: { city: "Rome" } }] },
				"No: Rome is sunny.",
			],
			"And in Rome?",
		);
		console.log(`needs recovery now: ${recover(crashedFile)}`);
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}
