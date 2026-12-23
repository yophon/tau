// A command-line host reads one line at a time, and the same line means different things at
// different moments: it answers an open approval question, steers the run in progress, or starts
// a new prompt. Messages still queued when a run ends are shown to the user again.
// Here the user is a script that types at chosen moments, so the output is the same every time.
// Run: node examples/embed/control-cli.ts
import { createAssembly } from "@yophon/tau-assembly";
import { type AgentEvent, defaultPlatform, messageText, TauError, type Tool, textResult } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import type { ApprovalHandler } from "@yophon/tau-permissions";

const CTRL_C = Symbol("Ctrl+C");
/** When the scripted user types: while nothing runs, while a tool runs, or at an approval question. */
type Moment = "idle" | "tool running" | "approval";
const keyboard: { at: Moment; key: string | typeof CTRL_C }[] = [
	{ at: "idle", key: "Clean up the build folder." },
	{ at: "tool running", key: "Keep the log files." },
	{ at: "approval", key: "y" },
	{ at: "idle", key: "Now the cache folder." },
	{ at: "tool running", key: "Skip hidden files." },
	{ at: "tool running", key: CTRL_C },
];

const listFiles: Tool = {
	name: "list_files",
	description: "List the files of a folder.",
	parameters: { type: "object", properties: { folder: { type: "string" } }, required: ["folder"] },
	effects: { changes: "nothing" },
	async execute(args, signal, onUpdate) {
		onUpdate?.(`listing ${String(args.folder)}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
		return textResult(signal?.aborted ? "Stopped." : "app.js, app.log");
	},
};
const deleteFiles: Tool = {
	name: "delete_files",
	description: "Delete files.",
	parameters: { type: "object", properties: { paths: { type: "array", items: { type: "string" } } } },
	effects: { risk: "high" },
	execute: async () => textResult("Deleted."),
};

const transport = scriptedTransport([
	{ toolCalls: [{ name: "list_files", arguments: { folder: "build" } }] },
	// The steering message arrives after list_files, before this request.
	(request) => ({
		text: `Noted: "${messageText(request.messages.at(-1)!)}"\n`,
		toolCalls: [{ name: "delete_files", arguments: { paths: ["build/app.js"] } }],
	}),
	"Deleted build/app.js and kept the log.",
	{ toolCalls: [{ name: "list_files", arguments: { folder: "cache" } }] },
]);

// #region route
/** Set while an approval question waits for its answer. */
let answerApproval: ((line: string) => void) | undefined;
/** The prompt being shown, until its event loop has ended. */
let running: Promise<void> | undefined;

const ask: ApprovalHandler = (request, signal) =>
	new Promise((resolve) => {
		process.stdout.write(`[approval] Allow ${request.toolName}(${JSON.stringify(request.args)})? (y/n) `);
		answerApproval = (line) => {
			answerApproval = undefined;
			resolve(line.trim().toLowerCase() === "y");
		};
		// Cancelled while the question is open: take it back, so the next line is not read as an answer.
		signal?.addEventListener("abort", () => {
			answerApproval = undefined;
			resolve(false);
		});
		userTypes("approval");
	});

/** The run may be over while its last events are still being shown: the line is then the next prompt. */
async function steer(line: string, shown: Promise<void>): Promise<void> {
	try {
		await agent.steer(line);
	} catch (error) {
		if (!(error instanceof TauError && error.code === "not_running")) throw error;
		await shown;
		onLine(line);
	}
}

/** Called with every line the user enters. */
function onLine(line: string): void {
	// An open approval question takes the line as its answer.
	if (answerApproval) answerApproval(line);
	// During a run the line steers it: the model reads it before its next request.
	else if (running) void steer(line, running);
	// Otherwise it is a new prompt. Do not await the run here: lines keep coming while it runs.
	else running = show(agent.prompt(line)).finally(() => (running = undefined));
}
// #endregion

const assembly = createAssembly({ permissions: { ask }, retry: false, compaction: false });
const registry = await assembly.load([], { strict: true });
const agent = assembly.createAgent({
	platform: defaultPlatform(),
	model: { id: "scripted" },
	transport,
	tools: [listFiles, deleteFiles],
});

async function show(run: AsyncIterable<AgentEvent>): Promise<void> {
	for await (const event of run) {
		if (event.type === "text_delta") process.stdout.write(event.delta);
		else if (event.type === "user_message") console.log(`[steering delivered] ${messageText(event.message)}`);
		else if (event.type === "tool_update") {
			console.log(`[tool] ${event.partialOutput}`);
			userTypes("tool running");
		} else if (event.type === "agent_settled" && event.aborted) console.log("[cancelled]");
		else if (event.type === "agent_settled") console.log();
	}
	// #region leftover
	// The run is over. A cancelled run leaves undelivered messages in the queue, and the
	// next prompt would send them. Take them out and show them, so the user can type them again.
	const { steering, followUp } = agent.clearQueue();
	for (const message of [...steering, ...followUp]) console.log(`[not sent] ${messageText(message)}`);
	// #endregion
}

/** The scripted user types the next key if it is meant for this moment. */
function userTypes(moment: Moment): void {
	while (keyboard[0]?.at === moment) {
		const { key } = keyboard.shift()!;
		if (key === CTRL_C) {
			console.log("^C");
			agent.abort();
			return;
		}
		console.log(moment === "idle" ? `> ${key}` : moment === "approval" ? key : `(typed) ${key}`);
		onLine(key);
		if (moment !== "tool running") return;
	}
}

while (keyboard[0]?.at === "idle") {
	userTypes("idle");
	await running;
}
await registry.close();
