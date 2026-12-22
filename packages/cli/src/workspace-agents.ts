// What a workspace's agents are built with that needs nothing of the workspace itself (P121: split out of
// workspace.ts): the active tools from --tools and settings, the environment of the commands the model
// runs, and the compaction and fallback models resolved from settings.

import { join } from "node:path";
import type { SummaryModel } from "@yophon/tau-ext-compaction";
import type { FallbackRoute, RetryOptions } from "@yophon/tau-ext-retry";
import type { Agent } from "@yophon/tau-kernel";
import { CredentialStore, credentialsPath } from "./credentials.ts";
import { registerEnvSecrets, scrubEnv } from "./secrets.ts";
import { readSettings, type TauSettings } from "./settings.ts";
import { firstLine, userHome } from "./util.ts";
import type { WorkspaceContext } from "./workspace.ts";

/**
 * The tool list from settings' defaultTools and --tools (P40c, pi): a --tools list of only
 * +name/-name changes the settings' list; one with a plain name replaces it.
 */
export function toolSelection(
	settings: readonly string[] | undefined,
	flag: readonly string[] | undefined,
): string[] | undefined {
	if (flag === undefined || flag.length === 0) return settings ? [...settings] : undefined;
	if (settings === undefined) return [...flag];
	const modifiers = flag.every((entry) => entry.startsWith("+") || entry.startsWith("-"));
	return modifiers ? [...settings, ...flag] : [...flag];
}

/**
 * The active tool names for --tools/--no-tools (pi 0.84.2 semantics): plain names
 * (or "*") pick the built-in tools; "+name" adds and "-name" removes a tool.
 * Choosing built-ins never drops active extension tools implicitly — only "-name"
 * or --no-tools does. Inactive ones (tool_search, codemode) need "+name" (P24e).
 */
export function selectActiveTools(
	all: readonly { name: string; source: "builtin" | "extension" }[],
	active: readonly string[],
	spec: readonly string[] | undefined,
	noTools: boolean,
): string[] | undefined {
	if (noTools) return [];
	if (!spec || spec.length === 0) return undefined;
	const plain = spec.filter((entry) => !entry.startsWith("+") && !entry.startsWith("-"));
	const builtinsKept =
		plain.length === 0 || plain.includes("*")
			? new Set(all.filter((tool) => tool.source === "builtin").map((tool) => tool.name))
			: new Set(plain);
	const wasActive = new Set(active);
	const selected = new Set(
		all
			.filter((tool) => (tool.source === "extension" ? wasActive.has(tool.name) : builtinsKept.has(tool.name)))
			.map((tool) => tool.name),
	);
	for (const entry of spec) {
		if (entry.startsWith("+")) selected.add(entry.slice(1));
		else if (entry.startsWith("-")) selected.delete(entry.slice(1));
	}
	return [...selected];
}

/**
 * The session a shell tool's command runs in (P43): pi's PI_SESSION_ID, PI_SESSION_FILE,
 * PI_PROVIDER, PI_MODEL and PI_REASONING_LEVEL, named TAU_SESSION_* because TAU_PROVIDER and
 * TAU_MODEL already configure tau. Worked out when each command starts; an unset value
 * removes an inherited one (pi), as for a session that is not saved (no file).
 */
export function sessionEnvironment(agent: Agent | undefined): Record<string, string | undefined> {
	const session = agent?.extensionContext().sessionManager;
	const level = agent?.thinkingLevel;
	return {
		TAU_SESSION_ID: session?.getSessionId() || undefined,
		TAU_SESSION_FILE: session?.getSessionFile(),
		TAU_SESSION_PROVIDER: agent?.provider,
		TAU_SESSION_MODEL: agent?.model,
		// pi's word for no thinking.
		TAU_SESSION_REASONING_LEVEL: level === "none" ? "off" : level,
	};
}

/**
 * The environment for processes the model drives (P32b): secrets registered for masking
 * (secret-looking variables, the credential store), then scrubbed out.
 */
export function modelEnvironment(): Record<string, string> {
	registerEnvSecrets(process.env);
	try {
		new CredentialStore(credentialsPath(userHome())).registerAll();
	} catch {
		// A broken store is reported by tau credentials; the guard still masks what it knows.
	}
	return scrubEnv(process.env, readSettings(join(userHome(), ".tau", "settings.json")).shellEnvAllow);
}

/** compaction.model resolved to a summary model; a model that cannot be resolved is reported once and skipped. */
const reportedSummaryModels = new Set<string>();
export function summaryModelOption(
	context: WorkspaceContext,
	ref: string | undefined,
	report: (text: string) => void,
): { summaryModel?: SummaryModel } {
	if (ref === undefined || !context.resolveModel) return {};
	const resolved = context.resolveModel(ref);
	if ("error" in resolved) {
		if (!reportedSummaryModels.has(ref)) {
			reportedSummaryModels.add(ref);
			report(`settings: compaction.model "${ref}": ${resolved.error}; summaries use the current model.`);
		}
		return {};
	}
	const { label: _label, ...summaryModel } = resolved;
	return { summaryModel };
}

/** --fallback-model (wins) or settings' fallbackModels, with fallback.on and fallback.enabled (P54c). */
const reportedFallbackModels = new Set<string>();
export function fallbackOption(
	context: WorkspaceContext,
	settings: TauSettings,
	report: (text: string) => void,
): Pick<RetryOptions, "fallback"> {
	if (settings.fallback?.enabled === false || !context.resolveModel) return {};
	const refs = context.options.fallbackModels ?? settings.fallbackModels ?? [];
	const routes: FallbackRoute[] = [];
	for (const ref of refs) {
		const resolved = context.resolveModel(ref);
		if ("error" in resolved) {
			if (!reportedFallbackModels.has(ref)) {
				reportedFallbackModels.add(ref);
				report(`fallback model "${ref}": ${resolved.error}; skipped.`);
			}
			continue;
		}
		routes.push({ transport: resolved.transport, model: resolved.model, label: resolved.label });
	}
	if (routes.length === 0) return {};
	return {
		fallback: {
			routes,
			...(settings.fallback?.on ? { on: settings.fallback.on } : {}),
			onSwitch: (event) =>
				report(`Model fallback: ${event.from} → ${event.to} (${event.reason}): ${firstLine(event.message, 120)}`),
		},
	};
}
