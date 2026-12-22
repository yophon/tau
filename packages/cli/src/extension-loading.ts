// Loading extensions and the system prompt's sources (P50: split out of main.ts): the global,
// trusted-project, settings and -e extensions with their load report, extension flags (pi -e,
// -ne), --system-prompt / --append-system-prompt and SYSTEM.md, and the default system prompt.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Assembly, createAssembly, loadPlan } from "@yophon/tau-assembly";
import type { UiCapability, UiHostApi } from "@yophon/tau-host-ext";
import { importExtensionFiles, listExtensionFiles, loadExtensionsFromDir } from "@yophon/tau-host-node";
import type { Extension, ExtensionRegistry, InlineExtension } from "@yophon/tau-kernel";
import type { PermissionVoter } from "@yophon/tau-permissions";
import type { McpServerSpec } from "@yophon/tau-protocol";
import { type BuiltinsOptions, type CliBuiltins, createBuiltins, toolLine } from "./builtins.ts";
import { closeExtensions } from "./close-extensions.ts";
import { type HookRunner, loadHookConfig } from "./hooks.ts";
import { createHooksExtension } from "./hooks-extension.ts";
import type { LspHost } from "./lsp.ts";
import { isProjectTrusted, presentGatedResources } from "./project-trust.ts";
import { stdioServer } from "./secrets.ts";
import { readSettings } from "./settings.ts";
import { settingsDiagnostics } from "./settings-check.ts";
import { type CliExtension, createUiHost, uiOf } from "./ui-host.ts";
import { CLI_VERSION, dim, userHome } from "./util.ts";

/** Extension flag values, and the other words: messages to send (pi `pi [options] [messages...]`, P36c). */
export function resolveExtensionFlags(
	registry: ExtensionRegistry,
	extras: string[],
): { values: Record<string, boolean | string>; messages: string[] } {
	const values: Record<string, boolean | string> = {};
	const messages: string[] = [];
	for (let i = 0; i < extras.length; i++) {
		const token = extras[i];
		if (!token.startsWith("--")) {
			messages.push(token);
			continue;
		}
		const equals = token.indexOf("=", 2);
		const name = token.slice(2, equals === -1 ? undefined : equals);
		const flag = uiOf(registry).flags.get(name);
		if (!flag) {
			throw new Error(`Unknown option: ${token}`);
		}
		if (flag.type === "boolean") {
			if (equals !== -1) {
				const inline = token.slice(equals + 1).toLowerCase();
				if (inline !== "" && inline !== "true") {
					throw new Error(`Boolean option ${token} does not accept a value other than true`);
				}
			}
			values[name] = true;
		} else {
			const value = equals === -1 ? extras[++i] : token.slice(equals + 1);
			if (value === undefined || value.startsWith("--")) {
				throw new Error(`Missing value for ${token}`);
			}
			values[name] = value;
		}
	}
	return { values, messages };
}

/** The registry plus the trust decision for the project's gated resources (backs ctx.isProjectTrusted). */
export interface LoadedExtensions {
	registry: ExtensionRegistry;
	projectTrusted: boolean;
	/** P46: the language servers of this load, which follow the session when it moves. */
	lsp?: LspHost;
	/** P101: this load's built-ins; the agents built on the registry attach to them. */
	builtins: CliBuiltins;
}

/** P99: the host's appends per registry, one after another (the registry itself does not queue them, P95). */
const appending = new WeakMap<object, Promise<unknown>>();

/**
 * P99: add extensions to a registry the host loads, after the host's earlier appends to it have
 * finished (the trust decision's project extensions, MCP, language servers, hooks, the workspace's
 * own). Host code only: a setup that awaited this on its own registry would wait for itself.
 */
export function appendExtensions<H extends object>(
	registry: ExtensionRegistry<H>,
	extensions: Parameters<ExtensionRegistry<H>["add"]>[0],
): ReturnType<ExtensionRegistry<H>["add"]> {
	const run = (appending.get(registry) ?? Promise.resolve()).then(() => registry.add(extensions));
	appending.set(
		registry,
		run.then(
			() => undefined,
			() => undefined,
		),
	);
	return run;
}

/**
 * P99: the CLI's own extensions must load (the audit, the standard ones, the built-ins, the host's,
 * language servers, hooks, permissions): without them the session would run unaudited or unguarded.
 * A failure throws; the user's and the project's extensions are optional and only reported.
 */
export function requireLoaded(errors: readonly { extension: string; error: Error }[], what: string): void {
	if (errors.length === 0) return;
	const list = errors.map(({ extension, error }) => `${extension}: ${error.message}`).join("; ");
	throw new Error(`${what} failed to load (${list})`);
}

/** P41b (pi -e, -ne): extensions named on the command line, and whether the discovered and configured ones stay out. */
export const extensionFlags: { paths: string[]; none: boolean } = { paths: [], none: false };

/** pi resolvePromptInput: the text of an existing file, else the value itself. */
export function promptInput(value: string): string {
	try {
		if (existsSync(value) && statSync(value).isFile()) return readFileSync(value, "utf8").replace(/^\uFEFF/, "");
	} catch {
		// Not a readable file: the value is the text.
	}
	return value;
}

/**
 * The system prompt's replacement and additions (P41b, pi): --system-prompt, else SYSTEM.md
 * (a trusted project's .tau/, else ~/.tau/); --append-system-prompt, else APPEND_SYSTEM.md the
 * same way. A trusted project's file wins over the user's; the two are not combined.
 */
export function systemPromptSources(
	cwd: string,
	home: string,
	projectTrusted: boolean,
	flags: { system?: string; append?: string[] },
): { system?: string; append: string[] } {
	const file = (name: string): string | undefined => {
		const project = join(cwd, ".tau", name);
		if (projectTrusted && existsSync(project)) return project;
		const user = join(home, ".tau", name);
		return existsSync(user) ? user : undefined;
	};
	const systemSource = flags.system ?? file("SYSTEM.md");
	const appendSources = flags.append && flags.append.length > 0 ? flags.append : [file("APPEND_SYSTEM.md")];
	return {
		...(systemSource !== undefined ? { system: promptInput(systemSource) } : {}),
		append: appendSources
			.filter((source): source is string => source !== undefined)
			.map(promptInput)
			.filter((text) => text.trim() !== ""),
	};
}

/** settings.json extensions (P40c, pi): extension files and directories; a missing one is reported and skipped. */
async function loadSettingsExtensions(
	paths: readonly string[],
	report: (text: string) => void,
): Promise<InlineExtension[]> {
	const loaded: InlineExtension[] = [];
	for (const path of paths) {
		if (!existsSync(path)) {
			report(`Extension path not found: ${path}`);
			continue;
		}
		loaded.push(
			...(statSync(path).isDirectory() ? await loadExtensionsFromDir(path) : await importExtensionFiles([path])),
		);
	}
	return loaded;
}

/** P60: an MCP server a client brought for its session (an editor's; the protocol's McpServerSpec). */
export type ClientMcpServer = McpServerSpec;

export async function loadExtensionRegistry(
	cwd: string,
	ui: UiCapability | undefined,
	hostExtensions: readonly CliExtension[] = [],
	mcp = true,
	audit?: Extension,
	hooks?: HookRunner,
	/** P45: offer catalog language servers (the TUI, as Claude Code offers them in the terminal). */
	recommendLsp = false,
	/** P60: a client's MCP servers for the session (an editor's); they win over configured ones of the same name. */
	extraMcp: readonly ClientMcpServer[] = [],
	/**
	 * P80 (D80): this load's standard extensions (@yophon/tau-assembly) — compaction, provider events,
	 * /tree — registered right after the audit; its subagent children build from the agent the workspace
	 * builds with it. The workspace adds its last() once the permissions are known.
	 */
	assembly: Assembly = createAssembly(),
	hookVoter?: PermissionVoter,
	/** P46: how this workspace's isolated subagents get their worktrees. */
	isolate?: BuiltinsOptions["isolate"],
	/** P126: where what loading has to say goes. */
	report: (text: string) => void = (text) => console.error(dim(text)),
): Promise<LoadedExtensions> {
	// Built-ins first (tool prompt, tool_search, codemode, P24e), then the host's, then the user's extensions.
	// P101: this load's own, read for the untrusted directory until the trust decision below.
	const builtins = createBuiltins({
		cwd,
		projectTrusted: false,
		home: userHome(),
		createAgent: assembly.createChildAgent,
		...(isolate ? { isolate } : {}),
	});
	// P41b (pi): -ne keeps out the discovered and configured extensions; -e paths load either way.
	const discovered = !extensionFlags.none;
	const userSettingsExtensions = discovered
		? (readSettings(join(userHome(), ".tau", "settings.json")).extensions ?? [])
		: [];
	// The user's extension files are imported before anything loads (their modules' top-level code runs now).
	const userExtensions = [
		...(discovered ? await loadExtensionsFromDir(join(userHome(), ".tau", "extensions")) : []),
		...(await loadSettingsExtensions(userSettingsExtensions, report)),
		...(await loadSettingsExtensions(extensionFlags.paths, report)),
	];
	// P71: the CLI's interface extension points (shortcuts, widgets, renderers, flags, user_bash…).
	// Audit sees even blocked calls. Project code is only imported after the trust decision below.
	const registry = await loadPlan<UiHostApi>(
		[
			...(audit ? [{ id: "cli:audit", extension: audit }] : []),
			...assembly.firstPlan(),
			...builtins.extensions.map((extension, i) => ({ id: `cli:builtin:${i}`, extension })),
			...hostExtensions.map((extension, i) => ({ id: `cli:host:${i}`, extension })),
		],
		createUiHost().points,
	);
	// A failing notification handler (an unreachable MCP server in session_start, a
	// buggy turn_end) is reported and skipped instead of taking the CLI down (HF-12).
	registry.setErrorSink(({ event, error }) => {
		process.stderr.write(`[extension error in ${event}] ${error.message}\n`);
	});
	// P99: a load that fails part-way (a required extension, the trust question, the MCP config)
	// releases what it loaded so far; the caller keeps the registry it had (a /reload's old one).
	try {
		return await loadRest(
			registry,
			builtins,
			userExtensions,
			cwd,
			ui,
			mcp,
			hooks,
			recommendLsp,
			extraMcp,
			report,
			hookVoter,
		);
	} catch (error) {
		await closeExtensions(registry).catch(() => undefined);
		throw error;
	}
}

/** The rest of loadExtensionRegistry, after the required first batch: every append waits for the one before. */
async function loadRest(
	registry: ExtensionRegistry<UiHostApi>,
	builtins: CliBuiltins,
	userExtensions: InlineExtension[],
	cwd: string,
	ui: UiCapability | undefined,
	mcp: boolean,
	hooks: HookRunner | undefined,
	recommendLsp: boolean,
	extraMcp: readonly ClientMcpServer[],
	report: (text: string) => void,
	hookVoter?: PermissionVoter,
): Promise<LoadedExtensions> {
	const discovered = !extensionFlags.none;
	// Optional: a user extension that fails is rolled back, reported and skipped (pi).
	if (userExtensions.length > 0) await appendExtensions(registry, userExtensions);
	const extensionsDir = join(cwd, ".tau", "extensions");
	// List first, decide trust, and only then import: importing runs the modules' top-level
	// code, so an untrusted directory must never get that far (cd into a repo ≠ run its code).
	const projectFiles = discovered ? await listExtensionFiles(extensionsDir) : [];
	// Any gated resource asks for the decision, not only extensions (P23c): project
	// settings, skills and prompts are read only from a trusted directory.
	const present = presentGatedResources(cwd).filter(
		(relative) => relative !== ".tau/extensions" || projectFiles.length > 0,
	);
	let projectTrusted = false;
	if (present.length > 0) {
		projectTrusted = await isProjectTrusted(registry, cwd, ui, present);
		if (projectTrusted) {
			// Optional, after the trust decision and in order: project files, then the project's settings list.
			if (projectFiles.length > 0) await appendExtensions(registry, await importExtensionFiles(projectFiles));
			// P40c: the project's settings.json extensions, resolved against its .tau directory.
			const listed = discovered ? (readSettings(join(cwd, ".tau", "settings.json")).extensions ?? []) : [];
			if (listed.length > 0) await appendExtensions(registry, await loadSettingsExtensions(listed, report));
		} else {
			if (projectFiles.length > 0) {
				report(`Skipped ${projectFiles.length} project extension(s): directory not trusted.`);
			}
			const ignored = present.filter((relative) => relative !== ".tau/extensions");
			if (ignored.length > 0) report(`Ignored ${ignored.join(", ")}: directory not trusted.`);
		}
	}
	// P126: values of the wrong type and keys a project cannot set, once the trust is known.
	for (const problem of settingsDiagnostics({ home: userHome(), cwd, projectTrusted })) report(`settings: ${problem}`);
	// Project codemode settings count only for a trusted directory.
	builtins.configure({ cwd, projectTrusted, home: userHome() });
	// Connectors (P32b): MCP servers from ~/.tau/mcp.json and, when trusted, the project's.
	if (mcp) {
		const { loadMcpConfig, mcpProtocolNegotiation, withOAuth } = await import("./mcp-config.ts");
		const loadedMcp = loadMcpConfig({
			home: userHome(),
			cwd,
			projectTrusted,
			envAllow: readSettings(join(userHome(), ".tau", "settings.json")).shellEnvAllow ?? [],
		});
		for (const diagnostic of loadedMcp.diagnostics) report(`mcp: ${diagnostic}`);
		// P60: an editor's servers (stdio ones from the environment without secrets, as ACP did, P32b).
		const brought = extraMcp.map((server) => (server.command ? stdioServer(server) : server));
		const names = new Set(brought.map((server) => server.name));
		// P121: a stdio server starts in the workspace's directory unless it names its own (a relative one is
		// under it): the process's, which it inherited before, is some other place in a shared process.
		const inWorkspace = <T extends { command?: string; cwd?: string }>(server: T): T =>
			server.command ? { ...server, cwd: server.cwd === undefined ? cwd : resolve(cwd, server.cwd) } : server;
		const servers = [
			...brought,
			...withOAuth(loadedMcp.servers, userHome()).filter((server) => !names.has(server.name)),
		].map(inWorkspace);
		if (servers.length > 0) {
			const { createMcpExtension } = await import("@yophon/tau-ext-mcp");
			const { createElicitHandler } = await import("./mcp-elicit.ts");
			const { openUrl } = await import("./open-url.ts");
			// Optional: a configuration that cannot load is reported, the session goes on without it.
			await appendExtensions(registry, [
				createMcpExtension({
					servers,
					// P43 (pi): the working directory as the root, resource tools, images to the model;
					// P44 (Claude Code): elicitation, prompt commands, `@` resources; P47 (Claude Code):
					// servers are asked for MCP 2026-07-28 first.
					cwd,
					elicit: createElicitHandler(hooks, openUrl),
					protocolNegotiation: mcpProtocolNegotiation(process.env, (message) => report(`mcp: ${message}`)),
				}),
			]);
		}
	}
	// Language servers (P45, Claude Code): ~/.tau/lsp.json and, when trusted, the project's.
	const { createLspHost } = await import("./lsp.ts");
	const lsp = createLspHost({
		home: userHome(),
		cwd,
		projectTrusted,
		clientVersion: CLI_VERSION,
		envAllow: readSettings(join(userHome(), ".tau", "settings.json")).shellEnvAllow ?? [],
		recommend: recommendLsp,
	});
	for (const error of lsp.errors) report(`lsp: ${error}`);
	requireLoaded((await appendExtensions(registry, [lsp.extension])).errors, "The language server extension");
	// User hooks (P35): ~/.tau/settings.json and, when trusted, the project's.
	if (hooks) {
		hooks.configure(loadHookConfig({ home: userHome(), cwd, projectTrusted }));
		for (const diagnostic of hooks.diagnostics) report(`hooks: ${diagnostic}`);
		requireLoaded(
			(await appendExtensions(registry, [createHooksExtension(hooks, { voter: hookVoter })])).errors,
			"The hooks extension",
		);
	}
	reportExtensionLoad(registry, report);
	return { registry, projectTrusted, lsp, builtins };
}

/**
 * Extensions that failed to load were rolled back and skipped (pi); say which and
 * why, and name same-name registrations that lost to an earlier one (P23c).
 */
function reportExtensionLoad(registry: ExtensionRegistry, report: (text: string) => void): void {
	for (const { extension, error } of registry.loadErrors) {
		report(`[extension failed to load, skipped] ${extension}: ${error.message}`);
	}
	for (const warning of registry.warnings) report(`[extension conflict] ${warning}`);
}

export function defaultSystemPrompt(
	cwd: string,
	toolNames: readonly string[],
	extraDirs: readonly string[] = [],
): string {
	// Name the tools actually loaded: read-only mode has no write/edit, and a prompt
	// promising them invites calls that can only fail (HF-16). The built-in tool
	// prompt keeps this line equal to the declared tools at each run (P24e).
	return [
		"You are tau, a coding agent running in a terminal.",
		`Working directory: ${cwd}`,
		...(extraDirs.length > 0 ? [`Additional working directories: ${extraDirs.join(", ")}`] : []),
		toolLine(toolNames),
		"Be direct and concise. Answer questions before making changes.",
	].join("\n");
}
