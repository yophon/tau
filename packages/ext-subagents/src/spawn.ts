// How a child Agent is built from its parent (P73, D73; moved as it was from the kernel's
// spawn-agent.ts, P72): what it inherits, the parent's extension rules on its tool calls, the
// extensions the host gives every child (P74 compaction, P75 permissions: the host's
// childExtensions decide a child's permissions from its request's mode and label), a window
// that may only narrow (P49). The kernel no longer spawns agents: a host gives
// createSubagentsExtension a `createAgent`, and this is the derivation it may use or change.
// No declaration merging here: the kernel's tests build children with it (packages/kernel/test/child.ts).
import {
	Agent,
	type AgentMessage,
	type AgentOptions,
	type Extension,
	type ExtensionCapabilities,
	type ExtensionContext,
	ExtensionRegistry,
	type ThinkingLevel,
	type Tool,
} from "@yophon/tau-kernel";
import type { PermissionMode } from "@yophon/tau-permissions";

/**
 * What a child is built from: the parent as the host built it. `agent` is read when a child
 * starts (its model info, transport and thinking level); the rest is what the host passed in
 * AgentOptions ({@link parentAgentConfig} takes them from there).
 */
export interface ParentAgentConfig {
	agent: Agent;
	/** The parent's extensions: their tools join the pick list, their tool hooks guard the child's calls. */
	registry?: ExtensionRegistry;
	/** The tools the parent was created with (AgentOptions.tools). */
	baseTools: Tool[];
	systemPrompt?: string;
	platform?: AgentOptions["platform"];
	ui?: AgentOptions["ui"];
	capabilities?: AgentOptions["capabilities"];
	/**
	 * Extensions a child runs besides the parent's tool guards, a fresh set per child (P74:
	 * compaction is an extension — a host passes `createCompaction(…).extension` so children
	 * compact as their parent does, against their own window; P75: so are permissions — the
	 * host's createToolPermissions for the child, narrowed to `request.mode`, marked with
	 * `request.label`/`request.detached`). Without them a child runs no such extension.
	 */
	childExtensions?: (request: ChildAgentRequest) => readonly Extension[];
	pricing?: AgentOptions["pricing"];
	retry?: AgentOptions["retry"];
	steeringMode?: AgentOptions["steeringMode"];
	followUpMode?: AgentOptions["followUpMode"];
	toolExecution?: AgentOptions["toolExecution"];
	/** Shared with the child, so the two never run tool-call hooks (prompts) for two calls at once (D22-2). */
	preflightLock?: AgentOptions["preflightLock"];
	imageProcessor?: AgentOptions["imageProcessor"];
	isProjectTrusted?: AgentOptions["isProjectTrusted"];
	maxTurnsPerPrompt?: number;
}

/** How a child differs from its parent (the kernel's SpawnAgentOptions until P73, field for field). */
export interface ChildAgentRequest {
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
	/** Another model for the child (P26b); createChildAgent switches to it after building the child. */
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/**
	 * The permission mode the agent definition asks for (P66). This package does not apply it
	 * (P75): the host's childExtensions do — the CLI narrows its policy to it, never loosens it.
	 */
	mode?: PermissionMode;
	/** Names the child (the agent's name); hosts put it on its approval requests (P75: childExtensions). */
	label?: string;
	/**
	 * The child outlives the parent's current run (a background subagent); hosts mark its
	 * approval requests so they are not closed when the parent's turn ends (P75: childExtensions).
	 */
	detached?: boolean;
	/** P46: the child's file system, shell and paths (a child in its own worktree); the parent's otherwise. */
	capabilities?: Partial<Omit<ExtensionCapabilities, "platform">>;
}

/** Builds a child for createSubagentsExtension and runSubagent (P73: the kernel no longer spawns). */
export type CreateChildAgent = (request: ChildAgentRequest, ctx: ExtensionContext) => Agent | Promise<Agent>;

/** The parent config from the agent and the AgentOptions the host built it with, plus what they cannot say (P74). */
export function parentAgentConfig(
	agent: Agent,
	options: AgentOptions,
	extra: Pick<ParentAgentConfig, "childExtensions"> = {},
): ParentAgentConfig {
	return {
		agent,
		...(extra.childExtensions ? { childExtensions: extra.childExtensions } : {}),
		...(options.extensions ? { registry: options.extensions } : {}),
		baseTools: options.tools ?? [],
		...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
		...(options.platform ? { platform: options.platform } : {}),
		...(options.ui ? { ui: options.ui } : {}),
		...(options.capabilities ? { capabilities: options.capabilities } : {}),
		...(options.pricing ? { pricing: options.pricing } : {}),
		...(options.retry ? { retry: options.retry } : {}),
		...(options.steeringMode ? { steeringMode: options.steeringMode } : {}),
		...(options.followUpMode ? { followUpMode: options.followUpMode } : {}),
		...(options.toolExecution ? { toolExecution: options.toolExecution } : {}),
		...(options.preflightLock ? { preflightLock: options.preflightLock } : {}),
		...(options.imageProcessor ? { imageProcessor: options.imageProcessor } : {}),
		...(options.isProjectTrusted ? { isProjectTrusted: options.isProjectTrusted } : {}),
		...(options.maxTurnsPerPrompt !== undefined ? { maxTurnsPerPrompt: options.maxTurnsPerPrompt } : {}),
	};
}

/**
 * The AgentOptions a child runs with (the kernel's spawnAgent until P73): the parent's transport,
 * model (its window only narrowed), thinking level, platform, UI, capabilities, child extensions (P74), pricing,
 * retry settings, queue modes, tool execution, preflight lock and image processor; the parent's
 * tool_call and tool_result hooks on the child's calls (only those: replaying agent, turn, context
 * or message events would reset host state or leak the parent's context into the child; a vote a
 * parent's tool_call hook leaves on the event lands on the child's call), then the host's
 * childExtensions(request). `request.model` is not applied here (createChildAgent does).
 */
export async function childAgentOptions(parent: ParentAgentConfig, request: ChildAgentRequest): Promise<AgentOptions> {
	const registry = parent.registry;
	const guard: Extension | undefined = registry
		? (api) => {
				api.on("tool_call", async (event, ctx) => {
					const decision = await registry.runToolCall(event, ctx);
					if (decision.blocked) return { block: true, reason: decision.reason, terminate: decision.terminate };
					return undefined;
				});
				api.on("tool_result", (event, ctx) => registry.runToolResult(event, ctx));
			}
		: undefined;
	const childExtensions = [...(guard ? [guard] : []), ...(parent.childExtensions?.(request) ?? [])];
	const guards = childExtensions.length > 0 ? await ExtensionRegistry.load(childExtensions) : undefined;
	const registered = new Map(parent.baseTools.map((tool) => [tool.name, tool]));
	for (const [name, tool] of registry?.tools ?? []) registered.set(name, tool);
	const picked =
		request.tools ??
		(request.toolNames
			? request.toolNames.map((name) => registered.get(name)).filter((tool): tool is Tool => tool !== undefined)
			: parent.baseTools);
	const overrides = new Map((request.toolOverrides ?? []).map((tool) => [tool.name, tool]));
	const tools = overrides.size > 0 ? picked.map((tool) => overrides.get(tool.name) ?? tool) : picked;
	const systemPrompt =
		typeof request.systemPrompt === "function"
			? request.systemPrompt(parent.systemPrompt)
			: (request.systemPrompt ?? parent.systemPrompt);
	const model = parent.agent.modelInfo;
	const window = request.contextWindow;
	const narrower = window !== undefined && (model.contextWindow === undefined || window < model.contextWindow);
	const thinkingLevel = request.thinkingLevel ?? parent.agent.thinkingLevel;
	return {
		...(guards ? { extensions: guards } : {}),
		...(parent.retry ? { retry: parent.retry } : {}),
		...(parent.isProjectTrusted ? { isProjectTrusted: parent.isProjectTrusted } : {}),
		model: narrower ? { ...model, contextWindow: window } : model,
		transport: parent.agent.transport,
		...(parent.platform ? { platform: parent.platform } : {}),
		...(systemPrompt !== undefined ? { systemPrompt } : {}),
		tools,
		...(parent.ui ? { ui: parent.ui } : {}),
		...(request.capabilities || parent.capabilities
			? {
					capabilities: request.capabilities
						? { ...parent.capabilities, ...request.capabilities }
						: parent.capabilities,
				}
			: {}),
		...(request.initialMessages ? { initialMessages: request.initialMessages } : {}),
		...((request.maxTurnsPerPrompt ?? parent.maxTurnsPerPrompt) !== undefined
			? { maxTurnsPerPrompt: request.maxTurnsPerPrompt ?? parent.maxTurnsPerPrompt }
			: {}),
		...(parent.steeringMode ? { steeringMode: parent.steeringMode } : {}),
		...(parent.followUpMode ? { followUpMode: parent.followUpMode } : {}),
		// The child's calls are billed like the parent's (D19).
		...(parent.pricing ? { pricing: parent.pricing } : {}),
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		...(parent.toolExecution ? { toolExecution: parent.toolExecution } : {}),
		...(parent.preflightLock ? { preflightLock: parent.preflightLock } : {}),
		...(parent.imageProcessor ? { imageProcessor: parent.imageProcessor } : {}),
	};
}

/** A child Agent: childAgentOptions, then `request.model` when it names another model (P26b). */
export async function createChildAgent(parent: ParentAgentConfig, request: ChildAgentRequest): Promise<Agent> {
	const child = new Agent(await childAgentOptions(parent, request));
	if (request.model !== undefined) child.setModel(request.model);
	return child;
}

/**
 * A createAgent over a parent attached later: a host loads the extensions before it builds the
 * agent that runs them, so it attaches the agent and the AgentOptions it was built with once it has
 * them, and again when it builds another (a new session). Before that, starting a child fails with
 * "Subagents are not available in this host.".
 */
export function childAgents(): {
	createAgent: CreateChildAgent;
	attach(agent: Agent, options: AgentOptions, extra?: Pick<ParentAgentConfig, "childExtensions">): void;
} {
	let parent: (() => ParentAgentConfig) | undefined;
	return {
		createAgent: (request) => {
			if (!parent) throw new Error("Subagents are not available in this host.");
			return createChildAgent(parent(), request);
		},
		attach: (agent, options, extra) => {
			parent = () => parentAgentConfig(agent, options, extra);
		},
	};
}
