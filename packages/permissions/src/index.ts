// @yophon/tau-permissions (P66): permission modes, the default policy, permission rules
// and the shell / PowerShell command parsing behind them. The kernel keeps ToolPolicy and
// the approval channel and allows everything without a policy; pass createDefaultPolicy()
// as AgentOptions.policy for the stance the CLI has. Pure ES (no host APIs).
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
