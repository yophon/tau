// The host's dialogs (P77b, D77b): the contract extensions reach as ctx.ui. It was the kernel's
// UiCapability from P8 to P77a (extension-types.ts), moved here unchanged; the kernel has no idea of
// a user interface any more. A host hands it to extensions through AgentOptions.hostContext
// (hostUiContext in index.ts), so `ctx.ui?.confirm(…)` reads as before; this declaration merge gives
// ExtensionContext its `ui`, and its `isProjectTrusted` (P75 left it in the kernel, P77b moves it
// with the same mechanism). Pure ES. Exported alone as "@yophon/tau-host-ext/ui": a package that
// only reads ctx.ui imports these types without the extension points (index.ts).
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
	confirm(title: string, message?: string): Promise<boolean>;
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
