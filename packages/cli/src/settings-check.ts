// What a settings.json says that tau does not use (P126): readSettings skips a value of the wrong type
// and the project layer skips the user's own keys, both without a word. Opening a session and /reload
// say them. Keys tau does not know are left alone (they may be an extension's); permissions, hooks and
// statusLine report their own.
import { join } from "node:path";
import { FALLBACK_REASONS } from "@yophon/tau-providers";
import { readSettingsObject, settingsParseError } from "./settings.ts";

interface Check {
	ok(value: unknown): boolean;
	/** "must be …" */
	want: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const bool: Check = { ok: (value) => typeof value === "boolean", want: "true or false" };
const text: Check = {
	ok: (value) => typeof value === "string" && value.trim() !== "",
	want: "a text that is not empty",
};
const texts: Check = { ok: (value) => Array.isArray(value) && value.every(text.ok), want: "a list of texts" };
const whole = (min: number, max = Number.MAX_SAFE_INTEGER): Check => ({
	ok: (value) => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max,
	want: max === Number.MAX_SAFE_INTEGER ? `a whole number of at least ${min}` : `a whole number from ${min} to ${max}`,
});
const oneOf = (...values: readonly string[]): Check => ({
	ok: (value) => typeof value === "string" && values.includes(value),
	want: `one of ${values.join(", ")}`,
});

type Checks = { [key: string]: Check | Checks };

const CHECKS: Checks = {
	shellPath: text,
	shellCommandPrefix: text,
	defaultTools: texts,
	compaction: { enabled: bool, reserveTokens: whole(0), keepRecentTokens: whole(0), model: text },
	branchSummary: { reserveTokens: whole(0), skipPrompt: bool },
	retry: { enabled: bool, maxRetries: whole(0), baseDelayMs: whole(1), maxAgentDelayMs: whole(0) },
	steeringMode: oneOf("all", "one-at-a-time"),
	followUpMode: oneOf("all", "one-at-a-time"),
	treeFilterMode: oneOf("default", "no-tools", "user-only", "labeled-only", "all"),
	externalEditor: text,
	sessionDir: text,
	extensions: texts,
	skills: texts,
	prompts: texts,
	enableSkillCommands: bool,
	continueOnMaxTokens: bool,
	loopDetection: bool,
	checkpoints: bool,
	fallbackModels: texts,
	fallback: {
		enabled: bool,
		on: {
			ok: (value) =>
				Array.isArray(value) && value.every((reason) => (FALLBACK_REASONS as readonly unknown[]).includes(reason)),
			want: `a list of ${FALLBACK_REASONS.join(", ")}`,
		},
	},
	images: { autoResize: bool, blockImages: bool },
	codemode: { mode: oneOf("on", "only"), inlineBudget: whole(0) },
	defaultProvider: text,
	defaultModel: text,
	defaultThinkingLevel: oneOf("none", "off", "minimal", "low", "medium", "high", "xhigh", "max"),
	webSearch: { provider: oneOf("brave", "tavily", "exa", "searxng"), apiKey: text, baseUrl: text },
	shell: { envAllow: texts },
	maxTurnsPerPrompt: whole(1),
	tui: {
		mode: oneOf("fullscreen", "inline"),
		notify: oneOf("auto", "off"),
		title: bool,
		showReasoning: bool,
		doubleEscapeAction: oneOf("tree", "fork", "none"),
	},
	session: { autoTitle: bool, dirtyRepoGuard: bool },
	askUser: { wait: bool },
	worktree: { baseRef: oneOf("fresh", "head"), symlinkDirectories: texts },
	daemon: { autoStart: bool, shutdownGraceSeconds: whole(0, 300), remote: { listen: text } },
	httpProxy: text,
	httpIdleTimeoutMs: {
		ok: (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
		want: "a number of at least 0",
	},
	audit: { details: oneOf("summary", "none") },
};

/** Top-level keys of the file that only the user's own settings set (settings.ts USER_ONLY_KEYS, as written). */
const USER_ONLY: readonly string[] = [
	"httpProxy",
	"httpIdleTimeoutMs",
	"defaultProvider",
	"defaultModel",
	"defaultThinkingLevel",
	"webSearch",
	"shell",
	"audit",
	"tui",
	"worktree",
	"daemon",
];

function checkKeys(raw: Record<string, unknown>, checks: Checks, prefix: string, problems: string[]): void {
	for (const [key, check] of Object.entries(checks)) {
		const value = raw[key];
		if (value === undefined) continue;
		const name = `${prefix}${key}`;
		if (typeof (check as Check).ok === "function") {
			if (!(check as Check).ok(value)) problems.push(`${name} must be ${(check as Check).want} (ignored)`);
		} else if (isObject(value)) checkKeys(value, check as Checks, `${name}.`, problems);
		else problems.push(`${name} must be an object (ignored)`);
	}
}

/** The problems of the settings files in force, each naming its file. */
export function settingsDiagnostics(options: { home: string; cwd: string; projectTrusted: boolean }): string[] {
	const user = join(options.home, ".tau", "settings.json");
	const project = join(options.cwd, ".tau", "settings.json");
	const said: string[] = [];
	for (const path of options.projectTrusted && project !== user ? [user, project] : [user]) {
		const broken = settingsParseError(path);
		if (broken !== undefined) {
			said.push(`${path}: not valid JSON (${broken}); none of its settings are in force`);
			continue;
		}
		const raw = readSettingsObject(path);
		const problems: string[] = [];
		if (path === project && path !== user) {
			for (const key of USER_ONLY) {
				if (raw[key] === undefined) continue;
				problems.push(`${key} is read from ~/.tau/settings.json only (ignored here)`);
				delete raw[key];
			}
		}
		checkKeys(raw, CHECKS, "", problems);
		said.push(...problems.map((problem) => `${path}: ${problem}`));
	}
	return said;
}
