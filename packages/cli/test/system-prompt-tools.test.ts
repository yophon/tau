// P122: the tool section of the CLI's default system prompt: the declared tools' names, one line per tool
// with a promptSnippet (pi's <tools> section), then their guidelines.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Agent, ExtensionRegistry, type Tool, textResult } from "@yophon/tau-kernel";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform } from "../../kernel/test/helpers.ts";
import { createBuiltins, toolLine } from "../src/builtins.ts";
import { createUiHost } from "../src/ui-host.ts";

let root: string;
before(async () => {
	root = await mkdtemp(join(tmpdir(), "tau-prompt-tools-"));
});
after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const tool = (name: string, extra: Partial<Tool> = {}): Tool => ({
	name,
	description: name,
	parameters: { type: "object", properties: {} },
	execute: async () => textResult(name),
	...extra,
});

/** The built-ins with three more tools, and what they make of a system prompt for a run. */
async function load() {
	const builtins = createBuiltins({ cwd: join(root, "project"), home: join(root, "home"), projectTrusted: false });
	const registry = await ExtensionRegistry.load(
		[
			...builtins.extensions,
			(api) => {
				api.registerTool(
					tool("zeta", { promptSnippet: "Do the\n  last thing ", promptGuidelines: ["Use zeta last."] }),
				);
				api.registerTool(tool("plain"));
				api.registerTool(tool("alpha", { promptSnippet: "Do the first thing" }));
			},
		],
		{ host: createUiHost().points },
	);
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", apiKey: "k", model: "m" },
			platform: fakePlatform([]),
			extensions: registry,
		}),
	);
	const promptFor = async (systemPrompt: string): Promise<string> =>
		(await registry.runBeforeAgentStart("hi", systemPrompt, agent.extensionContext())).systemPrompt;
	return { builtins, registry, agent, promptFor };
}

const START = `You are tau.\n${toolLine([])}\nBe direct.`;

describe("the default system prompt's tools", () => {
	it("lists each declared tool that has a snippet on one line, in registration order", async () => {
		const { builtins, registry, agent, promptFor } = await load();
		try {
			builtins.setDefaultPromptEnabled(true);
			// The order the host names the tools in does not matter.
			agent.setActiveTools(["alpha", "plain", "zeta"]);
			const expected = [
				"You are tau.",
				"Use the available tools (zeta, plain, alpha) to inspect the project.",
				"Tool summaries:",
				"- zeta: Do the last thing",
				"- alpha: Do the first thing",
				"Guidelines:",
				"- Use zeta last.",
				"Be direct.",
			].join("\n");
			const prompt = await promptFor(START);
			assert.ok(prompt.startsWith(expected), prompt);
			// The same tools give the same text (prompt cache), also over a previous run's section.
			assert.equal(await promptFor(START), prompt);
			assert.ok((await promptFor(expected)).startsWith(expected));

			agent.setActiveTools(["plain"]);
			const without = await promptFor(expected);
			assert.ok(
				without.startsWith("You are tau.\nUse the available tools (plain) to inspect the project.\nBe direct."),
				without,
			);
		} finally {
			await registry.dispose();
		}
	});

	it("leaves a system prompt the user replaced alone (pi)", async () => {
		const { builtins, registry, agent, promptFor } = await load();
		try {
			builtins.setDefaultPromptEnabled(false);
			agent.setActiveTools(["alpha", "zeta"]);
			const prompt = await promptFor("My own prompt.");
			assert.ok(prompt.startsWith("My own prompt."), prompt);
			assert.doesNotMatch(prompt, /Tool summaries:|Do the first thing|Use zeta last/);
		} finally {
			await registry.dispose();
		}
	});

	it("tool_search and codemode stay off in the CLI until a session asks for them", async () => {
		const { registry, agent } = await load();
		try {
			const active = agent.getActiveTools();
			assert.ok(!active.includes("tool_search") && !active.includes("codemode"), active.join(", "));
			assert.ok(registry.tools.has("tool_search") && registry.tools.has("codemode"));
		} finally {
			await registry.dispose();
		}
	});
});
