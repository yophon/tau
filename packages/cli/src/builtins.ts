// Extensions the CLI loads before any user or project extension (P24e), as pi
// loads its built-in extensions: tool_search and codemode, both opt-in here
// (`--tools +codemode`, `--tools +tool_search`, or an MCP server with
// codemode/deferred exposure activates them), the system prompt's tool line,
// (P26b) the subagent tool, and (P28) web_fetch / web_search.
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type CheckpointBackend, createCheckpointExtension, createFileBackupBackend } from "@yophon/tau-ext-checkpoint";
import { type CodemodeMode, createNodeCodemodeExtension } from "@yophon/tau-ext-codemode/node";
import { createLoopDetectionExtension } from "@yophon/tau-ext-loop-detection";
import { createMemoryExtension, fileSystemMemoryStore, type MemoryScope } from "@yophon/tau-ext-memory";
import { createResourcesExtension } from "@yophon/tau-ext-resources";
import { type CreateChildAgent, createSubagentsExtension, type SubagentsOptions } from "@yophon/tau-ext-subagents";
import { createToolSearchExtension } from "@yophon/tau-ext-tool-search";
import { createWebExtension, type WebSearchConfig } from "@yophon/tau-ext-web";
import { NodeFileSystem } from "@yophon/tau-host-node";
import type { AgentMessage, Extension, FileSystem, ToolInfo } from "@yophon/tau-kernel";
import { sessionDirSlug } from "@yophon/tau-sessions";
import { mainCheckoutOf } from "./git-paths.ts";
import { resolveConfigValue } from "./models.ts";
import { createSecretGuard } from "./secret-guard.ts";
import { createSessionSearchExtension, type SessionRoot } from "./session-search.ts";
import { loadSettings, readSettings } from "./settings.ts";
import { todoExtension } from "./todo.ts";
import type { CliExtension } from "./ui-host.ts";
import { userHome } from "./util.ts";

/** The `codemode` section of settings.json, with pi's key names. */
interface CodemodeSettings {
	mode?: CodemodeMode;
	inlineBudget?: number;
}

/** What one load's settings say (P101: each load its own, so workspaces and /reload candidates never share them). */
interface BuiltinsSettings {
	codemode: CodemodeSettings;
	/** The project's memory scope (P26c, P32a). */
	memory: MemoryScope;
	/** The session directories session_search reads (P32a, P40c sessionDir). */
	sessionRoots: SessionRoot[];
	/** The web_search provider (P28); undefined = web_search is not registered. */
	webSearch: WebSearchConfig | undefined;
	/** The user home (P32b: the secret guard protects ~/.tau credential files). */
	home: string;
	/** settings.json shell.envAllow (P32b). */
	envAllow: string[];
	/** P41a (pi): the conventional skill and prompt directories, in the order they are searched. */
	defaultSkillPaths: string[];
	defaultPromptPaths: string[];
	/** P40c (pi): settings.json skills and prompts. */
	skillPaths: string[];
	promptPaths: string[];
	/** P41a (pi): settings.json enableSkillCommands. */
	skillCommands: boolean;
	/** P40c (pi): images.blockImages, no image reaches the model. */
	blockImages: boolean;
	/** P55b: settings' loopDetection (the extension loads either way; /loop-detection on|off per session). */
	loopDetection: boolean;
	/** P55c: settings' checkpoints (default on). */
	checkpoints: boolean;
}

/** P41b (pi): --skill, --prompt-template, -ns, -np, for the whole process (main sets them once). */
let resourceFlags = { skillPaths: [] as string[], promptPaths: [] as string[], noSkills: false, noPrompts: false };

/** P41b: pi's --skill, --prompt-template, -ns and -np (paths already resolved against the cwd). */
export function setResourceFlags(flags: {
	skillPaths?: string[];
	promptPaths?: string[];
	noSkills?: boolean;
	noPrompts?: boolean;
}): void {
	resourceFlags = {
		skillPaths: [...(flags.skillPaths ?? [])],
		promptPaths: [...(flags.promptPaths ?? [])],
		noSkills: flags.noSkills === true,
		noPrompts: flags.noPrompts === true,
	};
}

/** The repository root above `start` (a directory holding .git), if any. */
function gitRoot(start: string): string | undefined {
	let dir = resolve(start);
	while (true) {
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/**
 * The project's Agent Skills directories (P41a, pi collectAncestorAgentsSkillDirs): .agents/skills
 * in the working directory and each parent up to the repository root (or the filesystem root),
 * nearest first, leaving out ~/.agents/skills (the user's own).
 */
function projectAgentsSkillDirs(cwd: string, home: string): string[] {
	// $HOME's, and the system's home when HOME points elsewhere.
	const userDirs = new Set([resolve(home, ".agents", "skills"), resolve(homedir(), ".agents", "skills")]);
	const root = gitRoot(cwd);
	const dirs: string[] = [];
	let dir = resolve(cwd);
	while (true) {
		const candidate = join(dir, ".agents", "skills");
		if (!userDirs.has(resolve(candidate))) dirs.push(candidate);
		if (root !== undefined && dir === root) break;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return dirs;
}

/** Environment keys that pick a search provider when settings name none (P28), in this order. */
const SEARCH_ENV: ReadonlyArray<[WebSearchConfig["provider"], string]> = [
	["brave", "BRAVE_API_KEY"],
	["tavily", "TAVILY_API_KEY"],
	["exa", "EXA_API_KEY"],
];

/** settings.json `webSearch` (its apiKey may be `$NAME` or `!command`), else the first search key in the environment. */
export function resolveWebSearch(
	settingsPath: string,
	env: Record<string, string | undefined> = process.env,
): WebSearchConfig | undefined {
	const configured = readSettings(settingsPath).webSearch;
	if (configured) {
		const apiKey = resolveConfigValue(configured.apiKey, { env });
		if (configured.provider !== "searxng" && !apiKey) return undefined;
		if (configured.provider === "searxng" && !configured.baseUrl) return undefined;
		return {
			provider: configured.provider,
			...(apiKey ? { apiKey } : {}),
			...(configured.baseUrl ? { baseUrl: configured.baseUrl } : {}),
		};
	}
	for (const [provider, name] of SEARCH_ENV) {
		const apiKey = env[name];
		if (apiKey) return { provider, apiKey };
	}
	return undefined;
}

function readCodemodeSettings(path: string): CodemodeSettings {
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, "")) as { codemode?: unknown };
		const section = parsed.codemode;
		if (typeof section !== "object" || section === null) return {};
		const { mode, inlineBudget } = section as Record<string, unknown>;
		return {
			...(mode === "on" || mode === "only" ? { mode } : {}),
			...(typeof inlineBudget === "number" && Number.isFinite(inlineBudget) && inlineBudget >= 0
				? { inlineBudget }
				: {}),
		};
	} catch {
		return {};
	}
}

/** The memory of the person at the terminal (P32a): their USER.md, and the project's index and topics. */
function defaultMemoryScope(home: string, cwd: string): MemoryScope {
	// P37d: every worktree of a repository shares the main checkout's project memory (Claude Code).
	const project = join(home, ".tau", "projects", sessionDirSlug(mainCheckoutOf(cwd) ?? cwd));
	return {
		userFile: join(home, ".tau", "memory", "USER.md"),
		project: { file: join(project, "MEMORY.md"), topicsDir: join(project, "memory") },
	};
}

/** Where one load's built-ins are (P101: the load's own directory and trust decision). */
export interface BuiltinsPlace {
	cwd: string;
	projectTrusted: boolean;
	home?: string;
}

/**
 * The settings the built-ins read: ~/.tau/settings.json, then the project's .tau/settings.json
 * when the directory is trusted (P23c trust gate); the search endpoint and key are the user's only.
 */
function readBuiltinsSettings(place: BuiltinsPlace): BuiltinsSettings {
	const { cwd, projectTrusted } = place;
	const home = place.home ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir();
	const userSettings = join(home, ".tau", "settings.json");
	const layered = loadSettings({ home, cwd, projectTrusted });
	cleanupCheckpoints(home);
	return {
		memory: defaultMemoryScope(home, cwd),
		// P40c: sessions kept in settings' sessionDir are searched too.
		sessionRoots: [
			{ dir: join(home, ".tau", "sessions") },
			...(layered.sessionDir !== undefined ? [{ dir: resolve(cwd, layered.sessionDir) }] : []),
		],
		skillPaths: layered.skills ?? [],
		promptPaths: layered.prompts ?? [],
		skillCommands: layered.enableSkillCommands !== false,
		// P41a (pi): the user's directories, then a trusted project's.
		defaultSkillPaths: [
			join(home, ".tau", "skills"),
			join(home, ".agents", "skills"),
			...(projectTrusted
				? [join(cwd, ".tau", "skills"), join(cwd, ".pi", "skills"), ...projectAgentsSkillDirs(cwd, home)]
				: []),
		],
		defaultPromptPaths: [
			join(home, ".tau", "prompts"),
			...(projectTrusted ? [join(cwd, ".tau", "prompts"), join(cwd, ".pi", "prompts")] : []),
		],
		blockImages: layered.images?.blockImages === true,
		loopDetection: layered.loopDetection === true,
		checkpoints: layered.checkpoints !== false,
		home,
		envAllow: readSettings(userSettings).shellEnvAllow ?? [],
		webSearch: resolveWebSearch(userSettings),
		codemode: {
			...readCodemodeSettings(userSettings),
			...(projectTrusted ? readCodemodeSettings(join(cwd, ".tau", "settings.json")) : {}),
		},
	};
}

/** Claude Code keeps checkpoints 30 days (cleanupPeriodDays). */
const CHECKPOINT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
let checkpointsCleaned = false;

/**
 * The checkpoints of a session (P55c): <home>/.tau/checkpoints/<session id>. Whether settings turn
 * them off is the caller's to say (the workspace's settings, P101).
 */
export function checkpointBackend(
	sessionId: string,
	workspace: FileSystem | undefined,
	home: string = userHome(),
): CheckpointBackend | undefined {
	if (!workspace || sessionId === "") return undefined;
	const dir = join(home, ".tau", "checkpoints", sessionId.replace(/[^A-Za-z0-9_-]/g, "_"));
	return createFileBackupBackend({ workspace, store: new NodeFileSystem(dir) });
}

/** Once per process: remove the checkpoints of sessions untouched for 30 days. */
function cleanupCheckpoints(home: string): void {
	if (checkpointsCleaned) return;
	checkpointsCleaned = true;
	const root = join(home, ".tau", "checkpoints");
	try {
		for (const name of readdirSync(root)) {
			const dir = join(root, name);
			if (Date.now() - statSync(dir).mtimeMs > CHECKPOINT_RETENTION_MS) rmSync(dir, { recursive: true, force: true });
		}
	} catch {
		// No checkpoints yet.
	}
}

const TOOL_LINE_PREFIX = "Use the available tools";

/** The default prompt's tool line: the tools the model is told about (HF-16). */
export function toolLine(toolNames: readonly string[]): string {
	const tools = toolNames.length > 0 ? ` (${toolNames.join(", ")})` : "";
	const modify = toolNames.includes("write") || toolNames.includes("edit") ? " and modify" : "";
	return `${TOOL_LINE_PREFIX}${tools} to inspect${modify} the project.`;
}

/** The bullet lists that follow the tool line. */
const SNIPPETS_HEADER = "Tool summaries:";
const GUIDELINES_HEADER = "Guidelines:";

/**
 * The tool line, snippets and guidelines for the declared tools (pi's prompt names only declared
 * tools, 1.0.4). P122 (pi's tools section): one line per tool with a promptSnippet, whitespace
 * collapsed; a tool without one is only named in the tool line. The order is the registration
 * order, so the same tools always give the same text (prompt cache).
 */
function declaredToolsSection(declared: readonly ToolInfo[]): string[] {
	const snippets = declared.flatMap((tool) => {
		const snippet = tool.promptSnippet?.replace(/\s+/g, " ").trim();
		return snippet ? [`- ${tool.name}: ${snippet}`] : [];
	});
	const guidelines = declared
		.flatMap((tool) => tool.promptGuidelines ?? [])
		.filter((line) => line.trim() !== "")
		.map((line) => `- ${line}`);
	return [
		toolLine(declared.map((tool) => tool.name)),
		...(snippets.length > 0 ? [SNIPPETS_HEADER, ...snippets] : []),
		...(guidelines.length > 0 ? [GUIDELINES_HEADER, ...guidelines] : []),
	];
}

/**
 * Keep the default prompt's tool line and lists equal to what the request declares: --tools,
 * tool_search loads and codemode's `only` mode change it while the CLI runs, and a
 * hidden declaration must not be named (pi 1.0.4). P101: the agent is the one built
 * on this registry, never another workspace's.
 */
function createToolPrompt(useDefault: () => boolean): Extension {
	return (api) => {
		api.on("before_agent_start", (event, ctx) => {
			if (!useDefault() || !ctx.declaredTools) return undefined;
			const lines = event.systemPrompt.split("\n");
			const index = lines.findIndex((line) => line.startsWith(TOOL_LINE_PREFIX));
			if (index < 0) return undefined;
			// A previous run's lists follow the tool line; replace them too.
			let end = index + 1;
			for (const header of [SNIPPETS_HEADER, GUIDELINES_HEADER]) {
				if (lines[end] !== header) continue;
				end++;
				while (end < lines.length && lines[end].startsWith("- ")) end++;
			}
			lines.splice(index, end - index, ...declaredToolsSection([...ctx.declaredTools()]));
			return { systemPrompt: lines.join("\n") };
		});
	};
}

/**
 * An extension whose tools a session opts into (P122): tool_search and codemode are active once
 * registered, but every CLI session has them built in, so here `--tools +name`, settings'
 * defaultTools or an MCP server with deferred/codemode exposure activates them (P24e, pi).
 */
function optIn(extension: Extension): Extension {
	return (api) => extension({ ...api, registerTool: (tool) => api.registerTool({ ...tool, defaultActive: false }) });
}

/** pi's images.blockImages placeholder (sdk.ts convertToLlmWithBlockImages). */
const IMAGES_DISABLED = "Image reading is disabled.";

/** Replace image blocks with pi's placeholder, one placeholder for a run of images. */
function withoutImages(content: unknown): unknown {
	if (!Array.isArray(content) || !content.some((block) => block?.type === "image")) return content;
	const out: unknown[] = [];
	for (const block of content) {
		const replacement = block?.type === "image" ? { type: "text", text: IMAGES_DISABLED } : block;
		const previous = out[out.length - 1] as { type?: string; text?: string } | undefined;
		const isPlaceholder = (value: unknown) =>
			(value as { type?: string; text?: string }).type === "text" &&
			(value as { text?: string }).text === IMAGES_DISABLED;
		if (isPlaceholder(replacement) && previous && isPlaceholder(previous)) continue;
		out.push(replacement);
	}
	return out;
}

/** images.blockImages (pi) keeps every image from the model (P40c). */
function createSettingsResources(blockImages: () => boolean): Extension {
	return (api) => {
		api.on("context", (event) => {
			if (!blockImages()) return undefined;
			const messages = event.messages.map((message) => {
				if (message.role !== "user" && message.role !== "toolResult") return message;
				const content = withoutImages(message.content);
				return content === message.content ? message : ({ ...message, content } as AgentMessage);
			});
			return { messages };
		});
	};
}

/** One load's built-ins (P101): its extensions, and what they read, which no other load sees. */
export interface CliBuiltins {
	readonly extensions: CliExtension[];
	/** Read the settings again for the load's trust decision (the extensions built before keep their own). */
	configure(place: BuiltinsPlace): void;
	setDefaultPromptEnabled(enabled: boolean): void;
}

export interface BuiltinsOptions extends BuiltinsPlace {
	/**
	 * Builds a subagent's child agent (P73: the kernel no longer spawns; the workspace attaches the agent
	 * it builds, extension-loading.ts); absent, the subagent tool says subagents are unavailable.
	 */
	createAgent?: CreateChildAgent;
	/** P46: how an isolated subagent of this workspace gets its worktree; absent, such a subagent fails. */
	isolate?: SubagentsOptions["isolate"];
}

/**
 * The built-ins for one load of one workspace (P24e): the settings they read and the agent the prompt
 * names belong to it (P101: were module state, which a second workspace or a /reload candidate
 * overwrote). Built for the directory untrusted; configure() applies the trust decision.
 */
export function createBuiltins(options: BuiltinsOptions): CliBuiltins {
	let settings = readBuiltinsSettings(options);
	let defaultPrompt = false;
	const { isolate } = options;
	const extensions: CliExtension[] = [
		// P32b: first, so a blocked read never reaches another extension and results are masked early.
		createSecretGuard({ home: settings.home, envAllow: settings.envAllow }),
		createToolPrompt(() => defaultPrompt),
		createSettingsResources(() => settings.blockImages),
		// P41a (pi): skills and prompt templates, built in; the directories and flags come from here.
		createResourcesExtension({
			defaultSkillPaths: () => settings.defaultSkillPaths,
			defaultPromptPaths: () => settings.defaultPromptPaths,
			configuredSkillPaths: () => settings.skillPaths,
			configuredPromptPaths: () => settings.promptPaths,
			skillPaths: () => resourceFlags.skillPaths,
			promptPaths: () => resourceFlags.promptPaths,
			noSkills: () => resourceFlags.noSkills,
			noPrompts: () => resourceFlags.noPrompts,
			skillCommands: () => settings.skillCommands,
		}),
		optIn(createToolSearchExtension()),
		// P55b: loop detection, off unless settings turn it on.
		createLoopDetectionExtension({ disabled: !settings.loopDetection }),
		// P55c: checkpoints for /rewind.
		createCheckpointExtension({
			backendFor: (sessionId, workspace) =>
				settings.checkpoints ? checkpointBackend(sessionId, workspace, settings.home) : undefined,
		}),
		optIn(
			createNodeCodemodeExtension({
				getMode: () => settings.codemode.mode,
				getInlineBudget: () => settings.codemode.inlineBudget,
			}),
		),
		// P26b: subagents (single, parallel, chain, background) over agent definitions; active by default.
		// Its /tasks is replaced by the CLI's, which also lists background commands (P36a).
		createSubagentsExtension({
			...(options.createAgent ? { createAgent: options.createAgent } : {}),
			tasksCommand: false,
			// P44: scheduled tasks and monitors belong to the session, not to a child that ends.
			// P35 (Claude Code): a child does not ask the user; it puts its questions in its result.
			parentOnlyTools: [
				"ask_user",
				"cron_create",
				"cron_list",
				"cron_delete",
				"schedule_wakeup",
				"monitor",
				"push_notification",
				"enter_worktree",
				"exit_worktree",
			],
			// P46 (Claude Code's SendMessage): continue or steer subagents (send_message), transcripts kept.
			// P46 (Claude Code's isolation: worktree): this workspace's worktrees.
			...(isolate ? { isolate } : {}),
		}),
		// P26c: the todo list and long-term memory (P63: @yophon/tau-ext-memory over the home directory),
		// then session_search right after it, so the tools keep their order.
		todoExtension,
		createMemoryExtension({
			store: fileSystemMemoryStore(new NodeFileSystem(settings.home)),
			getScope: () => settings.memory,
		}),
		createSessionSearchExtension(() => settings.sessionRoots),
		// P28: web_fetch always, web_search when a provider is configured.
		createWebExtension({
			...(settings.webSearch ? { search: settings.webSearch } : {}),
			userAgent: "tau (+https://github.com/yophon/tau)",
		}),
	];
	return {
		extensions,
		configure: (place) => {
			settings = readBuiltinsSettings(place);
		},
		setDefaultPromptEnabled: (enabled) => {
			defaultPrompt = enabled;
		},
	};
}
