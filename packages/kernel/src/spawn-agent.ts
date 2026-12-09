// Spawning a child Agent (P72, D72; was subagent-spawn.ts, P50): the child's configuration derived
// from the parent's — what it inherits, a policy that may only be stricter (P26b, P66), approvals
// through the parent's handler marked with the child, the parent's extension rules on its tool
// calls, a window that may only narrow (P49). What a subagent is — its prompt, lifecycle events,
// stop-hook loop and result — is @yophon/tau-ext-subagents' (runSubagent).

import type { Agent } from "./agent.ts";
import type { AgentInternals } from "./agent-internals.ts";
import type { ThinkingLevel } from "./extension-events.ts";
import type { ExtensionCapabilities } from "./extension-types.ts";
import { ExtensionRegistry } from "./extensions.ts";
import type { AgentMessage } from "./messages.ts";
import type { ToolPolicy } from "./policy.ts";
import type { Tool } from "./tools.ts";

/** What a spawn reads from the parent agent (live: the agent passes getters). */
export type SpawnHost = Pick<
	AgentInternals,
	| "baseTools"
	| "capabilities"
	| "compactor"
	| "createAgent"
	| "currentThinkingLevel"
	| "currentTools"
	| "extensions"
	| "followUpMode"
	| "imageProcessor"
	| "isProjectTrusted"
	| "maxTurnsPerPrompt"
	| "modelInfo"
	| "onApproval"
	| "platform"
	| "policy"
	| "preflightLock"
	| "pricing"
	| "retrySettings"
	| "steeringMode"
	| "systemPrompt"
	| "toolExecution"
	| "transport"
	| "ui"
>;

/** How a child differs from its parent (P72: the mechanism part of what was AgentSpawnOptions). */
export interface SpawnAgentOptions {
	/** The child's system prompt; a function gets the parent's (AgentOptions.systemPrompt). Default: the parent's. */
	systemPrompt?: string | ((parent: string | undefined) => string | undefined);
	tools?: Tool[];
	/**
	 * Pick the child's tools by name from every tool the parent has registered (base,
	 * extension and MCP tools), in this order; unknown names are skipped. `tools` wins.
	 * Neither: the tools the parent was created with.
	 */
	toolNames?: string[];
	/** Tools that replace the picked ones of the same name (P46: file and shell tools bound to a worktree). */
	toolOverrides?: Tool[];
	initialMessages?: AgentMessage[];
	maxTurnsPerPrompt?: number;
	/**
	 * P49 (a subagent's autoCompactWindow, Claude Code): the window the child compacts against.
	 * It applies when it is smaller than the parent's, or when the parent has none.
	 */
	contextWindow?: number;
	/** Another model for the child (P26b). */
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/**
	 * The child's policy from the parent's (P66); it may only make it stricter — a child can
	 * never be more permissive (P26b). Absent: the parent's policy's forChild(), else the
	 * parent's policy itself.
	 */
	policy?: (parent: ToolPolicy) => ToolPolicy;
	/** Names the child in approval requests (ApprovalRequest.subagent). */
	label?: string;
	/**
	 * The child outlives the parent's current run (a background subagent): its approval
	 * requests say so (ApprovalRequest.detached), so a host does not close them when the
	 * parent's turn ends.
	 */
	detached?: boolean;
	/** P46: the child's file system, shell and paths (a child in its own worktree); the parent's otherwise. */
	capabilities?: Partial<Omit<ExtensionCapabilities, "platform">>;
}

/** Create a child Agent from the parent's configuration (ctx.spawnAgent, Agent.spawnAgent). */
export async function spawnAgent(host: SpawnHost, options: SpawnAgentOptions = {}): Promise<Agent> {
	// The parent's extension rules guard the child's tools too — only the tool hooks;
	// replaying agent/turn/context/message events would reset host state or leak the
	// parent's context into the child.
	const parent = host.extensions;
	const guards = parent
		? await ExtensionRegistry.load([
				(api) => {
					api.on("tool_call", async (event, ctx) => {
						const decision = await parent.runToolCall(event, ctx);
						if (decision.blocked) return { block: true, reason: decision.reason, terminate: decision.terminate };
						return decision.permission ? { permission: decision.permission } : undefined;
					});
					api.on("tool_result", (event, ctx) => parent.runToolResult(event, ctx));
				},
			])
		: undefined;
	const registered = host.currentTools();
	const picked =
		options.tools ??
		(options.toolNames
			? options.toolNames.map((name) => registered.get(name)).filter((tool): tool is Tool => tool !== undefined)
			: host.baseTools);
	const overrides = new Map((options.toolOverrides ?? []).map((tool) => [tool.name, tool]));
	const tools = overrides.size > 0 ? picked.map((tool) => overrides.get(tool.name) ?? tool) : picked;
	const systemPrompt =
		typeof options.systemPrompt === "function"
			? options.systemPrompt(host.systemPrompt)
			: (options.systemPrompt ?? host.systemPrompt);
	const parentApproval = host.onApproval;
	const marks = {
		...(options.label !== undefined ? { subagent: options.label } : {}),
		...(options.detached ? { detached: true } : {}),
	};
	const window = options.contextWindow;
	const narrower =
		window !== undefined && (host.modelInfo.contextWindow === undefined || window < host.modelInfo.contextWindow);
	const child = host.createAgent({
		extensions: guards,
		retry: host.retrySettings,
		isProjectTrusted: host.isProjectTrusted,
		model: narrower ? { ...host.modelInfo, contextWindow: window } : host.modelInfo,
		transport: host.transport,
		platform: host.platform,
		...(systemPrompt !== undefined ? { systemPrompt } : {}),
		tools,
		ui: host.ui,
		capabilities: options.capabilities ? { ...host.capabilities, ...options.capabilities } : host.capabilities,
		initialMessages: options.initialMessages,
		maxTurnsPerPrompt: options.maxTurnsPerPrompt ?? host.maxTurnsPerPrompt,
		steeringMode: host.steeringMode,
		followUpMode: host.followUpMode,
		// P67: the parent's compactor (its settings and summary model); P49's narrower window above.
		...(host.compactor ? { compactor: host.compactor } : {}),
		// Children inherit the permission stance — spawning one must not be a policy escape
		// hatch; a spawn may only make it stricter (P26b, P66).
		policy: options.policy ? options.policy(host.policy) : (host.policy.forChild?.() ?? host.policy),
		onApproval:
			parentApproval && Object.keys(marks).length > 0
				? (request) => parentApproval({ ...request, ...marks })
				: parentApproval,
		// The child's calls are billed like the parent's (D19).
		pricing: host.pricing,
		thinkingLevel: options.thinkingLevel ?? host.currentThinkingLevel,
		toolExecution: host.toolExecution,
		preflightLock: host.preflightLock,
		...(host.imageProcessor ? { imageProcessor: host.imageProcessor } : {}),
	});
	if (options.model !== undefined) child.setModel(options.model);
	return child;
}
