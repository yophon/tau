// Project trust (P50: split out of main.ts, like pi's cli/project-trust.ts). Project resources
// are arbitrary code, so they load only from a directory the user trusted; the record pins a
// digest of what was reviewed, and changed content asks again (P15, D20).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import type { UiCapability } from "@yophon/tau-host-ext";
import { digestDirectory, listExtensionFiles } from "@yophon/tau-host-node";
import type { ExtensionRegistry } from "@yophon/tau-kernel";
import { localSettingsIsRepoFile } from "./permissions.ts";
import { uiOf } from "./ui-host.ts";
import { dim, userHome } from "./util.ts";

// ---------------------------------------------------------------------------
// Project trust gate: project extensions are arbitrary code, so loading them
// from an untrusted directory would be remote code execution by `cd`. Since
// P15 a trusted record also pins a content digest of the extensions directory;
// changed content re-triggers the question (a trust decision covers what was
// reviewed, not whatever lands there later).
// ---------------------------------------------------------------------------

/** Legacy entries were plain booleans (no digest); they are upgraded on first load. */
export type TrustEntry = boolean | { trusted: boolean; digest?: string };

export interface TrustStore {
	trusted: Record<string, TrustEntry>;
}

function trustStorePath(): string {
	return join(userHome(), ".tau", "trust.json");
}

/**
 * Decisions this process holds but trust.json does not: a denial at the startup question (Claude Code:
 * only "trust" is remembered, the next start asks again), and every decision while trust.json exists
 * but cannot be read (P121: rewriting it would erase every other record). Each holds while the file's
 * record for the directory is still the one it was made over (`over`), so /trust from another process
 * (the TUI of a resident server) takes over.
 */
const sessionTrust = new Map<string, { entry: TrustEntry; over: string }>();
let unreadableReported = false;

function holdInProcess(cwd: string, entry: TrustEntry, fileRecord: TrustEntry | undefined): void {
	sessionTrust.set(cwd, { entry, over: JSON.stringify(fileRecord ?? null) });
}

/** The decision in force for a directory: this process's own, unless trust.json's record changed since. */
function decisionFor(cwd: string, fileRecord: TrustEntry | undefined): TrustEntry | undefined {
	const held = sessionTrust.get(cwd);
	return held && held.over === JSON.stringify(fileRecord ?? null) ? held.entry : fileRecord;
}

/** trust.json as written; `error` when the file exists but is not a JSON object with a `trusted` object. */
function loadTrustFile(): { store: TrustStore; error?: string } {
	let text: string;
	try {
		text = readFileSync(trustStorePath(), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { store: { trusted: {} } };
		return { store: { trusted: {} }, error: error instanceof Error ? error.message : String(error) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch (error) {
		return { store: { trusted: {} }, error: error instanceof Error ? error.message : String(error) };
	}
	const isObject = (value: unknown): value is Record<string, unknown> =>
		typeof value === "object" && value !== null && !Array.isArray(value);
	if (!isObject(parsed)) return { store: { trusted: {} }, error: "not a JSON object" };
	if (parsed.trusted !== undefined && !isObject(parsed.trusted)) {
		return { store: { trusted: {} }, error: '"trusted" is not an object' };
	}
	return { store: { trusted: (parsed.trusted ?? {}) as Record<string, TrustEntry> } };
}

/** The decisions in force: trust.json, with this process's own on top. */
export function readTrustStore(): TrustStore {
	const trusted = { ...loadTrustFile().store.trusted };
	for (const cwd of sessionTrust.keys()) {
		const entry = decisionFor(cwd, trusted[cwd]);
		if (entry !== undefined) trusted[cwd] = entry;
	}
	return { trusted };
}

/**
 * Save one directory's decision in trust.json, keeping the other records. When the file exists but
 * cannot be read it is left as it is: the decision holds until this process ends, and a warning says so once.
 */
/** Saves the decision; when trust.json cannot be read, holds it in this process and returns why it was not saved. */
function recordTrust(cwd: string, entry: TrustEntry): string | undefined {
	const path = trustStorePath();
	const { store, error } = loadTrustFile();
	if (error !== undefined) {
		holdInProcess(cwd, entry, undefined);
		const why = `${path} could not be read (${error}): trust decisions hold until tau exits and are not saved (the resident server does not know them). Fix or delete the file to save them.`;
		if (!unreadableReported) {
			unreadableReported = true;
			console.error(why);
		}
		return why;
	}
	sessionTrust.delete(cwd);
	store.trusted[cwd] = entry;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(store, null, "\t")}\n`, "utf8");
	return undefined;
}

/**
 * Project-local resources that load only from a trusted directory (P23c, pi): code,
 * settings that pick endpoints or credentials, and skills/prompts that reach the
 * system prompt.
 */
const GATED_PROJECT_RESOURCES = [
	".tau/extensions",
	".tau/settings.json",
	// P37a: the project's MCP servers were read only when trusted but never asked about.
	".tau/mcp.json",
	// P45: language servers are programs the project would start.
	".tau/lsp.json",
	".tau/skills",
	".tau/prompts",
	// P126: agent definitions were read only when trusted but never asked about.
	".tau/agents",
	".pi/skills",
	".pi/prompts",
	".pi/agents",
	// P41 (pi): the Agent Skills directory and the system prompt files.
	".agents/skills",
	".tau/SYSTEM.md",
	".tau/APPEND_SYSTEM.md",
] as const;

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
export function projectAgentsSkillDirs(cwd: string, home: string): string[] {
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

export function presentGatedResources(cwd: string): string[] {
	const present: string[] = GATED_PROJECT_RESOURCES.filter((relative) => existsSync(join(cwd, relative)));
	// P41a (pi hasTrustRequiringProjectResources): .agents/skills in a parent directory counts too; P126: those that load.
	for (const skills of projectAgentsSkillDirs(cwd, userHome())) {
		if (dirname(dirname(skills)) !== resolve(cwd) && existsSync(skills)) {
			present.push(relative(cwd, skills).replaceAll("\\", "/"));
		}
	}
	// The local permissions file counts when the repository supplies it (git tracks it, P37a).
	if (localSettingsIsRepoFile(cwd)) present.push(".tau/settings.local.json");
	return present;
}

/**
 * Content digest of the gated resources (D20-5: a change asks again). A project
 * with only .tau/extensions keeps the pre-P23 digest of that directory, so
 * existing trust records stay valid.
 */
async function digestProjectResources(cwd: string, present: readonly string[]): Promise<string | undefined> {
	if (present.length === 1 && present[0] === ".tau/extensions") return digestDirectory(join(cwd, ".tau/extensions"));
	const hash = createHash("sha256");
	for (const relative of present) {
		const path = join(cwd, relative);
		const digest = statSync(path).isDirectory()
			? await digestDirectory(path)
			: createHash("sha256").update(readFileSync(path)).digest("hex");
		hash.update(`${relative}\0${digest ?? ""}\n`);
	}
	return hash.digest("hex");
}

export async function isProjectTrusted(
	registry: ExtensionRegistry,
	cwd: string,
	ui: UiCapability | undefined,
	present: readonly string[],
): Promise<boolean> {
	const digest = await digestProjectResources(cwd, present);
	const fileRecord = loadTrustFile().store.trusted[cwd];
	const recorded = decisionFor(cwd, fileRecord);
	if (recorded !== undefined) {
		const entry = typeof recorded === "boolean" ? { trusted: recorded } : recorded;
		// A denial needs no integrity check — nothing was loaded, nothing changes that.
		if (!entry.trusted) return false;
		if (entry.digest === undefined) {
			// Pre-P15 record: backfill the digest without re-asking, once.
			recordTrust(cwd, { trusted: true, digest });
			console.log(dim("Recorded a content digest for this project's extensions (older trust entry had none)."));
			return true;
		}
		if (entry.digest === digest) return true;
		console.log(dim("Project resources changed since they were last trusted — confirming again."));
	}

	// Global (always-trusted) extensions may decide via the project_trust event.
	const decision = await uiOf(registry).runProjectTrust(cwd, { ui, messages: [] });
	if (decision.trusted !== "undecided") {
		const trusted = decision.trusted === "yes";
		if (decision.remember) recordTrust(cwd, { trusted, digest });
		return trusted;
	}

	if (!ui) return false; // headless + no valid record = reject
	const approved = await ui.confirm(
		"Trust this directory and load its project resources?",
		`${cwd}\n${present.join(", ")}`,
	);
	// Only "trust" is remembered (Claude Code). A "no", or a client that cannot answer (an ACP client
	// without forms, stdin closed), holds until this process ends; the next start asks again.
	if (approved) recordTrust(cwd, { trusted: true, digest });
	else holdInProcess(cwd, { trusted: false, digest }, fileRecord);
	return approved;
}

/**
 * Record a trust decision for the project's current resources (the TUI's /trust), a denial too;
 * applies from the next start or /reload. `unsaved` says why it was not written to trust.json.
 */
export async function saveProjectTrust(
	cwd: string,
	trusted: boolean,
): Promise<{ present: string[]; unsaved?: string }> {
	const projectFiles = await listExtensionFiles(join(cwd, ".tau", "extensions"));
	const present = presentGatedResources(cwd).filter(
		(relative) => relative !== ".tau/extensions" || projectFiles.length > 0,
	);
	const unsaved = recordTrust(cwd, { trusted, digest: await digestProjectResources(cwd, present) });
	return unsaved === undefined ? { present } : { present, unsaved };
}
