// The CLI's user interface extension points (P71, D71): @yophon/tau-host-ext's UiHost, given to
// every registry the CLI loads (extension-loading.ts). Shortcuts, renderers, widgets, header and
// footer items, diagnostics, flags, commands (P78) and the host events user_bash, project_trust,
// command_prompt (P78) and thinking_level_select (P79) are read here; the kernel no longer holds them.
import { createUiHost, type UiHost, type UiHostApi, uiHostOf } from "@yophon/tau-host-ext";
import type { Extension, ExtensionAPI, InlineExtension } from "@yophon/tau-kernel";

/** What a CLI extension's setup receives: the kernel's api plus the CLI's interface extension points. */
export type CliExtensionAPI = ExtensionAPI<UiHostApi>;
/** An extension written for the CLI (may use shortcuts, widgets, renderers…). */
export type CliExtension = Extension<UiHostApi>;
export type CliInlineExtension = InlineExtension<UiHostApi>;

/** Nothing registered: what a registry loaded without the CLI's points (tests, subagent guards) reads as. */
const NONE: UiHost = createUiHost();

/** The interface extension points of a registry the CLI loaded; an empty set for any other registry. */
export function uiOf(registry: object): UiHost {
	return uiHostOf(registry) ?? NONE;
}

export { createUiHost };
