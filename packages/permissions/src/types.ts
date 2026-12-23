/**
 * The policy and approval shapes (P15; P75, D75: moved here from the kernel's policy.ts,
 * field for field). The kernel has no notion of permissions any more: its tool preflight
 * only has hooks, and createToolPermissions (extension.ts) is the approval step as an
 * extension on `before_tool_execution`. Without it installed every call runs.
 */
import type { ToolEffects } from "@yophon/tau-kernel";

/** How risky a call is, as a policy grades it. */
export type RiskLevel = "low" | "medium" | "high";

export type PolicyAction = "allow" | "ask" | "deny";

export interface PolicyDecision {
	risk: RiskLevel;
	action: PolicyAction;
	/** The rule that fired; feeds approval prompts and deny tool results. */
	reason?: string;
	/** The permission rule that decided, when one did (P37a). */
	rule?: { kind: PolicyAction; text: string; source?: string };
	/** A protected path a write touches; hosts offer no "always allow" for it (Claude Code). */
	protectedPath?: string;
	/**
	 * How denial texts name the call when there is no reason; default
	 * `${risk}-risk tool call` (the default policy adds the mode).
	 */
	riskText?: string;
}

/** A tool call as the policy sees it: name, (hook-rewritten) arguments, and what the tool says it does. */
export interface ToolPolicyCall {
	toolName: string;
	args: Record<string, unknown>;
	/** What the tool says a call does (`effects` on the tool). Absent: it may do anything. */
	effects?: Readonly<ToolEffects>;
	/** The working directory edits are relative to. */
	cwd?: string;
	/** The call being assessed, for hosts that record which rule decided it (P37a). */
	toolCallId?: string;
}

export interface ToolPolicy {
	assess(call: ToolPolicyCall): PolicyDecision;
	/** Whether a whole-tool deny rule takes this tool off the model's list (Claude Code). */
	deniesTool?(toolName: string): boolean;
	/**
	 * When it returns a reason, every call that would ask — by the policy, an ask
	 * rule or a tool_call hook's vote — is denied with it instead (the default policy's ci).
	 */
	deniesAsks?(): string | undefined;
	/**
	 * The policy a child agent runs under when the host gives none; absent, the
	 * child shares this one. A stateful policy hands out a snapshot (P26b, P66).
	 */
	forChild?(): ToolPolicy;
}

/** Handed to the `ask` of createToolPermissions (and, without one, ctx.ui.confirm) when a call needs approval. */
export interface ApprovalRequest {
	toolCallId: string;
	toolName: string;
	args: Record<string, unknown>;
	/** What the tool says a call does (`effects` on the tool). */
	effects?: Readonly<ToolEffects>;
	risk: RiskLevel;
	reason?: string;
	/** The ask rule that forced the approval, if one did (P37a). */
	rule?: { kind: PolicyAction; text: string; source?: string };
	/** The protected path a write touches (no "always allow" for it). */
	protectedPath?: string;
	/** Set for a call another tool made (ctx.executeTool), e.g. from a codemode script. */
	parentToolCallId?: string;
	/** The subagent that made the call (createToolPermissions' marks, P26b). */
	subagent?: string;
	/** Made by a child that outlives the parent's run (createToolPermissions' marks). */
	detached?: boolean;
}

/** The risk a tool's declaration amounts to, before its paths and command are looked at (P128). */
export function declaredRisk(effects: Readonly<ToolEffects> | undefined): RiskLevel {
	return effects?.risk ?? (effects?.changes === "nothing" || effects?.changes === "agent" ? "low" : "medium");
}

/** Allows every call (what an agent without createToolPermissions does anyway). */
export const ALLOW_ALL_POLICY: ToolPolicy = {
	assess: (call) => ({ risk: declaredRisk(call.effects), action: "allow" }),
};
