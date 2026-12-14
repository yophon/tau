import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NodeFileSystem } from "@yophon/tau-host-node";
import type { Extension as LoadedExtension, InlineExtension as LoadedInlineExtension } from "@yophon/tau-kernel";
import { Agent, type Extension, ExtensionRegistry } from "@yophon/tau-kernel";
import { createUiHost, type RegisteredCommand, type UiHostApi, uiHostOf } from "../../host-ext/src/index.ts";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn } from "../../kernel/test/helpers.ts";
import {
	createResourcesExtension,
	formatSkillsForSystemPrompt,
	loadPromptTemplates,
	loadSkills,
	parseCommandArgs,
	runResourcesDiscover,
	substituteArgs,
} from "../src/index.ts";

/** P78: commands are @yophon/tau-host-ext's — registries here get its points, and their commands are read from it. */
async function loadWithHost(
	extensions: (LoadedExtension | LoadedInlineExtension)[],
): Promise<ExtensionRegistry<UiHostApi>> {
	return ExtensionRegistry.load<UiHostApi>(extensions, { host: createUiHost().points });
}
const commandsOf = (registry: object): ReadonlyMap<string, RegisteredCommand> =>
	uiHostOf(registry)?.commands ?? new Map();

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "tau-resources-"));
	try {
		await run(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("prompt argument parsing and substitution follow pi syntax", () => {
	assert.deepEqual(parseCommandArgs("one \"two words\" 'three words'"), ["one", "two words", "three words"]);
	assert.equal(
		substituteArgs("$1 $" + "{@:2} $" + "{@:2:1} $ARGUMENTS $@", ["hello world", "two", "three"]),
		"hello world two three two hello world two three hello world two three",
	);
});

test("skills load from SKILL.md and format the pi system prompt block", async () => {
	await withTempDir(async (dir) => {
		await mkdir(join(dir, "skills", "demo"), { recursive: true });
		await writeFile(
			join(dir, "skills", "demo", "SKILL.md"),
			"---\ndescription: Use <demo> & examples\n---\nFull skill text\n",
		);
		await mkdir(join(dir, "skills", "hidden"), { recursive: true });
		await writeFile(
			join(dir, "skills", "hidden", "SKILL.md"),
			"---\ndescription: Hidden\ndisable-model-invocation: true\n---\nHidden text\n",
		);

		const { skills, diagnostics } = await loadSkills(new NodeFileSystem(dir), [join(dir, "skills")]);
		assert.equal(diagnostics.length, 0);
		assert.deepEqual(
			skills.map((skill) => skill.name),
			["demo", "hidden"],
		);
		const block = formatSkillsForSystemPrompt(skills);
		assert.match(block, /<available_skills>/);
		assert.match(block, /<name>demo<\/name>/);
		assert.match(block, /Use &lt;demo&gt; &amp; examples/);
		assert.doesNotMatch(block, /hidden/);
	});
});

test("missing resource directories are skipped without a diagnostic", async () => {
	await withTempDir(async (dir) => {
		const fs = new NodeFileSystem(dir);
		const skills = await loadSkills(fs, [join(dir, "no-such-skills")]);
		const prompts = await loadPromptTemplates(fs, [join(dir, "no-such-prompts")]);
		assert.deepEqual(skills, { skills: [], diagnostics: [] });
		assert.deepEqual(prompts.diagnostics, []);
	});
});

test("prompt templates load direct md files only", async () => {
	await withTempDir(async (dir) => {
		await mkdir(join(dir, "prompts", "nested"), { recursive: true });
		await writeFile(join(dir, "prompts", "greet.md"), "---\ndescription: Greet\n---\nHello $1");
		await writeFile(join(dir, "prompts", "nested", "skip.md"), "Skip");

		const { promptTemplates, diagnostics } = await loadPromptTemplates(new NodeFileSystem(dir), [join(dir, "prompts")]);
		assert.equal(diagnostics.length, 0);
		assert.equal(promptTemplates.length, 1);
		assert.equal(promptTemplates[0]?.name, "greet");
		assert.equal(promptTemplates[0]?.description, "Greet");
	});
});

test("resources extension consumes resources_discover skill paths", async () => {
	await withTempDir(async (dir) => {
		const discoveredSkills = join(dir, "discovered-skills");
		await mkdir(join(discoveredSkills, "extra"), { recursive: true });
		await writeFile(join(discoveredSkills, "extra", "SKILL.md"), "---\ndescription: Extra skill\n---\nExtra");

		const provider: Extension = (api) => {
			api.on("resources_discover", () => ({ skillPaths: [discoveredSkills] }));
		};
		const requests: unknown[] = [];
		const registry = await loadWithHost([provider, createResourcesExtension({ includeDefaults: false })]);
		const agent = new Agent(
			withCompat({
				config: { baseUrl: "https://fake.test/v1", model: "fake" },
				platform: fakePlatform([makeSseResponse(textTurn("ok"))], requests),
				extensions: registry,
				capabilities: { fs: new NodeFileSystem(dir), paths: { cwd: dir } },
			}),
		);
		await registry.notifySessionStart("startup", agent.extensionContext());
		for await (const _event of agent.prompt("use discovered")) {
			// drain
		}

		const firstRequest = requests[0] as { messages: { role: string; content: string | null }[] };
		const system = firstRequest.messages.find((message) => message.role === "system")?.content ?? "";
		assert.ok(system.includes("<name>extra</name>"), system);
	});
});

test("resources extension reloads prompt commands with resources_discover reload reason", async () => {
	await withTempDir(async (dir) => {
		const discoveredPrompts = join(dir, "discovered-prompts");
		await mkdir(discoveredPrompts, { recursive: true });
		await writeFile(join(discoveredPrompts, "hello.md"), "---\ndescription: Reload hello\n---\nReload hello $1");

		const reasons: string[] = [];
		const provider: Extension = (api) => {
			api.on("resources_discover", (event) => {
				reasons.push(event.reason);
				return event.reason === "reload" ? { promptPaths: [discoveredPrompts] } : {};
			});
		};
		const registry = await loadWithHost([provider, createResourcesExtension({ includeDefaults: false })]);
		const agent = new Agent(
			withCompat({
				config: { baseUrl: "https://fake.test/v1", model: "fake" },
				platform: fakePlatform([]),
				extensions: registry,
				capabilities: { fs: new NodeFileSystem(dir), paths: { cwd: dir } },
			}),
		);

		await registry.notifySessionStart("reload", agent.extensionContext());
		const command = commandsOf(registry).get("hello");
		assert.ok(command);
		assert.deepEqual(reasons, ["reload"]);
		assert.deepEqual(await command.handler("world", agent.extensionContext()), {
			action: "prompt",
			text: "Reload hello world",
		});
	});
});

test("resources extension exposes loaded resource diagnostics", async () => {
	await withTempDir(async (dir) => {
		await mkdir(join(dir, "skills", "demo"), { recursive: true });
		await writeFile(join(dir, "skills", "demo", "SKILL.md"), "---\ndescription: Demo\n---\nDemo skill");
		await mkdir(join(dir, "prompts"), { recursive: true });
		await writeFile(join(dir, "prompts", "greet.md"), "---\ndescription: Greet\n---\nHello $1");

		// P71: the diagnostic is a host extension point (@yophon/tau-host-ext).
		const ui = createUiHost();
		const registry = await ExtensionRegistry.load<UiHostApi>(
			[
				createResourcesExtension({
					includeDefaults: false,
					skillPaths: [join(dir, "skills")],
					promptPaths: [join(dir, "prompts")],
				}),
			],
			{ host: ui.points },
		);
		const agent = new Agent(
			withCompat({
				config: { baseUrl: "https://fake.test/v1", model: "fake" },
				platform: fakePlatform([]),
				extensions: registry,
				capabilities: { fs: new NodeFileSystem(dir), paths: { cwd: dir } },
			}),
		);

		await registry.notifySessionStart("startup", agent.extensionContext());
		const diagnostic = await ui.diagnostics.get("resources")?.handler(agent.extensionContext());
		assert.deepEqual(diagnostic, {
			label: "resources",
			value: "1 skills, 1 prompts, 0 warnings",
			details: ["reason: startup", `skill paths: ${join(dir, "skills")}`, `prompt paths: ${join(dir, "prompts")}`],
		});
	});
});

test("project skills reach the prompt only from a trusted project (P23c)", async () => {
	await withTempDir(async (dir) => {
		const projectTauDir = join(dir, ".tau");
		await mkdir(join(projectTauDir, "skills", "local"), { recursive: true });
		await writeFile(join(projectTauDir, "skills", "local", "SKILL.md"), "---\ndescription: Project skill\n---\nLocal");
		const systemPromptFor = async (trusted: boolean): Promise<string> => {
			const requests: unknown[] = [];
			const registry = await loadWithHost([createResourcesExtension()]);
			const agent = new Agent(
				withCompat({
					config: { baseUrl: "https://fake.test/v1", model: "fake" },
					platform: fakePlatform([makeSseResponse(textTurn("ok"))], requests),
					extensions: registry,
					capabilities: { fs: new NodeFileSystem(dir), paths: { cwd: dir, projectTauDir } },
					// P77b: the trust decision is a host member (AgentOptions.hostContext).
					hostContext: () => ({ isProjectTrusted: () => trusted }),
				}),
			);
			await registry.notifySessionStart("startup", agent.extensionContext());
			for await (const _event of agent.prompt("hi")) {
				// drain
			}
			const request = requests[0] as { messages: { role: string; content: string | null }[] };
			return request.messages.find((message) => message.role === "system")?.content ?? "";
		};
		assert.ok(!(await systemPromptFor(false)).includes("<name>local</name>"));
		assert.ok((await systemPromptFor(true)).includes("<name>local</name>"));
	});
});

test("template arguments follow pi 1.2.0: defaults, one pass, slices (P23e)", () => {
	// "$" + "{" keeps template placeholders out of the source (as the test above does).
	const d = "$" + "{";
	assert.equal(substituteArgs(`Hi ${d}1:-there}!`, []), "Hi there!");
	assert.equal(substituteArgs(`Hi ${d}1:-there}!`, ["you"]), "Hi you!");
	assert.equal(substituteArgs(`All: ${d}@:-nothing}`, []), "All: nothing");
	assert.equal(substituteArgs(`All: ${d}ARGUMENTS:-x}`, ["a", "b"]), "All: a b");
	// An argument containing "$@" is not expanded again.
	assert.equal(substituteArgs("$1 then $@", ["$@"]), "$@ then $@");
	assert.equal(substituteArgs(`${d}@:2:1}`, ["a", "b", "c"]), "b");
});

test("a SKILL.md with a BOM loads; a long first line becomes a 60-char description with ...; unclosed frontmatter warns (P23e)", async () => {
	await withTempDir(async (dir) => {
		await mkdir(join(dir, "skills", "bom"), { recursive: true });
		await writeFile(join(dir, "skills", "bom", "SKILL.md"), "\uFEFF---\ndescription: With a BOM\n---\nBody");
		const skills = await loadSkills(new NodeFileSystem(dir), [join(dir, "skills")]);
		assert.deepEqual(
			skills.skills.map((skill) => skill.description),
			["With a BOM"],
		);
		await mkdir(join(dir, "prompts"), { recursive: true });
		await writeFile(join(dir, "prompts", "long.md"), `${"w".repeat(80)}\nrest`);
		await writeFile(join(dir, "prompts", "open.md"), "---\ndescription: never closed\nbody");
		const prompts = await loadPromptTemplates(new NodeFileSystem(dir), [join(dir, "prompts")]);
		const long = prompts.promptTemplates.find((template) => template.name === "long");
		assert.equal(long?.description, `${"w".repeat(60)}...`);
		assert.ok(prompts.diagnostics.some((diagnostic) => diagnostic.code === "invalid_frontmatter"));
	});
});

test("/skills lists skills; /skill:<name> sends the skill block and the request (pi _expandSkillCommand, P27)", async () => {
	await withTempDir(async (dir) => {
		const skills = join(dir, "skills");
		await mkdir(join(skills, "review"), { recursive: true });
		await writeFile(join(skills, "review", "SKILL.md"), "---\ndescription: Review a diff\n---\nRead the diff first.\n");

		const registry = await loadWithHost([createResourcesExtension({ includeDefaults: false, skillPaths: [skills] })]);
		const agent = new Agent(
			withCompat({
				config: { baseUrl: "https://fake.test/v1", model: "fake" },
				platform: fakePlatform([]),
				extensions: registry,
				capabilities: { fs: new NodeFileSystem(dir), paths: { cwd: dir } },
			}),
		);
		await registry.notifySessionStart("startup", agent.extensionContext());

		const list = await commandsOf(registry).get("skills")?.handler("", agent.extensionContext());
		assert.match(String(list), /Skills \(1\)/);
		assert.match(String(list), /review: Review a diff/);

		const command = commandsOf(registry).get("skill:review");
		assert.ok(command);
		assert.equal(command.description, "Review a diff");
		const result = (await command.handler("check PR 12", agent.extensionContext())) as { action: string; text: string };
		assert.equal(result.action, "prompt");
		const file = join(skills, "review", "SKILL.md");
		assert.equal(
			result.text,
			`<skill name="review" location="${file}">\nReferences are relative to ${join(skills, "review")}.\n\nRead the diff first.\n</skill>\n\ncheck PR 12`,
		);
		const bare = (await command.handler("", agent.extensionContext())) as { text: string };
		assert.ok(bare.text.endsWith("</skill>"));
	});
});

test("resources_discover handlers merge paths in registration order", async () => {
	const first: Extension = (api) => {
		api.on("resources_discover", (event) => ({
			skillPaths: [`${event.cwd}/skills-a`],
			promptPaths: ["prompts-a"],
		}));
	};
	const second: Extension = (api) => {
		api.on("resources_discover", () => ({
			skillPaths: ["skills-b"],
			themePaths: ["themes-b"],
		}));
	};
	// P71: the event is ext-resources'; the package defines it and dispatches it.
	const registry = await loadWithHost([createResourcesExtension(), first, second]);

	assert.deepEqual(
		await runResourcesDiscover(registry.channel("resources_discover"), "/repo", "startup", { messages: [] }),
		{
			skillPaths: ["/repo/skills-a", "skills-b"],
			promptPaths: ["prompts-a"],
			themePaths: ["themes-b"],
		},
	);
});

test("P101: unloading resources allows the next copy to register its commands", async () => {
	const entry = { name: "resources", factory: createResourcesExtension({ includeDefaults: false }) };
	const registry = await loadWithHost([entry]);
	assert.ok(commandsOf(registry).has("skills"));
	await registry.unload(entry.name);
	assert.equal(commandsOf(registry).has("skills"), false);
	assert.deepEqual((await registry.add([entry])).errors, []);
	assert.ok(commandsOf(registry).has("skills"));
	await registry.dispose();
});

test("resources_discover sees the session cwd of the context it runs in (was ctx.discoverResources)", async () => {
	const extension: Extension = (api) => {
		api.on("resources_discover", (event) => ({
			skillPaths: [`${event.cwd}/skills`],
			promptPaths: ["prompts"],
		}));
	};
	const registry = await loadWithHost([createResourcesExtension(), extension]);
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake" },
			platform: fakePlatform([]),
			extensions: registry,
			capabilities: { paths: { cwd: "/repo" } },
		}),
	);

	const context = agent.extensionContext();
	assert.deepEqual(
		await runResourcesDiscover(registry.channel("resources_discover"), context.cwd ?? "", "startup", context),
		{
			skillPaths: ["/repo/skills"],
			promptPaths: ["prompts"],
			themePaths: [],
		},
	);
});
