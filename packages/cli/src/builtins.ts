// Extensions the CLI loads before any user or project extension (P24e), as pi
// loads its built-in extensions: tool_search and codemode, both registered
// inactive (`--tools +codemode`, `--tools +tool_search`, or an MCP server with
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
import type { Agent, AgentMessage, Extension, FileSystem, ToolInfo } from "@yophon/tau-kernel";
import { sessionDirSlug } from "@yophon/tau-sessions";
import { mainCheckoutOf } from "./git-paths.ts";
import { resolveConfigValue } from "./models.ts";
import { createSecretGuard } from "./secret-guard.ts";
import { createSessionSearchExtension, type SessionRoot } from "./session-search.ts";
import { loadSettings, readSettings } from "./settings.ts";
import { todoExtension } from "./todo.ts";
import type { CliExtension } from "./ui-host.ts";

/** The `codemode` section of settings.json, with pi's key names. */
interface CodemodeSettings {
	mode?: CodemodeMode;
	inlineBudget?: number;
}

const state: {
	codemode: CodemodeSettings;
	/** The agent whose declared tools the prompt names; undefined until built. */
	agent: Agent | undefined;
	/** Whether the system prompt is the CLI default (a custom -s prompt is left alone). */
	defaultPrompt: boolean;
	/** The project's memory scope (P26c, P32a); undefined until configured. */
	memory: MemoryScope | undefined;
	/** The session directories session_search reads (P32a, P40c sessionDir); undefined until configured. */
	sessionRoots: SessionRoot[] | undefined;
	/** The web_search provider (P28); undefined = web_search is not registered. */
	webSearch: WebSearchConfig | undefined;
	/** The user home (P32b: the secret guard protects ~/.tau credential files). */
	home: string;
	/** settings.json shell.envAllow (P32b). */
	envAllow: string[];
	/** P46: a worktree for an isolated subagent, set by the workspace. */
	isolate: SubagentsOptions["isolate"];
	/** P41a (pi): the conventional skill and prompt directories, in the order they are searched. */
	defaultSkillPaths: string[];
	defaultPromptPaths: string[];
	/** P40c (pi): settings.json skills and prompts. */
	skillPaths: string[];
	promptPaths: string[];
	/** P41a (pi): settings.json enableSkillCommands. */
	skillCommands: boolean;
	/** P41b (pi): --skill, --prompt-template, -ns, -np, for the whole process. */
	cli: { skillPaths: string[]; promptPaths: string[]; noSkills: boolean; noPrompts: boolean };
	/** P40c (pi): images.blockImages, no image reaches the model. */
	blockImages: boolean;
	/** P55b: settings' loopDetection (the extension loads either way; /loop-detection on|off per session). */
	loopDetection: boolean;
	/** P55c: settings' checkpoints (default on). */
	checkpoints: boolean;
} = {
	codemode: {},
	agent: undefined,
	defaultPrompt: true,
	memory: undefined,
	sessionRoots: undefined,
	webSearch: undefined,
	home: homedir(),
	envAllow: [],
	isolate: undefined,
	defaultSkillPaths: [],
	defaultPromptPaths: [],
	skillPaths: [],
	promptPaths: [],
	skillCommands: true,
	cli: { skillPaths: [], promptPaths: [], noSkills: false, noPrompts: false },
	blockImages: false,
	loopDetection: false,
	checkpoints: true,
};

/**
 * P99: what configureBuiltins and attachPromptAgent set, to put back when a /reload candidate is
 * discarded (its load configured them for itself). Every field is replaced, never changed in place.
 */
export function snapshotBuiltins(): () => void {
	const saved = { ...state };
	return () => {
		Object.assign(state, saved);
	};
}

/** P41b: pi's --skill, --prompt-template, -ns and -np (paths already resolved against the cwd). */
export function setResourceFlags(flags: {
	skillPaths?: string[];
	promptPaths?: string[];
	noSkills?: boolean;
	noPrompts?: boolean;
}): void {
	state.cli = {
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

/**
 * Read the codemode settings: ~/.tau/settings.json, then the project's
 * .tau/settings.json when the directory is trusted (P23c trust gate).
 */
export function configureBuiltins(options: { cwd: string; projectTrusted: boolean; home?: string }): void {
	const home = options.home ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir();
	state.memory = defaultMemoryScope(home, options.cwd);
	state.sessionRoots = [{ dir: join(home, ".tau", "sessions") }];
	const layered = loadSettings({ home, cwd: options.cwd, projectTrusted: options.projectTrusted });
	state.skillPaths = layered.skills ?? [];
	state.promptPaths = layered.prompts ?? [];
	state.skillCommands = layered.enableSkillCommands !== false;
	// P41a (pi): the user's directories, then a trusted project's.
	state.defaultSkillPaths = [
		join(home, ".tau", "skills"),
		join(home, ".agents", "skills"),
		...(options.projectTrusted
			? [
					join(options.cwd, ".tau", "skills"),
					join(options.cwd, ".pi", "skills"),
					...projectAgentsSkillDirs(options.cwd, home),
				]
			: []),
	];
	state.defaultPromptPaths = [
		join(home, ".tau", "prompts"),
		...(options.projectTrusted ? [join(options.cwd, ".tau", "prompts"), join(options.cwd, ".pi", "prompts")] : []),
	];
	state.blockImages = layered.images?.blockImages === true;
	state.loopDetection = layered.loopDetection === true;
	state.checkpoints = layered.checkpoints !== false;
	cleanupCheckpoints(home);
	// P40c: sessions kept in settings' sessionDir are searched too.
	if (layered.sessionDir !== undefined) {
		state.sessionRoots = [...state.sessionRoots, { dir: resolve(options.cwd, layered.sessionDir) }];
	}
	state.home = home;
	state.envAllow = readSettings(join(home, ".tau", "settings.json")).shellEnvAllow ?? [];
	// User settings only: the search endpoint and key are never chosen by a repository.
	state.webSearch = resolveWebSearch(join(home, ".tau", "settings.json"));
	state.codemode = {
		...readCodemodeSettings(join(home, ".tau", "settings.json")),
		...(options.projectTrusted ? readCodemodeSettings(join(options.cwd, ".tau", "settings.json")) : {}),
	};
}

/** Claude Code keeps checkpoints 30 days (cleanupPeriodDays). */
const CHECKPOINT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
let checkpointsCleaned = false;

/** The checkpoints of a session (P55c): ~/.tau/checkpoints/<session id>; undefined when settings turn them off. */
export function checkpointBackend(sessionId: string, workspace: FileSystem | undefined): CheckpointBackend | undefined {
	if (!state.checkpoints || !workspace || sessionId === "") return undefined;
	const dir = join(state.home, ".tau", "checkpoints", sessionId.replace(/[^A-Za-z0-9_-]/g, "_"));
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

/** Point the prompt's tool line at this agent; `defaultPrompt` false leaves a custom prompt alone. */
export function attachPromptAgent(agent: Agent, defaultPrompt: boolean): void {
	state.agent = agent;
	state.defaultPrompt = defaultPrompt;
}

const TOOL_LINE_PREFIX = "Use the available tools";

/** The default prompt's tool line: the tools the model is told about (HF-16). */
export function toolLine(toolNames: readonly string[]): string {
	const tools = toolNames.length > 0 ? ` (${toolNames.join(", ")})` : "";
	const modify = toolNames.includes("write") || toolNames.includes("edit") ? " and modify" : "";
	return `${TOOL_LINE_PREFIX}${tools} to inspect${modify} the project.`;
}

/** The tool line and guidelines for the declared tools (pi's prompt names only declared tools, 1.0.4). */
function declaredToolsSection(declared: readonly ToolInfo[]): string {
	const guidelines = declared.flatMap((tool) => tool.promptGuidelines ?? []).filter((line) => line.trim() !== "");
	const line = toolLine(declared.map((tool) => tool.name));
	return guidelines.length > 0 ? `${line}\nGuidelines:\n${guidelines.map((g) => `- ${g}`).join("\n")}` : line;
}

/**
 * Keep the default prompt's tool line equal to what the request declares: --tools,
 * tool_search loads and codemode's `only` mode change it while the CLI runs, and a
 * hidden declaration must not be named (pi 1.0.4).
 */
const toolPrompt: Extension = (api) => {
	api.on("before_agent_start", (event) => {
		if (!state.defaultPrompt || !state.agent) return undefined;
		const lines = event.systemPrompt.split("\n");
		const index = lines.findIndex((line) => line.startsWith(TOOL_LINE_PREFIX));
		if (index < 0) return undefined;
		// A previous run's guidelines follow the tool line; replace both.
		let end = index + 1;
		if (lines[end] === "Guidelines:") {
			end++;
			while (end < lines.length && lines[end].startsWith("- ")) end++;
		}
		lines.splice(index, end - index, declaredToolsSection(state.agent.getDeclaredTools()));
		return { systemPrompt: lines.join("\n") };
	});
};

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
const settingsResources: Extension = (api) => {
	api.on("context", (event) => {
		if (!state.blockImages) return undefined;
		const messages = event.messages.map((message) => {
			if (message.role !== "user" && message.role !== "toolResult") return message;
			const content = withoutImages(message.content);
			return content === message.content ? message : ({ ...message, content } as AgentMessage);
		});
		return { messages };
	});
};

/** P46: how an isolated subagent gets its worktree (the workspace sets it). */
export function setSubagentIsolation(isolate: SubagentsOptions["isolate"]): void {
	state.isolate = isolate;
}

/**
 * The built-ins for one workspace. `createAgent` builds a subagent's child agent (P73: the kernel no
 * longer spawns; the workspace attaches the agent it builds, extension-loading.ts); absent, the
 * subagent tool says subagents are unavailable.
 */
export function builtinExtensions(createAgent?: CreateChildAgent): CliExtension[] {
	return [
		// P32b: first, so a blocked read never reaches another extension and results are masked early.
		createSecretGuard({ home: state.home, envAllow: state.envAllow }),
		toolPrompt,
		settingsResources,
		// P41a (pi): skills and prompt templates, built in; the directories and flags come from here.
		createResourcesExtension({
			defaultSkillPaths: () => state.defaultSkillPaths,
			defaultPromptPaths: () => state.defaultPromptPaths,
			configuredSkillPaths: () => state.skillPaths,
			configuredPromptPaths: () => state.promptPaths,
			skillPaths: () => state.cli.skillPaths,
			promptPaths: () => state.cli.promptPaths,
			noSkills: () => state.cli.noSkills,
			noPrompts: () => state.cli.noPrompts,
			skillCommands: () => state.skillCommands,
		}),
		createToolSearchExtension(),
		// P55b: loop detection, off unless settings turn it on.
		createLoopDetectionExtension({ disabled: !state.loopDetection }),
		// P55c: checkpoints for /rewind.
		createCheckpointExtension({ backendFor: checkpointBackend }),
		createNodeCodemodeExtension({
			getMode: () => state.codemode.mode,
			getInlineBudget: () => state.codemode.inlineBudget,
		}),
		// P26b: subagents (single, parallel, chain, background) over agent definitions; active by default.
		// Its /tasks is replaced by the CLI's, which also lists background commands (P36a).
		createSubagentsExtension({
			...(createAgent ? { createAgent } : {}),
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
			// P46 (Claude Code's isolation: worktree): read when a subagent starts, so the workspace can set it later.
			isolate: (agentId, kept) =>
				state.isolate
					? state.isolate(agentId, kept)
					: Promise.reject(new Error("This host cannot run a subagent in a worktree of its own.")),
		}),
		// P26c: the todo list and long-term memory (P63: @yophon/tau-ext-memory over the home directory),
		// then session_search right after it, so the tools keep their order.
		todoExtension,
		createMemoryExtension({
			store: fileSystemMemoryStore(new NodeFileSystem(state.home)),
			getScope: () => state.memory,
		}),
		createSessionSearchExtension(() => state.sessionRoots),
		// P28: web_fetch always, web_search when a provider is configured.
		createWebExtension({
			...(state.webSearch ? { search: state.webSearch } : {}),
			userAgent: "tau (+https://github.com/yophon/tau)",
		}),
	];
}
