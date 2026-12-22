// Slash commands (P78, D78): the command table, running a command and the prompt it asks for, the
// command_prompt event, and handling text like typed input (pi sendUserMessage's
// expandPromptTemplates). The kernel held all of it from P8 (registerCommand), P43 (a sent
// `/command`) and P44 (name suffixes, command_prompt) until P77b; the code, the validation and the
// suffix rules moved here as they were. The four dispatches the CLI had (the kernel's
// runSentCommand, headless, the REPL, the hub) are one runCommand; each host keeps parsing what is
// typed its own way, mixed with its built-ins (P78 spec, out of scope).
//
// Types and functions only, no event names by key (technical debt #42): a package that registers
// commands without depending on a host (ext-memory, ext-resources, …) imports the types from
// `@yophon/tau-host-ext/commands` and calls `registerCommand?.(…)`.
import {
	type ExtensionContext,
	type SubscribedHandler,
	type ExtensionRegistryHandle,
	type ImageContent,
	TauError,
	toError,
	type UserContent,
} from "@yophon/tau-kernel";
import type {} from "./ui.ts";

/** A command's output: text to show, or a prompt to send (P44: with images, e.g. an MCP prompt's). */
export type RegisteredCommandResult = string | { action: "prompt"; text: string; images?: ImageContent[] } | undefined;

/** One argument completion (pi AutocompleteItem): `value` replaces the text after "/name ". */
export interface CommandCompletion {
	value: string;
	label: string;
	description?: string;
}

/** Host-invocable command (e.g. "/checkpoint" in a REPL). */
export interface RegisteredCommand {
	name: string;
	/**
	 * What the user types after "/": the name, or `name:N` when several extensions
	 * register the same name (pi: every one of them gets its occurrence suffix).
	 */
	invocationName?: string;
	description: string;
	/** P41: left out of command lists (menus, /help) but still run when typed (pi enableSkillCommands: false). */
	hidden?: boolean;
	/** Where the command comes from, for hooks (P44): "skill", "prompt" (a template), "mcp"; absent = an extension's own. */
	source?: string;
	handler: (args: string, ctx: ExtensionContext) => Promise<RegisteredCommandResult> | RegisteredCommandResult;
	/** Completions for the text typed after "/name " (pi); null or [] = none. */
	getArgumentCompletions?: (argumentPrefix: string) => CommandCompletion[] | null | Promise<CommandCompletion[] | null>;
}

/**
 * Fired by hosts before a command the user typed sends the prompt it expands to (P44,
 * tau; Claude Code's UserPromptExpansion hook): skills, prompt templates, MCP prompts.
 * A result with `cancel` drops the prompt; `reason` says why.
 */
export interface CommandPromptEvent {
	type: "command_prompt";
	/** The command's name as typed, without "/". */
	command: string;
	args: string;
	/** "skill" | "prompt" | "mcp" | "extension": where the command comes from. */
	source: string;
	/** The prompt it expands to. */
	text: string;
}

export type CommandPromptEventResult = { cancel?: boolean; reason?: string } | undefined;

/** The user content a command's prompt sends: its text, followed by its images. */
export function commandPromptContent(output: { text: string; images?: ImageContent[] }): UserContent {
	return output.images && output.images.length > 0
		? [{ type: "text", text: output.text }, ...output.images]
		: output.text;
}

/** The command members of a host's api (P78: were the kernel's registerCommand/getCommands, and sendUserMessage's expandPromptTemplates). */
export interface CommandHostApi {
	/** Register a slash command. The same extension registering a name again replaces it; another extension's gets `name:N` (P44). */
	registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "invocationName">): void;
	/** Slash commands registered in this session (pi getCommands; `source` is the registering extension). */
	getCommands(): { name: string; description: string; source: string }[];
	/**
	 * Handle text like typed input (pi sendUserMessage's expandPromptTemplates, P43): when it names a
	 * registered command, run it and return true — the prompt it returns is sent with the text's
	 * images and `deliverAs`, text it returns goes to ctx.ui.notify(text, "info"), a failure is
	 * reported as "send_user_message". False when it names none (or no agent is attached): the caller
	 * sends it as a message.
	 */
	runCommandText(content: UserContent, options?: { deliverAs?: "steer" | "followUp" }): boolean;
}

/** What running a command came to: hosts show `text`, send `content`, say `blocked`. */
export type CommandOutcome =
	| { kind: "unknown" }
	| { kind: "output"; text: string }
	| { kind: "prompt"; content: UserContent }
	| { kind: "blocked"; reason?: string }
	| { kind: "done" };

export interface RunCommandOptions {
	/** Typed by the user: command_prompt handlers may stop the prompt it returns (P44); a sent command skips them. */
	typed?: boolean;
	/** Join the prompt it returns, after its own (a sent message's images). */
	images?: ImageContent[];
	/** Called once the handler returned, before command_prompt (the CLI flushes the writes it made). */
	afterHandler?: () => void | Promise<void>;
}

/** The commands of one host (one registry). */
export interface CommandTable {
	readonly commands: ReadonlyMap<string, RegisteredCommand>;
	/** The maps registrations fill; the host clears them before replaying the live registrations (P95). */
	readonly maps: Map<string, unknown>[];
	/**
	 * The api members one extension gets. P95: a registration is handed to `register` as a replay
	 * (it fills the maps); the host publishes it with the extension and replays the live ones in
	 * order when one goes, so suffixes come out as if the unloaded extension never registered.
	 */
	api(extension: string, register: (replay: () => void) => void): CommandHostApi;
	runCommand(name: string, args: string, ctx: ExtensionContext, options?: RunCommandOptions): Promise<CommandOutcome>;
}

type CommandPromptHandler = SubscribedHandler<CommandPromptEvent, CommandPromptEventResult>;

/** The command_prompt channel as the table needs it (looked up by name by the host, #42). */
export interface CommandPromptChannel {
	handlers(): readonly CommandPromptHandler[];
	guarded<R>(run: () => R | Promise<R>): Promise<R | undefined>;
}

/** A host's command table; `registry` and `channel` are read when used (the registry attaches later). */
export function createCommandTable(
	registry: () => ExtensionRegistryHandle | undefined,
	channel: () => CommandPromptChannel | undefined,
): CommandTable {
	const commands = new Map<string, RegisteredCommand>();
	const commandOwners = new Map<string, string>();
	const commandOccurrences = new Map<string, number>();

	/** Register a command; duplicates get pi's occurrence suffixes (`name:1`, `name:2`, …). */
	const addCommand = (name: string, options: Omit<RegisteredCommand, "name" | "invocationName">, owner: string) => {
		// The same extension registering a name again replaces its command (pi keeps commands
		// per extension); only another extension's command of that name gets a suffix (P44).
		for (const [invocationName, command] of commands) {
			if (command.name === name && commandOwners.get(invocationName) === owner) {
				commands.set(invocationName, { name, ...options, invocationName });
				return;
			}
		}
		const occurrences = (commandOccurrences.get(name) ?? 0) + 1;
		commandOccurrences.set(name, occurrences);
		if (occurrences === 2) {
			// The first registration was plain `name`; it becomes `name:1` now that there are two.
			const first = commands.get(name);
			if (first) {
				commands.delete(name);
				commands.set(`${name}:1`, { ...first, invocationName: `${name}:1` });
				commandOwners.set(`${name}:1`, commandOwners.get(name) ?? owner);
				commandOwners.delete(name);
			}
		}
		let invocationName = occurrences > 1 ? `${name}:${occurrences}` : name;
		for (let suffix = occurrences; commands.has(invocationName); suffix++) invocationName = `${name}:${suffix + 1}`;
		commands.set(invocationName, { name, ...options, invocationName });
		commandOwners.set(invocationName, owner);
	};

	/** command_prompt (P44): a cancel from any handler drops the prompt. */
	const runCommandPrompt = async (
		event: Omit<CommandPromptEvent, "type">,
		ctx: ExtensionContext,
	): Promise<{ cancel: boolean; reason?: string }> => {
		const prompts = channel();
		for (const handler of prompts?.handlers() ?? []) {
			const result = await prompts?.guarded(() => handler({ type: "command_prompt", ...event }, ctx));
			if (result?.cancel) return { cancel: true, ...(result.reason ? { reason: result.reason } : {}) };
		}
		return { cancel: false };
	};

	const runCommand = async (
		name: string,
		args: string,
		ctx: ExtensionContext,
		options?: RunCommandOptions,
	): Promise<CommandOutcome> => {
		const command = commands.get(name);
		if (!command) return { kind: "unknown" };
		const output = await command.handler(args, ctx);
		await options?.afterHandler?.();
		if (typeof output === "string") return { kind: "output", text: output };
		if (output?.action !== "prompt") return { kind: "done" };
		if (options?.typed) {
			// P44: UserPromptExpansion hooks may stop the prompt the command expands to.
			const expansion = await runCommandPrompt(
				{ command: name, args, source: command.source ?? "extension", text: output.text },
				ctx,
			);
			if (expansion.cancel) return { kind: "blocked", ...(expansion.reason ? { reason: expansion.reason } : {}) };
		}
		const images = [...(output.images ?? []), ...(options?.images ?? [])];
		return { kind: "prompt", content: commandPromptContent({ text: output.text, images }) };
	};

	/** The command a text names, with its arguments (P43: the kernel's commandOf). */
	const commandOf = (content: UserContent): { name: string; args: string } | undefined => {
		const text =
			typeof content === "string"
				? content
				: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		if (!text.startsWith("/")) return undefined;
		const space = text.search(/\s/);
		const name = (space === -1 ? text : text.slice(0, space)).slice(1);
		return commands.has(name) ? { name, args: space === -1 ? "" : text.slice(space + 1).trim() } : undefined;
	};

	return {
		commands,
		maps: [commands, commandOwners, commandOccurrences],
		runCommand,
		api(extension, register) {
			return {
				registerCommand: (commandName, options) => {
					if (typeof commandName !== "string" || commandName === "") {
						throw new TauError(
							"invalid_extension",
							`Command registered by extension "${extension}" must have a non-empty string name. Use api.registerCommand("name", { description, handler }).`,
						);
					}
					if (typeof options?.handler !== "function") {
						throw new TauError(
							"invalid_extension",
							`Command "/${commandName}" registered by extension "${extension}" must define handler().`,
						);
					}
					register(() => addCommand(commandName, options, extension));
				},
				getCommands: () =>
					[...commands.values()].map((command) => ({
						name: command.invocationName ?? command.name,
						description: command.description,
						source: commandOwners.get(command.invocationName ?? command.name) ?? "extension",
					})),
				runCommandText: (content, options) => {
					const handle = registry();
					const contextOf = handle?.hostAction("extensionContext");
					const found = commandOf(content);
					if (!handle || !contextOf || !found) return false;
					// Run at once, even mid-run (P43); the prompt it returns is sent the usual way.
					void (async () => {
						try {
							const ctx = contextOf();
							const images = typeof content === "string" ? [] : content.filter((part) => part.type === "image");
							const outcome = await runCommand(found.name, found.args, ctx, { images });
							// The host shows its text (P77b's commandOutput, the kernel's ui.notify before).
							if (outcome.kind === "output") ctx.ui?.notify(outcome.text, "info");
							else if (outcome.kind === "prompt") {
								const deliverAs = options?.deliverAs;
								handle.hostAction("sendUserMessage")?.(outcome.content, deliverAs ? { deliverAs } : undefined);
							}
						} catch (error) {
							handle.reportError("send_user_message", toError(error).message);
						}
					})();
					return true;
				},
			};
		},
	};
}
