// The extension points of a host with a user interface (P71, D71): keyboard shortcuts, message,
// entry and tool renderers, markdown transformers, widgets, header and footer items, diagnostics,
// command-line flags, input completion, and the host's events user_bash, ui_prompt_start,
// ui_prompt_end and project_trust. They used to live in the kernel's ExtensionRegistry
// (extensions.ts, P8–P44); the kernel only stored them for the CLI's terminal UI. The code,
// validation and conflict rules moved here as they were. A host gives createUiHost().points to
// ExtensionRegistry.load; every extension's api then has UiHostApi's members.
//
// P77b (D77b): the dialogs too — UiCapability and the forms (ui.ts, ui-form.ts) moved here from the
// kernel, and an agent's extensions get `ctx.ui` through AgentOptions.hostContext (hostUiContext),
// with the prompts that wait for the user bracketed by ui_prompt_start/end (was decorateUi).
//
// P78 (D78): slash commands too (commands.ts) — the command table, running a command, command_prompt
// and handling text like typed input (runCommandText) moved here from the kernel; UiHost.runCommand
// is the one dispatch the hosts share.
//
// P79 (D79): thinking_level_select too — an interactive host's question before it changes the
// reasoning level (pi fires it from AgentSession, its product layer); the kernel registry's
// runThinkingLevelSelectBefore / notifyThinkingLevelSelected until P78, same event and rules.
//
// Pure ES (no host APIs): any host with an interface can use it; the CLI does.
import {
	type AgentMessage,
	type EventChannel,
	type ExtensionContext,
	type ExtensionRegistryHandle,
	type HostExtensionPoints,
	type SessionEntry,
	type TauAbortSignal,
	TauError,
	type ThinkingLevel,
	type ToolCall,
	type ToolResult,
	toError,
} from "@yophon/tau-kernel";
import {
	type CommandHostApi,
	type CommandOutcome,
	type CommandPromptEvent,
	type CommandPromptEventResult,
	createCommandTable,
	type RegisteredCommand,
	type RegisteredCommandResult,
	type RunCommandOptions,
} from "./commands.ts";
import { bracketDialogs, type UiCapability } from "./ui.ts";

export {
	type CommandCompletion,
	type CommandHostApi,
	type CommandOutcome,
	type CommandPromptEvent,
	type CommandPromptEventResult,
	commandPromptContent,
	type RegisteredCommand,
	type RegisteredCommandResult,
	type RunCommandOptions,
} from "./commands.ts";
export type { UiCapability, UiDialogOptions } from "./ui.ts";
export {
	askFormStepByStep,
	formErrors,
	formFieldError,
	formFieldTitle,
	formValueText,
	hasFormValue,
	initialFormValues,
	parseFormText,
	type UiForm,
	type UiFormField,
	type UiFormOption,
	type UiFormResult,
	type UiFormValue,
} from "./ui-form.ts";

declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		user_bash: { event: UserBashEvent; result: UserBashEventResult };
		ui_prompt_start: { event: UIPromptStartEvent; result: undefined };
		ui_prompt_end: { event: UIPromptEndEvent; result: undefined };
		project_trust: { event: ProjectTrustEvent; result: ProjectTrustEventResult };
		command_prompt: { event: CommandPromptEvent; result: CommandPromptEventResult };
		thinking_level_select: { event: ThinkingLevelSelectEvent; result: ThinkingLevelSelectEventResult };
	}
}

/** One completion (pi AutocompleteItem): `value` replaces the matched prefix. */
export interface AutocompleteItem {
	value: string;
	label: string;
	description?: string;
}

/** pi AutocompleteSuggestions: the items and the text before the cursor they match. */
export interface AutocompleteSuggestions {
	items: AutocompleteItem[];
	prefix: string;
}

/** pi AutocompleteProvider, over the input's lines and cursor. */
export interface AutocompleteProvider {
	/** Characters that should naturally trigger this provider at token boundaries. */
	triggerCharacters?: string[];
	getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		options: { signal: TauAbortSignal; force?: boolean },
	): Promise<AutocompleteSuggestions | null>;
	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number };
	shouldTriggerFileCompletion?(lines: string[], cursorLine: number, cursorCol: number): boolean;
}

/** Wraps the current provider with more behavior (pi). */
export type AutocompleteProviderFactory = (current: AutocompleteProvider) => AutocompleteProvider;

export interface RegisteredShortcut {
	name: string;
	key: string;
	description: string;
	handler: (ctx: ExtensionContext) => Promise<RegisteredCommandResult> | RegisteredCommandResult;
}

export interface ExtensionRenderComponent {
	render(width: number): string[];
	handleInput?(data: string): void;
	wantsKeyRelease?: boolean;
	invalidate(): void;
}

export type RegisteredMessageRenderResult =
	| string
	| { text: string; format?: "text" | "markdown" }
	| ExtensionRenderComponent
	| undefined;

export interface RegisteredMessageRenderer {
	name: string;
	description?: string;
	roles?: AgentMessage["role"][];
	customTypes?: string[];
	handler: (
		message: AgentMessage,
		ctx: ExtensionContext,
	) => Promise<RegisteredMessageRenderResult> | RegisteredMessageRenderResult;
}

export type RegisteredEntryRenderResult =
	| string
	| { label: string; description?: string }
	| ExtensionRenderComponent
	| undefined;

/**
 * Deviation from pi 1.2 (D9/D10): tau had entry and tool renderers before pi
 * (P8), with its own shape — a name plus entry/custom types or tool names and
 * phases, and a handler returning a string, `{ text, format }` or an
 * ExtensionRenderComponent. pi's registerEntryRenderer/registerToolRenderer take
 * a Theme and return pi-tui Components, which would tie the kernel to one TUI.
 * Same names, different shape; porting a pi renderer means rewriting its output.
 */
export interface RegisteredEntryRenderer {
	name: string;
	description?: string;
	entryTypes?: SessionEntry["type"][];
	customTypes?: string[];
	handler: (
		entry: SessionEntry,
		ctx: ExtensionContext,
	) => Promise<RegisteredEntryRenderResult> | RegisteredEntryRenderResult;
}

export type ToolRenderPhase = "start" | "update" | "result";

/** What a tool renderer gets. `durationMs` is how long tool.execute took, on the result phase (pi 1.1.0). */
export interface RegisteredToolRenderEvent {
	phase: ToolRenderPhase;
	toolCall: ToolCall;
	partialOutput?: string;
	stream?: "stdout" | "stderr";
	result?: ToolResult;
	liveOutput?: string;
	durationMs?: number;
}

export type RegisteredToolRenderResult =
	| string
	| { text: string; format?: "text" | "markdown" }
	| ExtensionRenderComponent
	| undefined;

export interface RegisteredToolRenderer {
	name: string;
	description?: string;
	toolNames?: string[];
	phases?: ToolRenderPhase[];
	handler: (
		event: RegisteredToolRenderEvent,
		ctx: ExtensionContext,
	) => Promise<RegisteredToolRenderResult> | RegisteredToolRenderResult;
}

export type WidgetPlacement = "above-editor" | "below-editor";

export type RegisteredWidgetRenderResult =
	| string
	| { text: string; format?: "text" | "markdown" }
	| ExtensionRenderComponent
	| undefined;

export interface RegisteredWidget {
	name: string;
	description?: string;
	placement?: WidgetPlacement;
	handler: (ctx: ExtensionContext) => Promise<RegisteredWidgetRenderResult> | RegisteredWidgetRenderResult;
	/** A click on the widget (tau, P35: full-screen TUI); hosts without a pointer never call it. */
	onClick?: (ctx: ExtensionContext) => void | Promise<void>;
}

export type RegisteredStatusItemResult = string | undefined;

export interface RegisteredStatusItem {
	name: string;
	description?: string;
	handler: (ctx: ExtensionContext) => Promise<RegisteredStatusItemResult> | RegisteredStatusItemResult;
}

export type RegisteredDiagnosticResult =
	| string
	| string[]
	| { label: string; value?: string | number | boolean; details?: string | string[] }
	| undefined;

export interface RegisteredDiagnostic {
	name: string;
	description?: string;
	handler: (ctx: ExtensionContext) => Promise<RegisteredDiagnosticResult> | RegisteredDiagnosticResult;
}

/** CLI flag declared by an extension; values are supplied by the host via setFlagValues. */
export interface RegisteredFlag {
	name: string;
	description?: string;
	type: "boolean" | "string";
	default?: boolean | string;
}

/** pi UIPromptKind; tau's selectMany counts as "select", its form as "input" (P78b; tau has no ui.custom). */
export type UIPromptKind = "select" | "confirm" | "input" | "editor" | "custom";

/** Fired when an extension starts waiting on a blocking UI prompt (P40d, pi). */
export interface UIPromptStartEvent {
	type: "ui_prompt_start";
	reason: "ui_prompt";
	kind: UIPromptKind;
	title?: string;
}

/** Fired when an extension is no longer waiting on a blocking UI prompt (P40d, pi). */
export interface UIPromptEndEvent {
	type: "ui_prompt_end";
	reason: "ui_prompt";
	kind: UIPromptKind;
	title?: string;
}

/** What a markdown transformer knows about the text (pi MarkdownTransformContext). */
export interface MarkdownTransformContext {
	messageType: "user" | "assistant" | "assistant-thinking";
	isStreaming: boolean;
	availableWidth: number;
}

/** A display-only change to message markdown before a host renders it (P40d, pi registerMarkdownTransformer). */
export type MarkdownTransformer = (markdown: string, context: MarkdownTransformContext) => string;

/** Fired by hosts to decide whether a project directory's extensions may be loaded. */
export interface ProjectTrustEvent {
	type: "project_trust";
	cwd: string;
}

export type ProjectTrustEventResult = { trusted: "yes" | "no" | "undecided"; remember?: boolean } | undefined;

/**
 * Fired by interactive hosts before running a user-entered bash command. tau's
 * own shape (P8, D28): `recordInContext` is pi's `!excludeFromContext`, and
 * results chain (cancel / rewrite) where pi stops at the first result.
 */
export interface UserBashEvent {
	type: "user_bash";
	command: string;
	recordInContext: boolean;
	/** Working directory the command runs in (pi). */
	cwd: string;
}

export type UserBashEventResult =
	| { cancel?: boolean; reason?: string; command?: string; recordInContext?: boolean }
	| undefined;

/** Fired when an interactive host changes the model thinking/reasoning effort override (P79: a kernel event until P78). */
export interface ThinkingLevelSelectEvent {
	type: "thinking_level_select";
	phase: "before" | "after";
	currentLevel?: ThinkingLevel;
	requestedLevel?: ThinkingLevel;
	selectedLevel?: ThinkingLevel;
}

export type ThinkingLevelSelectEventResult = { cancel?: boolean; reason?: string; level?: ThinkingLevel } | undefined;

/** What a host with a user interface adds to every extension's api (P71; moved from the kernel's ExtensionAPI; P78: + commands). */
export interface UiHostApi extends CommandHostApi {
	/** Register a TUI keyboard shortcut. Hosts that do not support shortcuts may ignore it. */
	registerShortcut(name: string, options: Omit<RegisteredShortcut, "name">): void;
	/** Register a custom TUI message renderer. Hosts that do not support renderers may ignore it. */
	registerMessageRenderer(name: string, options: Omit<RegisteredMessageRenderer, "name">): void;
	/**
	 * Change message markdown before a host renders it (P40d, pi): one per extension (a later call
	 * replaces it), applied in extension load order. Display only; the conversation is unchanged.
	 */
	registerMarkdownTransformer(transformer: MarkdownTransformer): void;
	/** Register a custom TUI session-entry renderer. Hosts that do not support renderers may ignore it. */
	registerEntryRenderer(name: string, options: Omit<RegisteredEntryRenderer, "name">): void;
	/** Register a custom TUI tool renderer. Hosts that do not support renderers may ignore it. */
	registerToolRenderer(name: string, options: Omit<RegisteredToolRenderer, "name">): void;
	/** Register a TUI widget. Hosts that do not support widgets may ignore it. */
	registerWidget(name: string, options: Omit<RegisteredWidget, "name">): void;
	/** Register a compact TUI header status segment. Hosts that do not support it may ignore it. */
	registerHeaderItem(name: string, options: Omit<RegisteredStatusItem, "name">): void;
	/** Register a compact TUI footer status segment. Hosts that do not support it may ignore it. */
	registerFooterItem(name: string, options: Omit<RegisteredStatusItem, "name">): void;
	/** Register a read-only diagnostic section. Hosts may surface it in startup diagnostics or help views. */
	registerDiagnostic(name: string, options: Omit<RegisteredDiagnostic, "name">): void;
	/** Declare a CLI flag. The host parses argv and supplies values via UiHost.setFlagValues. */
	registerFlag(name: string, options: Omit<RegisteredFlag, "name">): void;
	/** Read a flag value (host-supplied, falling back to the declared default). */
	getFlag(name: string): boolean | string | undefined;
}

/** The ctx.ui of a host with input completion (P71: moved from the kernel's UiCapability). */
export interface HostUi extends UiCapability {
	/** Stack more autocomplete behavior on top of the host's (pi ui.addAutocompleteProvider). Hosts without input completion omit it. */
	addAutocompleteProvider?(factory: AutocompleteProviderFactory): void;
}

/** The host events a UiHost defines and dispatches. */
export const UI_HOST_EVENTS = [
	"user_bash",
	"ui_prompt_start",
	"ui_prompt_end",
	"project_trust",
	"command_prompt",
	"thinking_level_select",
] as const;

/** A user_bash result is an object whose present fields have the right types. */
function isValidUserBashResult(value: unknown): value is NonNullable<UserBashEventResult> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const result = value as Record<string, unknown>;
	if (result.cancel !== undefined && typeof result.cancel !== "boolean") return false;
	if (result.reason !== undefined && typeof result.reason !== "string") return false;
	if (result.command !== undefined && typeof result.command !== "string") return false;
	if (result.recordInContext !== undefined && typeof result.recordInContext !== "boolean") return false;
	return true;
}

/** One host's extension points and what extensions registered there (one per registry). */
export interface UiHost {
	/** Give these to ExtensionRegistry.load({ host }). */
	readonly points: HostExtensionPoints<UiHostApi>;
	/** Slash commands by what is typed after "/" (P78: was the kernel registry's `commands`). */
	readonly commands: ReadonlyMap<string, RegisteredCommand>;
	/**
	 * Run a registered command (P78: the one dispatch the kernel's runSentCommand, headless, the REPL
	 * and the hub's runCommand each had). A `typed` one runs command_prompt handlers on the prompt it
	 * returns (P44: only what the user typed); `images` join that prompt. Its handler's errors are thrown.
	 */
	runCommand(name: string, args: string, ctx: ExtensionContext, options?: RunCommandOptions): Promise<CommandOutcome>;
	readonly shortcuts: ReadonlyMap<string, RegisteredShortcut>;
	readonly messageRenderers: ReadonlyMap<string, RegisteredMessageRenderer>;
	readonly entryRenderers: ReadonlyMap<string, RegisteredEntryRenderer>;
	readonly toolRenderers: ReadonlyMap<string, RegisteredToolRenderer>;
	readonly widgets: ReadonlyMap<string, RegisteredWidget>;
	readonly headerItems: ReadonlyMap<string, RegisteredStatusItem>;
	readonly footerItems: ReadonlyMap<string, RegisteredStatusItem>;
	readonly diagnostics: ReadonlyMap<string, RegisteredDiagnostic>;
	readonly flags: ReadonlyMap<string, RegisteredFlag>;
	/** The extensions' markdown transformers in load order (P40d, pi). */
	markdownTransformers(): MarkdownTransformer[];
	/** Supply parsed CLI flag values. Unknown names are ignored (the host validates). */
	setFlagValues(values: Record<string, boolean | string>): void;
	getFlag(name: string): boolean | string | undefined;
	/** Run user_bash handlers. Rewrites chain; cancel short-circuits; a failing handler cancels (fail closed). */
	runUserBash(
		event: Omit<UserBashEvent, "type">,
		ctx: ExtensionContext,
	): Promise<NonNullable<UserBashEventResult> & { command: string; recordInContext: boolean }>;
	/** Run project_trust handlers. The first decisive answer (yes/no) wins. */
	runProjectTrust(cwd: string, ctx: ExtensionContext): Promise<NonNullable<ProjectTrustEventResult>>;
	/**
	 * Run thinking_level_select before handlers (P79: was the kernel registry's). Rewrites chain;
	 * cancel short-circuits. A throwing handler fails the switch.
	 */
	runThinkingLevelSelectBefore(
		event: { currentLevel?: ThinkingLevel; requestedLevel?: ThinkingLevel },
		ctx: ExtensionContext,
	): Promise<NonNullable<ThinkingLevelSelectEventResult> & { level?: ThinkingLevel }>;
	/** thinking_level_select after the switch (P79: was the kernel registry's): every handler, in order. */
	notifyThinkingLevelSelected(
		event: { previousLevel?: ThinkingLevel; requestedLevel?: ThinkingLevel; selectedLevel?: ThinkingLevel },
		ctx: ExtensionContext,
	): Promise<void>;
}

const hosts = new WeakMap<object, UiHost>();

/** The UiHost serving a registry (the one whose points it was loaded with), if any. */
export function uiHostOf(registry: object): UiHost | undefined {
	return hosts.get(registry);
}

/** A fresh set of user interface extension points; give `points` to one ExtensionRegistry.load. */
export function createUiHost(): UiHost {
	const shortcuts = new Map<string, RegisteredShortcut>();
	const messageRenderers = new Map<string, RegisteredMessageRenderer>();
	const entryRenderers = new Map<string, RegisteredEntryRenderer>();
	const markdownTransformerMap = new Map<string, MarkdownTransformer>();
	const toolRenderers = new Map<string, RegisteredToolRenderer>();
	const widgets = new Map<string, RegisteredWidget>();
	const headerItems = new Map<string, RegisteredStatusItem>();
	const footerItems = new Map<string, RegisteredStatusItem>();
	const diagnostics = new Map<string, RegisteredDiagnostic>();
	const flags = new Map<string, RegisteredFlag>();
	const flagOwners = new Map<string, string>();
	const flagValues = new Map<string, boolean | string>();
	let registry: ExtensionRegistryHandle | undefined;
	const commandTable = createCommandTable(
		() => registry,
		() => registry?.channel("command_prompt"),
	);
	const maps: Map<string, unknown>[] = [
		...commandTable.maps,
		shortcuts,
		messageRenderers,
		entryRenderers,
		markdownTransformerMap,
		toolRenderers,
		widgets,
		headerItems,
		footerItems,
		diagnostics,
		flags,
		flagOwners,
	];
	/** P95: the published registrations in order; the maps are what replaying them gives. */
	const registrations: (() => void)[] = [];
	const replayAll = () => {
		for (const map of maps) map.clear();
		for (const replay of registrations) replay();
	};
	const channel = <K extends (typeof UI_HOST_EVENTS)[number]>(event: K): EventChannel<K> | undefined =>
		registry?.channel(event);
	const getFlag = (name: string): boolean | string | undefined => flagValues.get(name) ?? flags.get(name)?.default;

	const points: HostExtensionPoints<UiHostApi> = {
		events: UI_HOST_EVENTS,
		attach(attached) {
			if (registry && registry !== attached) {
				throw new TauError("invalid_extension", "A UiHost serves one registry; create another with createUiHost()");
			}
			registry = attached;
			hosts.set(attached, host);
		},
		api(name, staging) {
			// P95: each registration is published with this extension (a failed setup's never shows) and
			// taken out when it is unloaded: the maps are replayed from the live registrations in order,
			// so names, suffixes and first-wins flags come out as if it had never registered.
			const register = (replay: () => void, check?: () => void) =>
				staging.publish(() => {
					check?.();
					registrations.push(replay);
					replay();
					return () => {
						const index = registrations.indexOf(replay);
						if (index < 0) return;
						registrations.splice(index, 1);
						replayAll();
					};
				});
			return {
				...commandTable.api(name, register, (message) => staging.warn(message)),
				registerShortcut: (shortcutName, options) => {
					register(() => shortcuts.set(shortcutName, { name: shortcutName, ...options }));
				},
				registerMessageRenderer: (rendererName, options) => {
					register(() => messageRenderers.set(rendererName, { name: rendererName, ...options }));
				},
				registerEntryRenderer: (rendererName, options) => {
					register(() => entryRenderers.set(rendererName, { name: rendererName, ...options }));
				},
				registerMarkdownTransformer: (transformer) => {
					if (typeof transformer !== "function") {
						throw new TauError("invalid_extension", `registerMarkdownTransformer in "${name}" needs a function.`);
					}
					register(() => markdownTransformerMap.set(name, transformer));
				},
				registerToolRenderer: (rendererName, options) => {
					register(() => toolRenderers.set(rendererName, { name: rendererName, ...options }));
				},
				registerWidget: (widgetName, options) => {
					register(() => widgets.set(widgetName, { name: widgetName, ...options }));
				},
				registerHeaderItem: (itemName, options) => {
					register(() => headerItems.set(itemName, { name: itemName, ...options }));
				},
				registerFooterItem: (itemName, options) => {
					register(() => footerItems.set(itemName, { name: itemName, ...options }));
				},
				registerDiagnostic: (diagnosticName, options) => {
					register(() => diagnostics.set(diagnosticName, { name: diagnosticName, ...options }));
				},
				registerFlag: (flagName, options) => {
					if (options.default !== undefined && typeof options.default !== options.type) {
						throw new TauError(
							"invalid_extension",
							`Invalid default for flag "${flagName}": expected ${options.type}, got ${typeof options.default}`,
						);
					}
					// First registration wins; the conflict is reported when this one is published.
					register(
						() => {
							if (flagOwners.has(flagName)) return;
							flagOwners.set(flagName, name);
							flags.set(flagName, { name: flagName, ...options });
						},
						() => {
							const owner = flagOwners.get(flagName);
							if (owner !== undefined) staging.warn(`Flag "--${flagName}" conflicts with ${owner}`);
						},
					);
				},
				getFlag: (flagName) => getFlag(flagName),
			};
		},
	};

	decorators.set(points, (ui, ctx) => decorateUi(ui, ctx, channel));
	const host: UiHost = {
		points,
		commands: commandTable.commands,
		runCommand: commandTable.runCommand,
		shortcuts,
		messageRenderers,
		entryRenderers,
		toolRenderers,
		widgets,
		headerItems,
		footerItems,
		diagnostics,
		flags,
		markdownTransformers: () => [...markdownTransformerMap.values()],
		setFlagValues(values) {
			for (const [name, value] of Object.entries(values)) flagValues.set(name, value);
		},
		getFlag,
		async runUserBash(event, ctx) {
			const current: UserBashEvent = { type: "user_bash", ...event };
			const cancelled = (reason: string) => ({
				cancel: true,
				reason,
				command: current.command,
				recordInContext: current.recordInContext,
			});
			for (const handler of channel("user_bash")?.handlers() ?? []) {
				// Fail closed (pi 0.86.0): a throwing handler or a malformed result cancels the
				// command instead of letting it run unchecked.
				let result: unknown;
				try {
					result = await handler(current, ctx);
				} catch (error) {
					return cancelled(`user_bash handler failed: ${toError(error).message}`);
				}
				if (result === undefined || result === null) continue;
				if (!isValidUserBashResult(result)) return cancelled("user_bash handler returned an invalid result");
				if (result.cancel)
					return {
						cancel: true,
						reason: result.reason,
						command: current.command,
						recordInContext: current.recordInContext,
					};
				if (result.command !== undefined) current.command = result.command;
				if (result.recordInContext !== undefined) current.recordInContext = result.recordInContext;
			}
			return { command: current.command, recordInContext: current.recordInContext };
		},
		async runProjectTrust(cwd, ctx) {
			for (const handler of channel("project_trust")?.handlers() ?? []) {
				const result = await handler({ type: "project_trust", cwd }, ctx);
				if (result && result.trusted !== "undecided") return result;
			}
			return { trusted: "undecided" };
		},
		async runThinkingLevelSelectBefore(event, ctx) {
			const current: ThinkingLevelSelectEvent = {
				type: "thinking_level_select",
				phase: "before",
				currentLevel: event.currentLevel,
				requestedLevel: event.requestedLevel,
				selectedLevel: event.requestedLevel,
			};
			for (const handler of channel("thinking_level_select")?.handlers() ?? []) {
				const result = await handler(current, ctx);
				if (!result) continue;
				if (result.cancel) return { cancel: true, reason: result.reason, level: current.selectedLevel };
				if (result.level !== undefined) current.selectedLevel = result.level;
			}
			return { level: current.selectedLevel };
		},
		async notifyThinkingLevelSelected(event, ctx) {
			for (const handler of channel("thinking_level_select")?.handlers() ?? []) {
				await handler(
					{
						type: "thinking_level_select",
						phase: "after",
						currentLevel: event.previousLevel,
						requestedLevel: event.requestedLevel,
						selectedLevel: event.selectedLevel,
					},
					ctx,
				);
			}
		},
	};
	return host;
}

/** The ui_prompt_* channels a UiHost's registry defines, by the points it was loaded with. */
const decorators = new WeakMap<object, (ui: UiCapability, ctx: () => ExtensionContext) => UiCapability>();

/**
 * ctx.ui for extensions (P40d, pi): a prompt that waits for the user is bracketed by
 * ui_prompt_start and ui_prompt_end. Approvals do not go through it (pi: extension prompts only).
 * P71's HostExtensionPoints.decorateUi until P77b. P78b (debt #43): the wrapped ui keeps every
 * member of the host's, form bracketed too (bracketDialogs, ui.ts).
 */
function decorateUi(
	ui: UiCapability,
	ctx: () => ExtensionContext,
	channel: <K extends "ui_prompt_start" | "ui_prompt_end">(event: K) => EventChannel<K> | undefined,
): UiCapability {
	const start = channel("ui_prompt_start");
	const end = channel("ui_prompt_end");
	if (!start || !end || (start.handlers().length === 0 && end.handlers().length === 0)) return ui;
	const around = async <T>(kind: UIPromptKind, title: string, run: () => Promise<T>): Promise<T> => {
		const context = ctx();
		await start.notify({ type: "ui_prompt_start", reason: "ui_prompt", kind, title }, context);
		try {
			return await run();
		} finally {
			await end.notify({ type: "ui_prompt_end", reason: "ui_prompt", kind, title }, context);
		}
	};
	return bracketDialogs(ui, around);
}

/**
 * The AgentOptions.hostContext that hands an agent's extensions `ui` (P77b, D77b; was
 * AgentOptions.ui). With the UiHost of the agent's registry (uiHostOf), prompts that wait for the
 * user are bracketed by ui_prompt_start / ui_prompt_end (P40d; was HostExtensionPoints.decorateUi).
 * Without `ui` the members are empty: extensions see no ctx.ui, as when a host gave none.
 */
export function hostUiContext(
	ui: UiCapability | undefined,
	host?: UiHost,
): (ctx: () => ExtensionContext) => { ui?: UiCapability } {
	const decorate = host ? decorators.get(host.points) : undefined;
	return (ctx) => (ui ? { ui: decorate ? decorate(ui, ctx) : ui } : {});
}
