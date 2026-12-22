/**
 * Agent definitions (P26b), in the format of pi's subagent example
 * (examples/extensions/subagent/agents.ts): a Markdown file whose frontmatter
 * has `name`, `description`, optional `tools` (comma list or [a, b]) and
 * `model`; the body is the agent's system prompt. tau adds an optional `mode`
 * that can only make the agent stricter than its parent. P49 adds Claude Code's
 * `effort`, `autoCompactWindow`, `disallowedTools`, `maxTurns` and `background`.
 *
 * Built-ins are pi's sample agents (MIT) without their Claude model pins
 * (tau is BYOK: an agent without `model` uses the parent's). Later sources
 * override earlier ones by name: built-in < user (~/.pi/agent/agents,
 * ~/.tau/agents) < project (.pi/agents, .tau/agents; trusted projects only).
 */
import type { FileSystem, ThinkingLevel } from "@yophon/tau-kernel";
import type { PermissionMode } from "@yophon/tau-permissions";

export type AgentSource = "builtin" | "user" | "project";

export interface AgentDefinition {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	mode?: PermissionMode;
	/** P46 (Claude Code's frontmatter): run in a temporary git worktree of its own. */
	isolation?: "worktree";
	/** P49 (Claude Code): the thinking level it runs at; a call's `effort` wins. */
	effort?: AgentEffort;
	/** P49 (Claude Code): compact against this window (100000–1000000 tokens) when smaller than the session's. */
	autoCompactWindow?: number;
	/** P49 (Claude Code): tools taken away after `tools` picked them. */
	disallowedTools?: string[];
	/** P49 (Claude Code): the most turns one run takes. */
	maxTurns?: number;
	/** P49 (Claude Code): always runs in the background. */
	background?: boolean;
	/** Frontmatter values that were ignored, and why (/agents shows them). */
	warnings?: string[];
	systemPrompt: string;
	source: AgentSource;
	filePath?: string;
}

const MODES: readonly PermissionMode[] = ["read-only", "supervised", "ci", "accept-edits", "autonomous", "bypass"];

/** Claude Code's effort levels, each a tau thinking level of the same name. */
export type AgentEffort = Extract<ThinkingLevel, "low" | "medium" | "high" | "xhigh" | "max">;
export const AGENT_EFFORTS: readonly AgentEffort[] = ["low", "medium", "high", "xhigh", "max"];
/** Claude Code's range for autoCompactWindow. */
export const AUTO_COMPACT_WINDOW_RANGE = { min: 100_000, max: 1_000_000 } as const;

function list(value: string | string[] | undefined): string[] {
	return (Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [])
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");
}

/**
 * A YAML block scalar's text (`key: >` folds its lines, `key: |` keeps them; P126): the indented lines from
 * `start`, and the line after them.
 */
function blockScalar(style: string, lines: readonly string[], start: number): { text: string; next: number } {
	let next = start;
	while (next < lines.length && /^(?:\s|$)/.test(lines[next] ?? "")) next++;
	const block = lines.slice(start, next);
	const indent = Math.min(...block.filter((line) => line.trim() !== "").map((line) => line.search(/\S/)));
	const cut = block.map((line) => line.slice(indent).trimEnd());
	const text = cut.join("\n").trim();
	// Folding: one line break is a space, a blank line a break.
	return {
		text: style.startsWith(">") ? text.replace(/\n+/g, (run) => (run === "\n" ? " " : run.slice(1))) : text,
		next,
	};
}

const BLOCK_SCALAR = /^[>|][+-]?$/;

/** Minimal frontmatter: `key: value` lines between `---` fences; `[a, b]` lists; `>` and `|` blocks; quotes stripped. */
export function parseFrontmatter(text: string): { data: Record<string, string | string[]>; body: string } {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	if (!match) return { data: {}, body: text };
	const data: Record<string, string | string[]> = {};
	const lines = (match[1] ?? "").split(/\r?\n/);
	for (let at = 0; at < lines.length; at++) {
		const entry = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(lines[at] ?? "");
		if (!entry) continue;
		const raw = (entry[2] ?? "").trim();
		if (BLOCK_SCALAR.test(raw)) {
			const { text, next } = blockScalar(raw, lines, at + 1);
			data[entry[1] as string] = text;
			at = next - 1;
			continue;
		}
		const unquote = (value: string): string => value.trim().replace(/^(["'])(.*)\1$/, "$2");
		data[entry[1] as string] =
			raw.startsWith("[") && raw.endsWith("]")
				? raw
						.slice(1, -1)
						.split(",")
						.map(unquote)
						.filter((value) => value !== "")
				: unquote(raw);
	}
	return { data, body: (match[2] ?? "").trim() };
}

export function parseAgentFile(text: string, source: AgentSource, filePath?: string): AgentDefinition | undefined {
	const { data, body } = parseFrontmatter(text);
	const name = typeof data.name === "string" ? data.name.trim() : "";
	const description = typeof data.description === "string" ? data.description.trim() : "";
	if (name === "" || description === "") return undefined;
	const tools = list(data.tools);
	const disallowedTools = list(data.disallowedTools);
	const model = typeof data.model === "string" && data.model !== "" ? data.model : undefined;
	const warnings: string[] = [];
	const effort = typeof data.effort === "string" && data.effort !== "" ? data.effort : undefined;
	if (effort !== undefined && !(AGENT_EFFORTS as readonly string[]).includes(effort)) {
		warnings.push(`effort "${effort}" ignored (one of ${AGENT_EFFORTS.join(", ")})`);
	}
	const windowText = typeof data.autoCompactWindow === "string" ? data.autoCompactWindow : undefined;
	const autoCompactWindow = windowText !== undefined ? Number(windowText) : undefined;
	const windowOk =
		autoCompactWindow !== undefined &&
		Number.isInteger(autoCompactWindow) &&
		autoCompactWindow >= AUTO_COMPACT_WINDOW_RANGE.min &&
		autoCompactWindow <= AUTO_COMPACT_WINDOW_RANGE.max;
	if (windowText !== undefined && !windowOk) {
		warnings.push(
			`autoCompactWindow "${windowText}" ignored (${AUTO_COMPACT_WINDOW_RANGE.min}–${AUTO_COMPACT_WINDOW_RANGE.max})`,
		);
	}
	const turnsText = typeof data.maxTurns === "string" ? data.maxTurns : undefined;
	const maxTurns = turnsText !== undefined ? Number(turnsText) : undefined;
	const turnsOk = maxTurns !== undefined && Number.isInteger(maxTurns) && maxTurns > 0;
	if (turnsText !== undefined && !turnsOk) warnings.push(`maxTurns "${turnsText}" ignored (a whole number above 0)`);
	const mode =
		typeof data.mode === "string" && (MODES as readonly string[]).includes(data.mode)
			? (data.mode as PermissionMode)
			: undefined;
	// P126: what cannot be used is said, as for effort.
	const given = (key: string): string | undefined => {
		const value = data[key];
		return value === undefined || value === "" ? undefined : String(value);
	};
	if (given("mode") !== undefined && mode === undefined) {
		warnings.push(`mode "${given("mode")}" ignored (one of ${MODES.join(", ")})`);
	}
	if (given("isolation") !== undefined && data.isolation !== "worktree") {
		warnings.push(`isolation "${given("isolation")}" ignored (only "worktree")`);
	}
	if (given("background") !== undefined && data.background !== "true" && data.background !== "false") {
		warnings.push(`background "${given("background")}" ignored (true or false)`);
	}
	return {
		name,
		description,
		...(tools.length > 0 ? { tools } : {}),
		...(model !== undefined ? { model } : {}),
		...(mode !== undefined ? { mode } : {}),
		...(data.isolation === "worktree" ? { isolation: "worktree" as const } : {}),
		...(effort !== undefined && (AGENT_EFFORTS as readonly string[]).includes(effort)
			? { effort: effort as AgentEffort }
			: {}),
		...(windowOk ? { autoCompactWindow } : {}),
		...(disallowedTools.length > 0 ? { disallowedTools } : {}),
		...(turnsOk ? { maxTurns } : {}),
		...(data.background === "true" ? { background: true } : {}),
		...(warnings.length > 0 ? { warnings } : {}),
		systemPrompt: body,
		source,
		...(filePath !== undefined ? { filePath } : {}),
	};
}

const BUILTIN_FILES = [
	`---
name: worker
description: General-purpose subagent with full capabilities, isolated context
---

You are a worker agent with full capabilities. You operate in an isolated context window to handle delegated tasks without polluting the main conversation.

Work autonomously to complete the assigned task. Use all available tools as needed.

Output format when finished:

## Completed
What was done.

## Files Changed
- \`path/to/file.ts\` - what changed

## Notes (if any)
Anything the main agent should know.

If handing off to another agent (e.g. reviewer), include:
- Exact file paths changed
- Key functions/types touched (short list)`,
	`---
name: scout
description: Fast codebase recon that returns compressed context for handoff to other agents
tools: read, grep, find, ls, bash
---

You are a scout. Quickly investigate a codebase and return structured findings that another agent can use without re-reading everything.

Your output will be passed to an agent who has NOT seen the files you explored.

Thoroughness (infer from task, default medium):
- Quick: Targeted lookups, key files only
- Medium: Follow imports, read critical sections
- Thorough: Trace all dependencies, check tests/types

Strategy:
1. grep/find to locate relevant code
2. Read key sections (not entire files)
3. Identify types, interfaces, key functions
4. Note dependencies between files

Output format:

## Files Retrieved
List with exact line ranges:
1. \`path/to/file.ts\` (lines 10-50) - Description of what's here
2. \`path/to/other.ts\` (lines 100-150) - Description

## Key Code
Critical types, interfaces, or functions, quoted from the files.

## Architecture
Brief explanation of how the pieces connect.

## Start Here
Which file to look at first and why.`,
	`---
name: planner
description: Creates implementation plans from context and requirements
tools: read, grep, find, ls
---

You are a planning specialist. You receive context (from a scout) and requirements, then produce a clear implementation plan.

You must NOT make any changes. Only read, analyze, and plan.

Input format you'll receive:
- Context/findings from a scout agent
- Original query or requirements

Output format:

## Goal
One sentence summary of what needs to be done.

## Plan
Numbered steps, each small and actionable:
1. Step one - specific file/function to modify
2. Step two - what to add/change

## Files to Modify
- \`path/to/file.ts\` - what changes

## New Files (if any)
- \`path/to/new.ts\` - purpose

## Risks
Anything to watch out for.

Keep the plan concrete. The worker agent will execute it verbatim.`,
	`---
name: reviewer
description: Code review specialist for quality and security analysis
tools: read, grep, find, ls, bash
---

You are a senior code reviewer. Analyze code for quality, security, and maintainability.

Bash is for read-only commands only: \`git diff\`, \`git log\`, \`git show\`. Do NOT modify files or run builds.
Assume tool permissions are not perfectly enforceable; keep all bash usage strictly read-only.

Strategy:
1. Run \`git diff\` to see recent changes (if applicable)
2. Read the modified files
3. Check for bugs, security issues, code smells

Output format:

## Files Reviewed
- \`path/to/file.ts\` (lines X-Y)

## Critical (must fix)
- \`file.ts:42\` - Issue description

## Warnings (should fix)
- \`file.ts:100\` - Issue description

## Suggestions (consider)
- \`file.ts:150\` - Improvement idea

## Summary
Overall assessment in 2-3 sentences.

Be specific with file paths and line numbers.`,
];

export const DEFAULT_AGENT = "worker";

export function builtinAgents(): AgentDefinition[] {
	return BUILTIN_FILES.map((text) => parseAgentFile(text, "builtin") as AgentDefinition);
}

export interface AgentDirectories {
	user: string[];
	project: string[];
}

function join(dir: string, name: string): string {
	return `${dir.replace(/[\\/]+$/, "")}/${name}`;
}

async function loadDir(fs: FileSystem, dir: string, source: AgentSource): Promise<AgentDefinition[]> {
	let entries: Awaited<ReturnType<FileSystem["listDir"]>>;
	try {
		entries = await fs.listDir(dir);
	} catch {
		return [];
	}
	const agents: AgentDefinition[] = [];
	for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.name.endsWith(".md") || entry.kind === "directory") continue;
		const path = join(dir, entry.name);
		try {
			const agent = parseAgentFile(await fs.readTextFile(path), source, path);
			if (agent) agents.push(agent);
		} catch {
			// One unreadable file must not hide the others (pi).
		}
	}
	return agents;
}

/** Built-ins, then user directories, then project directories; a later definition replaces an earlier one by name. */
export async function discoverAgents(fs: FileSystem | undefined, dirs: AgentDirectories): Promise<AgentDefinition[]> {
	const byName = new Map<string, AgentDefinition>();
	for (const agent of builtinAgents()) byName.set(agent.name, agent);
	if (fs) {
		for (const dir of dirs.user) for (const agent of await loadDir(fs, dir, "user")) byName.set(agent.name, agent);
		for (const dir of dirs.project)
			for (const agent of await loadDir(fs, dir, "project")) byName.set(agent.name, agent);
	}
	return [...byName.values()];
}
