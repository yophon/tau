// A notes assistant embedded in a command-line program: custom tools, approval before a
// destructive call, streamed output, a session that survives restarts, retries and Ctrl+C.
//
// Without an API key (a scripted model and a scripted user run through every feature):
//   node examples/embed/main.ts
// Against your own OpenAI-compatible endpoint, as an interactive chat (--live is required, so that
// a shell that happens to have these variables set never sends a billed request by accident):
//   TAU_BASE_URL=https://… TAU_MODEL=… TAU_API_KEY=… node examples/embed/main.ts --live
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPlatform, describeError } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";
import { createAssistant } from "./assistant.ts";
import { runDemo } from "./demo.ts";
import { nodeTerminal } from "./terminal.ts";

// #region real-model
async function chat(baseUrl: string, model: string, apiKey: string | undefined): Promise<void> {
	// The platform is the host runtime as the kernel sees it: fetch, timers, randomness. The
	// transport speaks the endpoint's protocol; the providers package has four of them.
	const platform = defaultPlatform();
	const transport = createOpenAICompatTransport({ baseUrl, apiKey, model }, platform);

	// Notes and sessions stay here between runs, so starting the program again continues the chat.
	const dataDir = join(tmpdir(), "tau-example-notes");
	mkdirSync(dataDir, { recursive: true });

	const terminal = nodeTerminal();
	const assistant = await createAssistant({ model, transport, platform, dataDir, terminal });
	terminal.line(`Notes and sessions are kept in ${dataDir}`);
	terminal.line("Ask about your notes. Ctrl+C cancels an answer; Ctrl+C at the prompt quits.");
	for (;;) {
		const input = await terminal.readLine("> ");
		if (input === undefined) break;
		if (input.trim() === "") continue;
		try {
			await assistant.ask(input);
		} catch (error) {
			// A failed model request does not throw: it ends the run with an error reply, which ask()
			// prints. What does throw is not the model's failure: a turn limit that was reached, or an
			// extension handler whose error stops the run.
			terminal.line(`[error] ${describeError(error)}`);
		}
	}
	await assistant.close();
	terminal.close();
	// Return and let the event loop end. Calling process.exit() right after closing has crashed Node
	// on Windows; set process.exitCode instead when the exit code matters.
}
// #endregion

const { TAU_BASE_URL: baseUrl, TAU_MODEL: model, TAU_API_KEY: apiKey } = process.env;
if (!process.argv.includes("--live")) await runDemo();
else if (baseUrl && model) await chat(baseUrl, model, apiKey);
else throw new Error("--live needs TAU_BASE_URL and TAU_MODEL (TAU_API_KEY is the endpoint's key)");
