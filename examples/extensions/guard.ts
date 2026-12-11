// ctx.ui is the host's (P77b): typed by @yophon/tau-host-ext's declaration merge.
import type { CommandHostApi } from "@yophon/tau-host-ext/commands";
import type {} from "@yophon/tau-host-ext/ui";
import type { Extension } from "@yophon/tau-kernel";

/**
 * Example: project-specific rules layered ON TOP of the permission policy
 * (P15; P75: @yophon/tau-permissions' createToolPermissions, which the CLI
 * installs). That policy already classifies risk (rm -rf, sudo, protected
 * paths, …) and gates medium/high-risk calls behind the permission mode — an
 * extension does not need to provide baseline safety. What an extension can
 * still add: house rules the generic policy cannot know. This one blocks
 * history-rewriting git commands outright and demonstrates confirm-based
 * escalation for a custom pattern.
 */
const HOUSE_RULES: { pattern: RegExp; reason: string }[] = [
	{ pattern: /\bgit\s+reset\s+--hard\b/, reason: "this project forbids git reset --hard (use git stash)" },
	{ pattern: /\bgit\s+checkout\s+--\s/, reason: "this project forbids checkout-discarding edits" },
];

const guard: Extension = (api) => {
	api.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "bash") return undefined;
		const command = String(event.input.command ?? "");
		const rule = HOUSE_RULES.find(({ pattern }) => pattern.test(command));
		if (!rule) return undefined; // everything else: the permission policy decides
		if (!ctx.ui) return { block: true, reason: rule.reason };
		const approved = await ctx.ui.confirm("House rule — allow anyway?", `${command}\n(${rule.reason})`);
		return approved ? undefined : { block: true, reason: rule.reason };
	});

	// Commands are the host's (the CLI's @yophon/tau-host-ext, P78): a host without them registers none.
	(api as typeof api & Partial<CommandHostApi>).registerCommand?.("guard", {
		description: "Show this project's house rules (on top of the permission policy)",
		handler: () => HOUSE_RULES.map(({ pattern, reason }) => `${pattern.source} — ${reason}`).join("\n"),
	});
};

export default guard;
