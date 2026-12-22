/**
 * Permission modes and the default policy (P15; P66: out of the kernel). Since P75 the
 * kernel has no permission concept at all: the policy shapes (types.ts) and the approval
 * step (extension.ts, createToolPermissions) live here too, and an agent without them
 * allows everything. This file is the stance: modes, the mode × risk matrix, permission
 * rules, protected paths, dangerous commands, accept-edits and ci.
 * Concept shapes follow yo-agent's PolicyEngine/assessRisk, rewritten pure-ES (D20).
 *
 * The static rules reduce accidents; they do not defend against a malicious
 * model or user. Defense in depth comes from the mode ladder, not from
 * pattern exhaustiveness.
 */

import { patchTargets } from "@yophon/tau-tools";
import { canonicalPath, deniesWholeTool, matchPermissionRules, type PermissionRules } from "./permission-rules.ts";
import type { PolicyAction, PolicyDecision, RiskLevel, ToolPolicy, ToolPolicyCall } from "./types.ts";

/** How much the host trusts the agent. createDefaultPolicy starts in supervised. */
export type PermissionMode = "read-only" | "supervised" | "ci" | "accept-edits" | "autonomous" | "bypass";

/**
 * Modes from strictest to most permissive. ci allows what accept-edits does but never asks, so it sits
 * between supervised and accept-edits: a ci parent keeps an accept-edits child from asking (P53c).
 */
const MODE_ORDER: readonly PermissionMode[] = ["read-only", "supervised", "ci", "accept-edits", "autonomous", "bypass"];

/** The stricter of two permission modes (a subagent never outranks its parent). */
export function stricterMode(a: PermissionMode, b: PermissionMode | undefined): PermissionMode {
	if (b === undefined) return a;
	return MODE_ORDER.indexOf(b) < MODE_ORDER.indexOf(a) ? b : a;
}

/**
 * mode × risk → action. read-only denies everything non-read, supervised asks
 * for medium and high, autonomous asks only for high, bypass allows all.
 * accept-edits is supervised here; the default policy additionally allows file
 * edits inside the working directory in it (P26d, yo-agent / Claude Code). ci (P53c,
 * yo-agent's unattended mode) is accept-edits with a denial where that asks.
 */
export function resolvePolicyAction(mode: PermissionMode, risk: RiskLevel): PolicyAction {
	const action = matrixAction(mode, risk);
	return mode === "ci" && action === "ask" ? "deny" : action;
}

/**
 * The matrix as the policy decides with it: ci asks here, and deniesAsks turns that into a denial
 * after the votes, so a trusted "allow" vote still counts and the denial says ci never asks.
 */
function matrixAction(mode: PermissionMode, risk: RiskLevel): PolicyAction {
	switch (mode) {
		case "bypass":
			return "allow";
		case "read-only":
			return risk === "low" ? "allow" : "deny";
		case "supervised":
		case "ci":
		case "accept-edits":
			return risk === "low" ? "allow" : "ask";
		case "autonomous":
			return risk === "high" ? "ask" : "allow";
	}
}

/**
 * Built-in protected paths. Entries are segment sequences matched anywhere in
 * the target path ("~/" is stripped); a trailing "*" prefix-matches a segment.
 * ".env*" therefore hits ".env", ".env.local", and "config/.env.prod".
 */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
	".git",
	".ssh",
	".env*",
	"~/.tau/trust.json",
	"~/.tau/permissions.json",
	// Permission rules live here (P37a): the model may not quietly widen its own permissions.
	".tau/settings.json",
	".tau/settings.local.json",
];

interface DangerousPattern {
	pattern: RegExp;
	label: string;
}

const DEFAULT_DANGEROUS_PATTERNS: readonly DangerousPattern[] = [
	{
		pattern: /\brm\s+(?:[^|;&>]*\s)?-(?:[a-z]*[rf][a-z]*|-recursive|-force|-no-preserve-root)\b/i,
		label: "rm with recursive/force flags",
	},
	{ pattern: /\bsudo\b/, label: "sudo" },
	{
		pattern: /\bch(?:mod|own)\b[^|;&]*\s(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)\b[^|;&]*\s\/(?:\s|$)/,
		label: "recursive chmod/chown on /",
	},
	{
		pattern: /\b(?:curl|wget)\b[^|;&]*\|\s*(?:sudo\s+)?(?:ba|z|da|fi)?sh\b/i,
		label: "pipes a downloaded script into a shell",
	},
	{ pattern: /\bgit\s+push\b[^|;&]*(?:--force\b(?!-)|\s-f\b)/, label: "git push --force" },
	{
		pattern: /(?:>\s*|\bdd\b[^|;&]*\bof=)\/dev\/(?!null\b|stdout\b|stderr\b|tty\b|zero\b)\w/i,
		label: "writes to a raw device",
	},
	{ pattern: /\bmkfs\b/i, label: "mkfs" },
	{
		pattern: /:\(\)\s*\{\s*:\s*\|\s*:|(\w+)\s*\(\)\s*\{[^}]*\b\1\s*\|\s*\1\b/,
		label: "fork bomb",
	},
	// Windows: the Node host routes native commands to cmd.exe, so these run for real there.
	{ pattern: /\b(?:rd|rmdir)\b[^|&\r\n]*\s\/s\b/i, label: "recursive directory removal (rd /s)" },
	{ pattern: /\b(?:del|erase)\b[^|&\r\n]*\s\/[sqf]\b/i, label: "recursive/forced delete (del /s, /q, /f)" },
	{ pattern: /\bformat(?:\.com)?\s+[a-z]:/i, label: "format drive" },
	{ pattern: /\bdiskpart\b/i, label: "diskpart" },
	{ pattern: /\breg(?:\.exe)?\s+delete\b/i, label: "registry delete" },
	{
		pattern: /\b(?:Remove-Item|ri)\b[^|;\r\n]*\s-(?:Recurse|Force|r|fo)\b/i,
		label: "PowerShell Remove-Item -Recurse/-Force",
	},
];

/** Argument keys probed for target paths on write/edit-shaped calls (content fields are deliberately excluded). */
const PATH_PROBE_KEYS = ["path", "file_path", "file", "filename", "dest", "target"] as const;

/** Argument keys probed for the command text on bash-shaped calls. */
const COMMAND_PROBE_KEYS = ["command", "cmd", "script"] as const;

const READ_TOOLS = new Set(["read", "listDir", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit", "apply_patch"]);
/** Tools accept-edits allows without asking (inside the working directory, off protected paths). */
const ACCEPT_EDITS_TOOLS = new Set(["write", "edit", "apply_patch", "memory_write"]);

/**
 * Whether a target path stays inside `cwd`: relative without escaping, or absolute
 * under it. Paths are compared in canonical form (P37a): `.`/`..` folded, and on
 * Windows the Git Bash, WSL and Cygwin spellings (`/d/…`, `/mnt/d/…`,
 * `/cygdrive/d/…`) read as the drive path, case-insensitively.
 */
export function isInsideCwd(path: string, cwd: string | undefined): boolean {
	const target = path.replace(/\\/g, "/");
	const absolute = target.startsWith("/") || /^[A-Za-z]:/.test(target);
	if (!absolute && !cwd) {
		let depth = 0;
		for (const segment of target.split("/")) {
			if (segment === "..") depth--;
			else if (segment !== "" && segment !== ".") depth++;
			if (depth < 0) return false;
		}
		return true;
	}
	if (!cwd) return false;
	const base = canonicalPath(cwd, undefined);
	const resolved = canonicalPath(path, cwd);
	return resolved === base || resolved.startsWith(base === "/" ? "/" : `${base}/`);
}

/** Inside the working directory or one of the additional working directories (P37a). */
function isInsideWorkingDirectories(path: string, cwd: string | undefined, extra: readonly string[]): boolean {
	if (isInsideCwd(path, cwd)) return true;
	return extra.some((dir) => {
		const base = canonicalPath(dir, cwd);
		const resolved = canonicalPath(path, cwd);
		return resolved === base || resolved.startsWith(`${base}/`);
	});
}
/** Shell tools: medium, high when the command matches a dangerous pattern (P40b: powershell like bash). */
const BASH_TOOLS = new Set(["bash", "powershell"]);

/** Lower-cased segments with `.` and `..` folded (P37a: `.tau/x/../settings.json` is the protected file it writes). */
function pathSegments(path: string): string[] {
	const out: string[] = [];
	for (const segment of path.replace(/\\/g, "/").toLowerCase().split("/")) {
		if (segment === "" || segment === "." || segment === "~") continue;
		if (segment === "..") {
			// Above the start of a relative path: keep it, so an escape is not mistaken for a protected entry.
			if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
			else out.push(segment);
			continue;
		}
		out.push(segment);
	}
	return out;
}

function segmentMatches(pattern: string, segment: string): boolean {
	if (pattern.endsWith("*")) return segment.startsWith(pattern.slice(0, -1));
	return segment === pattern;
}

function pathHitsEntry(segments: string[], entrySegments: string[]): boolean {
	if (entrySegments.length === 0) return false;
	outer: for (let start = 0; start + entrySegments.length <= segments.length; start++) {
		for (let offset = 0; offset < entrySegments.length; offset++) {
			if (!segmentMatches(entrySegments[offset], segments[start + offset])) continue outer;
		}
		return true;
	}
	return false;
}

/** The files an edit-shaped call writes: apply_patch names them in its patch (P55a), the others in path arguments. */
function editTargets(call: Pick<ToolPolicyCall, "toolName" | "args">): string[] {
	return call.toolName === "apply_patch" ? patchTargets(call.args.input) : probeStrings(call.args, PATH_PROBE_KEYS);
}

function probeStrings(args: Record<string, unknown>, keys: readonly string[]): string[] {
	const found: string[] = [];
	for (const key of keys) {
		const value = args[key];
		if (typeof value === "string" && value !== "") found.push(value);
	}
	return found;
}

export interface DefaultPolicyOptions {
	/** The mode to start in (P66: the mode lives here, not on the Agent); default supervised. */
	mode?: PermissionMode;
	/** Appended to DEFAULT_PROTECTED_PATHS. */
	protectedPaths?: string[];
	/** Appended to the built-in dangerous bash patterns. */
	dangerousPatterns?: RegExp[];
	/** Permission rules (P37a), read on every assess so edited settings apply from the next call. */
	rules?: () => PermissionRules;
	/** Extra roots that count as inside the working directory for accept-edits (P37a). */
	workingDirectories?: () => readonly string[];
	/** The home directory "~/" in rules resolves to. */
	home?: string;
	/** Called after every decision (the CLI's audit records rule allows and denies here, P32c). */
	onDecision?(call: ToolPolicyCall, decision: PolicyDecision): void;
}

/** The default policy: a ToolPolicy that holds its mode (P66: was Agent.permissionMode). */
export interface PermissionPolicy extends ToolPolicy {
	/**
	 * Decides one call in the current mode, or in `mode` when given (a one-off
	 * assessment for tests and risk lookups; the current mode does not change).
	 */
	assess(call: ToolPolicyCall, mode?: PermissionMode): PolicyDecision;
	/** The mode now. */
	mode(): PermissionMode;
	/** Applies from the next tool call (TUI /mode, Shift+Tab, ACP, the hub). */
	setMode(mode: PermissionMode): void;
	/** ci: every call that would ask is denied instead, with this reason. */
	deniesAsks(): string | undefined;
	/**
	 * A spawned child's policy: the same rules and options, in the stricter of this
	 * mode and `mode`, fixed now — a later setMode here does not reach a running child
	 * (P26b: spawning a child is never a policy escape hatch).
	 */
	forChild(mode?: PermissionMode): PermissionPolicy;
}

/** Whether `policy` has modes: createDefaultPolicy's, or a host's own object with the same members (one wrapping it). */
export function isPermissionPolicy(policy: ToolPolicy): policy is PermissionPolicy {
	const members = policy as Partial<Record<keyof PermissionPolicy, unknown>>;
	return (["mode", "setMode", "deniesAsks", "forChild"] as const).every((name) => typeof members[name] === "function");
}

/**
 * The policy for a child an agent definition puts in `mode` (ext-subagents): the
 * parent's own forChild when it is a permission policy; otherwise the stricter
 * decision of the parent's policy and a default policy in that mode, so a foreign
 * policy keeps its say and the mode still holds. Without a mode a foreign policy's
 * child is its forChild(), or the policy itself.
 */
export function childPolicy(parent: ToolPolicy, mode?: PermissionMode): ToolPolicy {
	if (isPermissionPolicy(parent)) return parent.forChild(mode);
	const parentChild = parent.forChild?.() ?? parent;
	if (mode === undefined) return parentChild;
	const inMode = createDefaultPolicy({ mode });
	const weight: Record<PolicyAction, number> = { allow: 0, ask: 1, deny: 2 };
	return {
		assess(call) {
			const a = parentChild.assess(call);
			const b = inMode.assess(call);
			return weight[b.action] > weight[a.action] ? b : a;
		},
		deniesTool: (toolName) => parentChild.deniesTool?.(toolName) ?? false,
		deniesAsks: () => parentChild.deniesAsks?.() ?? inMode.deniesAsks(),
	};
}

/**
 * The default static policy: read tools are low; write/edit are medium unless
 * the target hits a protected path (high); bash is medium unless the command
 * matches a dangerous pattern (high); unknown tools take their declared risk,
 * defaulting to medium. Options append to (never replace) the built-in lists.
 *
 * Permission rules (P37a, Claude Code) come first: deny denies and ask asks in
 * every mode; allow allows in supervised, accept-edits and autonomous (dangerous
 * commands included), except writes to protected paths, and does not lift
 * read-only. Without a matching rule the mode × risk matrix decides.
 */
export function createDefaultPolicy(options?: DefaultPolicyOptions): PermissionPolicy {
	const protectedEntries = [...DEFAULT_PROTECTED_PATHS, ...(options?.protectedPaths ?? [])].map((entry) => ({
		entry,
		segments: pathSegments(entry),
	}));
	const dangerousPatterns: readonly DangerousPattern[] = [
		...DEFAULT_DANGEROUS_PATTERNS,
		...(options?.dangerousPatterns ?? []).map((pattern) => ({ pattern, label: "custom dangerous pattern" })),
	];

	const classify = (call: ToolPolicyCall): { risk: RiskLevel; reason?: string; protectedPath?: string } => {
		if (READ_TOOLS.has(call.toolName)) return { risk: "low" };
		if (WRITE_TOOLS.has(call.toolName)) {
			for (const target of editTargets(call)) {
				const segments = pathSegments(target);
				for (const { entry, segments: entrySegments } of protectedEntries) {
					if (pathHitsEntry(segments, entrySegments)) {
						return {
							risk: "high",
							reason: `"${target}" touches protected path "${entry}"`,
							protectedPath: entry,
						};
					}
				}
			}
			return { risk: "medium" };
		}
		if (BASH_TOOLS.has(call.toolName)) {
			for (const command of probeStrings(call.args, COMMAND_PROBE_KEYS)) {
				for (const { pattern, label } of dangerousPatterns) {
					if (pattern.test(command)) return { risk: "high", reason: `command matches: ${label}` };
				}
			}
			return { risk: "medium" };
		}
		return { risk: call.declaredRisk ?? "medium" };
	};

	const workingDirectories = (): readonly string[] => options?.workingDirectories?.() ?? [];

	const decide = (call: ToolPolicyCall, mode: PermissionMode): PolicyDecision => {
		const { risk, reason, protectedPath } = classify(call);
		const base: Pick<PolicyDecision, "risk" | "protectedPath" | "riskText"> = {
			risk,
			...(protectedPath ? { protectedPath } : {}),
			riskText: `${risk}-risk tool call in ${mode} mode`,
		};
		const rules = options?.rules?.();
		const match = rules
			? matchPermissionRules(rules, { toolName: call.toolName, args: call.args, cwd: call.cwd, home: options?.home })
			: undefined;
		if (match) {
			const rule = {
				kind: match.kind,
				text: match.rule.text,
				...(match.rule.source ? { source: match.rule.source } : {}),
			};
			const from = match.rule.source ? ` in ${match.rule.source}` : "";
			if (match.kind === "deny") return { ...base, action: "deny", reason: `${rule.text} (deny rule${from})`, rule };
			if (match.kind === "ask") return { ...base, action: "ask", reason: `${rule.text} (ask rule${from})`, rule };
			// allow: no say in read-only (still read-only) or bypass (allows anyway); never over protected paths.
			if (mode !== "read-only" && mode !== "bypass" && !protectedPath) {
				return { ...base, action: "allow", reason: reason ?? `${rule.text} (allow rule${from})`, rule };
			}
		}
		if ((mode === "accept-edits" || mode === "ci") && risk !== "high" && ACCEPT_EDITS_TOOLS.has(call.toolName)) {
			const targets = editTargets(call);
			const extra = workingDirectories();
			if (targets.every((target) => isInsideWorkingDirectories(target, call.cwd, extra))) {
				return { ...base, action: "allow", reason };
			}
			return { ...base, action: "ask", reason: reason ?? "edit outside the working directory" };
		}
		return { ...base, action: matrixAction(mode, risk), reason };
	};

	const build = (start: PermissionMode): PermissionPolicy => {
		let current = start;
		const policy: PermissionPolicy = {
			assess(call, mode) {
				const decision = decide(call, mode ?? current);
				options?.onDecision?.(call, decision);
				return decision;
			},
			deniesTool(toolName) {
				const rules = options?.rules?.();
				return rules ? deniesWholeTool(rules, toolName) : false;
			},
			mode: () => current,
			setMode(mode) {
				current = mode;
			},
			deniesAsks: () => (current === "ci" ? "ci mode never asks" : undefined),
			forChild: (mode) => build(stricterMode(current, mode)),
		};
		return policy;
	};
	return build(options?.mode ?? "supervised");
}
