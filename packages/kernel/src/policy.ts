/**
 * The tool policy seam (P15; P66: only the mechanism stays in the kernel). Before a
 * tool runs, the agent asks its ToolPolicy: allow, ask or deny. Ask goes to the
 * approval channel (AgentOptions.onApproval, else ui.confirm); with neither, the
 * call is denied — never silently allowed (D20). Without a policy the agent allows
 * everything. Modes, the mode × risk matrix, permission rules, protected paths and
 * dangerous commands are a stance, in @yophon/tau-permissions (D66).
 */

/** A tool's self-declared risk (registerTool(tool, { risk })); the kernel passes it to the policy. */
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
	 * `${risk}-risk tool call` (the permissions package adds the mode).
	 */
	riskText?: string;
}

/** A tool call as the policy sees it: name, (hook-rewritten) arguments, and any registration-time risk. */
export interface ToolPolicyCall {
	toolName: string;
	args: Record<string, unknown>;
	/** Risk self-declared via registerTool(tool, { risk }). */
	declaredRisk?: RiskLevel;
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
	 * rule or a tool_call hook — is denied with it instead (the permissions package's ci).
	 */
	deniesAsks?(): string | undefined;
	/**
	 * The policy a spawned child runs under when the spawn gives none; absent, the
	 * child shares this one. A stateful policy hands out a snapshot (P26b, P66).
	 */
	forChild?(): ToolPolicy;
}

/** Handed to AgentOptions.onApproval (and, by default, UiCapability.confirm) when a call needs approval. */
export interface ApprovalRequest {
	toolCallId: string;
	toolName: string;
	args: Record<string, unknown>;
	risk: RiskLevel;
	reason?: string;
	/** The ask rule that forced the approval, if one did (P37a). */
	rule?: { kind: PolicyAction; text: string; source?: string };
	/** The protected path a write touches (no "always allow" for it). */
	protectedPath?: string;
	/** Set for a call another tool made (ctx.executeTool), e.g. from a codemode script. */
	parentToolCallId?: string;
	/** The subagent that made the call (AgentSpawnOptions.label, P26b). */
	subagent?: string;
	/** Made by a child that outlives the parent's run (AgentSpawnOptions.detached). */
	detached?: boolean;
}

/** The kernel's default (P66, D66): no policy given, every call is allowed. */
export const ALLOW_ALL_POLICY: ToolPolicy = {
	assess: (call) => ({ risk: call.declaredRisk ?? "medium", action: "allow" }),
};
