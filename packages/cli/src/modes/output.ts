/**
 * `tau -p "…" --output-schema <file>` (P123; the flag is Codex's, codex-rs/exec/src/cli.rs): one prompt
 * whose answer is a JSON value matching the schema. Stdout carries that value alone, so a script can
 * parse it; everything else goes to stderr. As with --mode json there is no one to ask: calls that
 * would need approval are denied.
 */
import { readFileSync } from "node:fs";
import { compileSchema, createStructuredOutput, StructuredOutputError } from "@yophon/tau-ext-output";
import { type Agent, type ExtensionRegistry, type JsonSchema, TauError, type UserContent } from "@yophon/tau-kernel";
import { closeExtensions } from "../close-extensions.ts";
import { appendExtensions } from "../extension-loading.ts";

/** The schema --output-schema names; undefined without the flag, an Error when it cannot be used. */
export function readOutputSchema(options: {
	outputSchema?: string;
	print?: string;
	mode?: string;
	serve?: unknown;
}): JsonSchema | Error | undefined {
	const file = options.outputSchema;
	if (file === undefined) return undefined;
	if (options.print === undefined || options.mode !== undefined || options.serve !== undefined)
		return new Error("--output-schema works with -p <prompt> alone (not with --mode or serve)");
	try {
		const schema = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as JsonSchema;
		compileSchema(schema);
		return schema;
	} catch (error) {
		return new Error(`--output-schema ${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export interface OutputModeOptions {
	agent: Agent;
	extensions: ExtensionRegistry;
	prompt: UserContent;
	schema: JsonSchema;
	sessionReason: "startup" | "resume";
}

/** Exit code: 0 the value was printed, 1 no value, 130 aborted. */
export async function runOutputMode({
	agent,
	extensions,
	prompt,
	schema,
	sessionReason,
}: OutputModeOptions): Promise<number> {
	const controller = new AbortController();
	const onSignal = (): void => controller.abort();
	process.once("SIGINT", onSignal);
	try {
		const output = createStructuredOutput();
		const { errors } = await appendExtensions(extensions, [output.extension]);
		if (errors[0]) throw errors[0].error;
		await extensions.notifySessionStart(sessionReason, agent.extensionContext());
		const value = await output.request(agent, prompt, { schema, signal: controller.signal });
		process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
		return 0;
	} catch (error) {
		process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
		if (error instanceof StructuredOutputError && error.received !== "")
			process.stderr.write(`Last answer: ${error.received}\n`);
		return error instanceof TauError && error.code === "aborted" ? 130 : 1;
	} finally {
		process.off("SIGINT", onSignal);
		try {
			await extensions.notifySessionShutdown("quit", agent.extensionContext());
		} finally {
			await closeExtensions(extensions);
		}
	}
}
