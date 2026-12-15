// A conversation that survives a restart: sessions as JSONL files, opened again by a second agent.
// Run: node examples/embed/sessions-resume.ts
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem } from "@yophon/tau-host-node";
import {
	Agent,
	type AgentEvent,
	defaultPlatform,
	messageText,
	restoreSession,
	SessionRecorder,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { JsonlSessionRepo } from "@yophon/tau-sessions";

const dataDir = mkdtempSync(join(tmpdir(), "tau-example-sessions-"));
const sessionsDir = join(dataDir, "sessions");
const platform = defaultPlatform();

async function print(run: AsyncIterable<AgentEvent>): Promise<void> {
	for await (const event of run) if (event.type === "text_delta") process.stdout.write(event.delta);
	console.log();
}
const filesOnDisk = (): number => {
	try {
		return readdirSync(sessionsDir).length;
	} catch {
		return 0;
	}
};

// #region repo
// A repository is the sessions of one directory. Its arguments: the file system it reads and
// writes through (on Node, host-node's), the platform (for ids), the directory the session files
// go in, and the working directory recorded in each file's header.
const repo = new JsonlSessionRepo(new NodeFileSystem(dataDir), platform, sessionsDir, dataDir);
// #endregion

/** An agent over a store, as a host builds one at startup. */
// #region agent
async function agentOver(store: Awaited<ReturnType<typeof repo.create>>, replies: ScriptedReply[]): Promise<Agent> {
	// The recorder appends to the store. restoreSession() replays the store into the messages the
	// model is sent; a new store gives an empty list.
	const recorder = await SessionRecorder.open(store);
	const { messages } = await restoreSession(store);
	return new Agent({
		platform,
		model: { id: "scripted" },
		transport: scriptedTransport(replies),
		systemPrompt: "Answer in one short sentence.",
		// With `session`, every message is written to the store as it happens and each request is
		// built from the store. `initialMessages` only fills `agent.messages` until the first run.
		session: recorder,
		initialMessages: messages,
	});
}
// #endregion

try {
	console.log("== first start ==");
	// #region create
	// create() makes a store but no file: the file appears when the first message is written.
	const created = await repo.create();
	console.log(`files after create(): ${filesOnDisk()}`);
	const first = await agentOver(created, ["Paris.", "About two million."]);
	await print(first.prompt("What is the capital of France?"));
	await print(first.prompt("How many people live there?"));
	// A session can carry a name; list() reports it.
	await first.setSessionName("Geography");
	console.log(`files after two questions: ${filesOnDisk()}`);
	// #endregion

	console.log("\n== second start ==");
	// #region resume
	// list() returns what the directory holds, most recently active first.
	const [latest] = await repo.list();
	console.log(
		`latest session: "${latest.name}", ${latest.messageCount} messages, first question: "${latest.firstMessage}"`,
	);
	const store = await repo.open(latest);
	const second = await agentOver(store, [
		// A scripted reply can be a function of the request: this one reports what the model was sent.
		(request) => {
			const questions = request.messages.filter((message) => message.role === "user").map(messageText);
			return `You asked ${questions.length} questions; the first was "${questions[0]}".`;
		},
	]);
	// The restored messages start with a system message (the prompt and the tool declarations), so
	// their count is not the number of turns.
	console.log(`restored: ${second.messages.map((message) => message.role).join(", ")}`);
	await print(second.prompt("What have I asked you so far?"));
	// #endregion

	console.log("\n== other operations ==");
	// #region manage
	// A copy that continues separately; the original is untouched.
	const fork = await repo.fork(latest);
	await (await SessionRecorder.open(fork)).setName("Geography (copy)");
	const names = (await repo.list()).map((session) => session.name);
	console.log(`sessions: ${names.sort().join(", ")}`);
	await repo.delete(await fork.getMetadata());
	console.log(`after delete: ${(await repo.list()).length} session`);
	// #endregion
} finally {
	rmSync(dataDir, { recursive: true, force: true });
}
