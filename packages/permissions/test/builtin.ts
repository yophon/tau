import type { FileSystem, Shell, ToolEffects } from "@yophon/tau-kernel";
import { createApplyPatchTool, createCodingTools, createPowerShellTool } from "@yophon/tau-tools";

const fs = { cwd: "/" } as FileSystem;
const shell = {} as Shell;
const declared = new Map(
	[...createCodingTools({ fs, shell }), createApplyPatchTool(fs), createPowerShellTool(shell)].map((tool) => [
		tool.name,
		tool.effects,
	]),
);

/** What a built-in tool declares (P128: the policy goes by that, not by the name); nothing for any other name. */
export function effectsOf(toolName: string): { effects?: ToolEffects } {
	const effects = declared.get(toolName);
	return effects ? { effects } : {};
}
