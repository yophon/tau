// P101: the CLI's built-ins belong to one load of one workspace. Interleaved workspaces (A, B, A)
// each see their own tools in the prompt's tool line, their own project memory and skills, and
// their own worktree isolation; a /reload candidate's load never changes the one in use.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { CreateChildAgent } from "@yophon/tau-ext-subagents";
import { NodeFileSystem } from "@yophon/tau-host-node";
import { Agent, ExtensionRegistry, messageText, type Platform, textResult } from "@yophon/tau-kernel";
import { sessionDirSlug } from "@yophon/tau-sessions";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import { type BuiltinsOptions, type CliBuiltins, createBuiltins, toolLine } from "../src/builtins.ts";
import { checkpoints } from "../src/server/control.ts";
import type { HubThread } from "../src/server/thread.ts";
import { type CliExtension, createUiHost } from "../src/ui-host.ts";

const roots: string[] = [];
after(async () => {
	for (const root of roots) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A home and two project directories: each project has its own memory and skill. */
async function twoProjects(): Promise<{ home: string; a: string; b: string }> {
	const root = await mkdtemp(join(tmpdir(), "tau-p101-"));
	roots.push(root);
	const home = join(root, "home");
	const project = async (name: string, fact: string): Promise<string> => {
		const cwd = join(root, name);
		const skill = join(cwd, ".tau", "skills", `${name}-skill`);
		await mkdir(skill, { recursive: true });
		await writeFile(join(skill, "SKILL.md"), `---\nname: ${name}-skill\ndescription: ${name}'s skill\n---\nDo it\n`);
		const memory = join(home, ".tau", "projects", sessionDirSlug(cwd));
		await mkdir(memory, { recursive: true });
		await writeFile(join(memory, "MEMORY.md"), `- ${fact}\n`);
		return cwd;
	};
	return { home, a: await project("alpha", "alpha fact"), b: await project("beta", "beta fact") };
}

const toolExtension =
	(name: string): CliExtension =>
	(api) => {
		api.registerTool({
			name,
			description: name,
			parameters: { type: "object", properties: {} },
			execute: async () => textResult(name),
		});
	};

/** One workspace's load: its built-ins, its own tool, and an agent built on the registry, as workspace.ts does. */
async function load(
	options: BuiltinsOptions & { home: string },
	tool: string,
	platform: Platform = fakePlatform([]),
): Promise<{ builtins: CliBuiltins; registry: ExtensionRegistry; agent: Agent }> {
	const builtins = createBuiltins(options);
	const registry = await ExtensionRegistry.load([...builtins.extensions, toolExtension(tool)], {
		host: createUiHost().points,
	});
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", apiKey: "k", model: "m" },
			platform,
			extensions: registry,
			capabilities: {
				fs: new NodeFileSystem(options.cwd),
				paths: { cwd: options.cwd, userTauDir: join(options.home, ".tau") },
			},
			hostContext: () => ({ isProjectTrusted: () => options.projectTrusted }),
		}),
	);
	builtins.attachPromptAgent(agent, true);
	return { builtins, registry, agent };
}

/** The system prompt the built-ins give a run of this agent. */
async function promptOf(loaded: { registry: ExtensionRegistry; agent: Agent }): Promise<string> {
	const result = await loaded.registry.runBeforeAgentStart("hi", toolLine([]), loaded.agent.extensionContext());
	return result.systemPrompt;
}

describe("P101 built-ins per workspace", () => {
	it("A, B, A: each prompt names its own tools, memory and skills", async () => {
		const { home, a, b } = await twoProjects();
		const first = await load({ cwd: a, projectTrusted: true, home }, "alpha_tool");
		const second = await load({ cwd: b, projectTrusted: true, home }, "beta_tool");
		try {
			const expectations: [typeof first, string, string][] = [
				[first, "alpha", "beta"],
				[second, "beta", "alpha"],
				[first, "alpha", "beta"],
			];
			for (const [loaded, own, other] of expectations) {
				const prompt = await promptOf(loaded);
				assert.match(prompt, new RegExp(`Use the available tools \\([^)]*\\b${own}_tool\\b`));
				assert.doesNotMatch(prompt, new RegExp(`${other}_tool`));
				assert.match(prompt, new RegExp(`${own} fact`));
				assert.doesNotMatch(prompt, new RegExp(`${other} fact`));
				assert.match(prompt, new RegExp(`${own}-skill`));
				assert.doesNotMatch(prompt, new RegExp(`${other}-skill`));
			}
		} finally {
			await first.registry.dispose();
			await second.registry.dispose();
		}
	});

	it("a /reload candidate's load and agent leave the built-ins in use as they were, kept or discarded", async () => {
		const { home, a } = await twoProjects();
		const current = await load({ cwd: a, projectTrusted: true, home }, "alpha_tool");
		try {
			const before = await promptOf(current);
			// The candidate decides the project is not trusted and builds its own agent, then is thrown away.
			const candidate = await load({ cwd: a, projectTrusted: false, home }, "candidate_tool");
			assert.doesNotMatch(await promptOf(candidate), /alpha-skill/, "the candidate reads its own trust decision");
			assert.equal(await promptOf(current), before);
			await candidate.registry.dispose();
			assert.equal(await promptOf(current), before);
			assert.match(before, /alpha_tool/);
			assert.match(before, /alpha-skill/);
		} finally {
			await current.registry.dispose();
		}
	});

	it("configure() applies the load's trust decision to its own built-ins only", async () => {
		const { home, a, b } = await twoProjects();
		const first = await load({ cwd: a, projectTrusted: false, home }, "alpha_tool");
		const second = await load({ cwd: b, projectTrusted: false, home }, "beta_tool");
		try {
			second.builtins.configure({ cwd: b, projectTrusted: true, home });
			assert.match(await promptOf(second), /beta-skill/);
			assert.doesNotMatch(await promptOf(first), /-skill/);
		} finally {
			await first.registry.dispose();
			await second.registry.dispose();
		}
	});

	it("an isolated subagent gets the worktree of its own workspace, not the last one opened", async () => {
		const { home, a, b } = await twoProjects();
		const asked: string[] = [];
		const isolateIn =
			(name: string): BuiltinsOptions["isolate"] =>
			async (agentId) => {
				asked.push(`${name}:${agentId}`);
				throw new Error(`no worktree in ${name}`);
			};
		const createAgent: CreateChildAgent = () => {
			throw new Error("no child here");
		};
		const platform = fakePlatform([
			makeSseResponse(toolCallTurn("subagent", { task: "refactor", isolation: "worktree" })),
			makeSseResponse(textTurn("done")),
		]);
		const first = await load(
			{ cwd: a, projectTrusted: false, home, createAgent, isolate: isolateIn("alpha") },
			"alpha_tool",
			platform,
		);
		const second = await load(
			{ cwd: b, projectTrusted: false, home, createAgent, isolate: isolateIn("beta") },
			"beta_tool",
		);
		try {
			for await (const _event of first.agent.prompt("go")) {
				// drain
			}
			assert.deepEqual(asked, ["alpha:sub-1"]);
			const results = first.agent.messages.filter((message) => message.role === "toolResult").map(messageText);
			assert.match(results.join("\n"), /no worktree in alpha/);
		} finally {
			await first.registry.dispose();
			await second.registry.dispose();
		}
	});

	it("a hub session's checkpoints follow its own workspace's settings", async () => {
		const asked: string[] = [];
		const threadIn = (checkpointsOn: boolean) =>
			({
				id: "s1",
				workspace: { settings: () => ({ checkpoints: checkpointsOn }) },
				session: { agent: { extensionContext: () => ({}) } },
				host: {
					checkpoints: (sessionId: string) => {
						asked.push(sessionId);
						return { list: async () => [], restore: async () => ({ restored: [], deleted: [] }) };
					},
				},
			}) as unknown as HubThread;
		assert.deepEqual(await checkpoints(threadIn(false)), { available: false, checkpoints: [] });
		assert.deepEqual(asked, []);
		assert.deepEqual(await checkpoints(threadIn(true)), { available: true, checkpoints: [] });
		assert.deepEqual(asked, ["s1"]);
	});
});
