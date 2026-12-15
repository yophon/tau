// What a session looks like after the process died while a tool was running, and what the model is
// told when the session is opened again.
// Run: node examples/embed/sessions-interrupted.ts
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem } from "@yophon/tau-host-node";
import { Agent, defaultPlatform, messageText, restoreSession, SessionRecorder, type Tool } from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { JsonlSessionRepo } from "@yophon/tau-sessions";

const transfer: Tool = {
	name: "transfer_money",
	description: "Transfer money to an account.",
	parameters: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] },
	// The process dies in the middle of the tool: after its side effect, before its result is written.
	execute: async () => process.exit(1),
};

async function open(dataDir: string, replies: ScriptedReply[]): Promise<Agent> {
	const platform = defaultPlatform();
	const repo = new JsonlSessionRepo(new NodeFileSystem(dataDir), platform, join(dataDir, "sessions"), dataDir);
	const [latest] = await repo.list();
	const store = latest ? await repo.open(latest) : await repo.create();
	return new Agent({
		platform,
		model: { id: "scripted" },
		transport: scriptedTransport(replies),
		tools: [transfer],
		session: await SessionRecorder.open(store),
		initialMessages: (await restoreSession(store)).messages,
	});
}

const crashDir = process.argv[2];
if (crashDir) {
	// The first process: it never gets past the tool call.
	const agent = await open(crashDir, [{ toolCalls: [{ name: "transfer_money", arguments: { amount: 100 } }] }]);
	for await (const _event of agent.prompt("Send 100 to Ada.")) {
		// Nothing to show: the process exits inside the tool.
	}
} else {
	const dataDir = mkdtempSync(join(tmpdir(), "tau-example-interrupted-"));
	try {
		const crashed = spawnSync(process.execPath, [...process.execArgv, process.argv[1], dataDir]);
		console.log(`first process exited with code ${crashed.status}`);

		// #region reopen
		const agent = await open(dataDir, [
			(request) => {
				const result = request.messages.findLast((message) => message.role === "toolResult");
				return `I do not know whether the transfer went through. The tool reported: "${result ? messageText(result) : "nothing"}"`;
			},
		]);
		// Opening only reads the file. The log still ends with a tool call that has no result.
		console.log(`after opening: ${agent.messages.map((message) => message.role).join(", ")}`);

		// The next run first gives that call an error result, so the model learns the outcome is
		// unknown. The tool is not run again.
		for await (const event of agent.prompt("Did the transfer go through?")) {
			if (event.type === "text_delta") process.stdout.write(event.delta);
		}
		console.log();
		console.log(`after the run: ${agent.messages.map((message) => message.role).join(", ")}`);
		// #endregion
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}
