// The host's dialogs (P77b, D77b): the contract extensions reach as ctx.ui. It was the kernel's
// UiCapability from P8 to P77a (extension-types.ts), moved here unchanged; the kernel has no idea of
// a user interface any more. A host hands it to extensions through AgentOptions.hostContext
// (hostUiContext in index.ts), so `ctx.ui?.confirm(…)` reads as before; this declaration merge gives
// ExtensionContext its `ui`, and its `isProjectTrusted` (P75 left it in the kernel, P77b moves it
// with the same mechanism). Pure ES. Exported alone as "@yophon/tau-host-ext/ui": a package that
// only reads ctx.ui imports these types without the extension points (index.ts).
//
// P78b (debt #43): bracketDialogs, what index.ts's decorateUi hands extensions when someone listens
// on ui_prompt_*. It used to rebuild the ui from a fixed list of six members, so form, HostUi's
// addAutocompleteProvider and the CLI's expectSignIn were dropped; it now keeps every member, as
// pi's wrapUIPromptContext does with a spread (runner.ts), but calls each with the host's ui as
// `this`, which a spread does not (methods on a class's prototype, private fields).
import type { TauAbortSignal } from "@yophon/tau-kernel";
import type { UiForm, UiFormResult } from "./ui-form.ts";

declare module "@yophon/tau-kernel" {
	interface ExtensionContext {
		/**
		 * The host's dialogs (P77b: supplied through AgentOptions.hostContext, see hostUiContext).
		 * Headless hosts omit it and extensions must degrade gracefully.
		 */
		ui?: UiCapability;
		/**
		 * Whether project-local resources are trusted (pi; P77b: supplied through
		 * AgentOptions.hostContext). Only an explicit host decision counts (D20-3): read project
		 * settings, skills or prompts only when this returns true.
		 */
		isProjectTrusted?: () => boolean;
	}
}

/** pi ExtensionUIDialogOptions: dismiss a dialog from code, or after `timeout` ms (it then resolves undefined). */
export interface UiDialogOptions {
	signal?: TauAbortSignal;
	timeout?: number;
}

/**
 * Optional UI capability a host may provide to extensions. Terminal hosts back
 * it with readline/TUI, web hosts with dialogs; headless hosts omit it and
 * extensions must degrade gracefully.
 */
export interface UiCapability {
	/** `dialog.signal` closes the question, which is then answered false. */
	confirm(title: string, message?: string, dialog?: UiDialogOptions): Promise<boolean>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
	/** `options` (pi, P45): hosts that cannot dismiss a dialog ignore it. */
	select(title: string, options: string[], dialog?: UiDialogOptions): Promise<string | undefined>;
	notify(message: string, level?: "info" | "warning" | "error"): void;
	/** Edit text in a full editor (pi ui.editor); undefined when cancelled. Hosts without one omit it. */
	editor?(title: string, prefill?: string): Promise<string | undefined>;
	/** Pick any number of options (tau, P35); undefined when cancelled. Hosts without one omit it. */
	selectMany?(title: string, options: string[]): Promise<string[] | undefined>;
	/**
	 * Fill in a form in one dialog (tau, P44; MCP elicitation); undefined when cancelled,
	 * also when `signal` aborts. Hosts without one omit it: askFormStepByStep asks field by field.
	 */
	form?(form: UiForm, options?: { signal?: TauAbortSignal }): Promise<UiFormResult | undefined>;
	// P71: input completion (addAutocompleteProvider) is HostUi's (index.ts).
}

/** The ui_prompt kinds tau's dialogs are reported as (a subset of index.ts's UIPromptKind). */
export type UiPromptKind = "confirm" | "input" | "select" | "editor";

/** Runs one dialog between ui_prompt_start and ui_prompt_end (index.ts's decorateUi supplies it). */
export type UiPromptBracket = <T>(kind: UiPromptKind, title: string, run: () => Promise<T>) => Promise<T>;

/**
 * The members that wait for the user, the ui_prompt kind each is reported as, and its title. pi's
 * kinds: tau's selectMany counts as select (P40d), its form as input (P78b; MCP elicitation asks
 * for input, and askFormStepByStep asks the same fields through input and select).
 */
const DIALOGS = new Map<PropertyKey, { kind: UiPromptKind; title: (args: readonly unknown[]) => string }>([
	["confirm", { kind: "confirm", title: (args) => args[0] as string }],
	["input", { kind: "input", title: (args) => args[0] as string }],
	["select", { kind: "select", title: (args) => args[0] as string }],
	["editor", { kind: "editor", title: (args) => args[0] as string }],
	["selectMany", { kind: "select", title: (args) => args[0] as string }],
	["form", { kind: "input", title: (args) => (args[0] as UiForm | undefined)?.title as string }],
]);

/** Every member of `ui`, own or inherited (a class's methods), but not Object's; the nearest one wins. */
function members(ui: object): Map<PropertyKey, PropertyDescriptor> {
	const found = new Map<PropertyKey, PropertyDescriptor>();
	for (let source: object | null = ui; source !== null && source !== Object.prototype; ) {
		for (const key of Reflect.ownKeys(source)) {
			if (key === "constructor" || found.has(key)) continue;
			const descriptor = Object.getOwnPropertyDescriptor(source, key);
			if (descriptor) found.set(key, descriptor);
		}
		source = Object.getPrototypeOf(source) as object | null;
	}
	return found;
}

/**
 * `ui` with its dialogs run through `around` (P78b, debt #43; P40d's decorateUi kept six members).
 * Every member the ui has is there: the dialogs bracketed, other methods forwarded, other members
 * read and written through, all with `ui` as `this` and looked up when used. A member the ui lacks
 * stays absent, so `"form" in` still tells whether the host has a form dialog.
 */
export function bracketDialogs<U extends UiCapability>(ui: U, around: UiPromptBracket): U {
	const target = ui as unknown as Record<PropertyKey, unknown>;
	const call = (key: PropertyKey, args: unknown[]): unknown =>
		Reflect.apply(target[key] as (...args: unknown[]) => unknown, ui, args);
	const wrapped: Record<PropertyKey, unknown> = {};
	for (const [key, descriptor] of members(ui)) {
		if (typeof descriptor.value === "function") {
			const dialog = DIALOGS.get(key);
			wrapped[key] = dialog
				? (...args: unknown[]) => around(dialog.kind, dialog.title(args), async () => call(key, args))
				: (...args: unknown[]) => call(key, args);
			continue;
		}
		Object.defineProperty(wrapped, key, {
			get: () => target[key],
			set: (value: unknown) => {
				target[key] = value;
			},
			enumerable: true,
			configurable: true,
		});
	}
	return wrapped as unknown as U;
}
