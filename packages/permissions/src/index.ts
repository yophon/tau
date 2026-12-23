// @yophon/tau-permissions (P66, P75): permission modes, the default policy, permission rules
// and the shell / PowerShell command parsing behind them, the policy and approval shapes and
// the approval step itself. The kernel has no permission concept (D75) and allows everything;
// register createToolPermissions({ policy: createDefaultPolicy(), ask }) for the stance the
// CLI has. Pure ES (no host APIs).
export {
	type ApprovalHandler,
	createPermissionVoter,
	createToolPermissions,
	inheritedApprovalGate,
	type PermissionVoter,
	permissionVote,
	type ToolPermissionsOptions,
	votePermission,
} from "./extension.ts";
export {
	bashPatternMatches,
	canonicalPath,
	deniesWholeTool,
	EMPTY_PERMISSION_RULES,
	hostOf,
	matchPermissionRules,
	mergePermissionRules,
	type ParsedCommand,
	type PermissionRule,
	type PermissionRuleCall,
	type PermissionRuleKind,
	type PermissionRuleMatch,
	type PermissionRules,
	parsePermissionRule,
	parseShellCommand,
	powerShellPatternMatches,
} from "./permission-rules.ts";
export {
	childPolicy,
	createDefaultPolicy,
	DEFAULT_PROTECTED_PATHS,
	type DefaultPolicyOptions,
	isInsideCwd,
	isPermissionPolicy,
	type PermissionMode,
	type PermissionPolicy,
	resolvePolicyAction,
	stricterMode,
} from "./policy.ts";
export {
	canonicalPowerShellCommand,
	type ParsedPowerShellCommand,
	parsePowerShellCommand,
} from "./powershell-command.ts";
export {
	ALLOW_ALL_POLICY,
	type ApprovalRequest,
	declaredRisk,
	type PolicyAction,
	type PolicyDecision,
	type RiskLevel,
	type ToolPolicy,
	type ToolPolicyCall,
} from "./types.ts";
