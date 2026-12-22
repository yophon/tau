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
	type ChatTransport,
	type Extension,
	type ExtensionCapabilities,
	type ExtensionContext,
	ExtensionRegistry,
	type SetModelOptions,
	type ThinkingLevel,
	type Tool,
} from "@yophon/tau-kernel";
import { inheritedApprovalGate, type PermissionMode } from "@yophon/tau-permissions";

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
	/**
	 * The host's context members (P77b: ctx.ui, ctx.isProjectTrusted — until P77b AgentOptions.ui and
	 * isProjectTrusted), handed to a child as they are: its extensions see the parent's dialogs and trust.
	 */
	hostContext?: AgentOptions["hostContext"];
	capabilities?: AgentOptions["capabilities"];
	/**
	 * Extensions a child runs besides the parent's tool guards, a fresh set per child (P74:
	 * compaction is an extension — a host passes `createCompaction(…).extension` so children
	 * compact as their parent does, against their own window; P75: so are permissions — the
	 * host's createToolPermissions for the child, narrowed to `request.mode`, marked with
	 * `request.label`/`request.detached`; P76: so are retries — the host's createRetry for the child,
	 * retrying without switching models). Without them a child runs no such extension.
	 */
	childExtensions?: (request: ChildAgentRequest) => readonly Extension[];
	/**
	 * The channel a child talks through, from the parent's (P77a). Default: the parent's transport as
	 * it is. A host whose parent transport runs the parent's provider events gives the one under them
	 * (@yophon/tau-providers' unwrapProviderEvents), so a child's requests skip the parent's handlers.
	 */
	childTransport?: (parent: ChatTransport) => ChatTransport;
	/**
	 * P126: a child's model named with its provider ("provider/id"): what setModel needs to reach it. Undefined
	 * for a name the host does not know, which stays an id on the parent's transport.
	 */
	childModel?: (ref: string) => { model: string; options: SetModelOptions } | undefined;
	steeringMode?: AgentOptions["steeringMode"];
	followUpMode?: AgentOptions["followUpMode"];
	toolExecution?: AgentOptions["toolExecution"];
	/** Shared with the child, so the two never run tool-call hooks (prompts) for two calls at once (D22-2). */
	preflightLock?: AgentOptions["preflightLock"];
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
	extra: Pick<ParentAgentConfig, "childExtensions" | "childTransport" | "childModel"> = {},
): ParentAgentConfig {
	return {
		agent,
		...(extra.childExtensions ? { childExtensions: extra.childExtensions } : {}),
		...(extra.childTransport ? { childTransport: extra.childTransport } : {}),
		...(extra.childModel ? { childModel: extra.childModel } : {}),
		...(options.extensions ? { registry: options.extensions } : {}),
		baseTools: options.tools ?? [],
		...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
		...(options.platform ? { platform: options.platform } : {}),
		...(options.hostContext ? { hostContext: options.hostContext } : {}),
		...(options.capabilities ? { capabilities: options.capabilities } : {}),
		...(options.steeringMode ? { steeringMode: options.steeringMode } : {}),
		...(options.followUpMode ? { followUpMode: options.followUpMode } : {}),
		...(options.toolExecution ? { toolExecution: options.toolExecution } : {}),
		...(options.preflightLock ? { preflightLock: options.preflightLock } : {}),
		...(options.maxTurnsPerPrompt !== undefined ? { maxTurnsPerPrompt: options.maxTurnsPerPrompt } : {}),
	};
}

/**
 * The AgentOptions a child runs with (the kernel's spawnAgent until P73): the parent's transport,
 * model (its window only narrowed), thinking level, platform, host context members (P77b: the UI and
 * the project trust), capabilities, child extensions (P74:
 * compaction; P75: permissions; P76: retries), queue modes, tool execution and preflight lock (P77a: the
 * parent's transport carries its prices, the host's childExtensions its image shrinking); the parent's
 * tool_call, before_tool_execution (P98: `inherited`) and tool_result hooks on the child's calls
 * (only those: replaying agent, turn, context or message events would reset host state or leak the
 * parent's context into the child; a vote a parent's tool_call hook leaves on the event lands on the
 * child's call), then the host's childExtensions(request), then P98's inheritedApprovalGate. A
 * grandchild goes through the child's registry, so every ancestor's guards apply. `request.model`
 * is not applied here (createChildAgent does).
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
				// P98: the child's final, fixed arguments go past the parent's guards and approval step too
				// (marked inherited: they restrict, the child's own step asks). A failure denies the call.
				api.on("before_tool_execution", async (event, ctx) => {
					const reason = await registry.runBeforeToolExecution({ ...event, inherited: true }, ctx);
					return reason === undefined ? undefined : { block: true, reason };
				});
				api.on("tool_result", (event, ctx) => registry.runToolResult(event, ctx));
			}
		: undefined;
	const childExtensions = [
		...(guard ? [guard] : []),
		...(parent.childExtensions?.(request) ?? []),
		// P98: an approval the parent's policy wanted, that no step of the child's took up, denies the call.
		...(guard ? [inheritedApprovalGate()] : []),
	];
	const guards = childExtensions.length > 0 ? await ExtensionRegistry.load(childExtensions) : undefined;
	if (guards?.loadErrors.length) {
		const error = guards.loadErrors[0];
		await guards.dispose();
		throw new Error(`Child extension ${error.extension} failed: ${error.error.message}`, { cause: error.error });
	}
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
		model: narrower ? { ...model, contextWindow: window } : model,
		transport: parent.childTransport ? parent.childTransport(parent.agent.transport) : parent.agent.transport,
		...(parent.platform ? { platform: parent.platform } : {}),
		...(systemPrompt !== undefined ? { systemPrompt } : {}),
		tools,
		...(parent.hostContext ? { hostContext: parent.hostContext } : {}),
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
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		...(parent.toolExecution ? { toolExecution: parent.toolExecution } : {}),
		...(parent.preflightLock ? { preflightLock: parent.preflightLock } : {}),
	};
}

/** A child Agent: childAgentOptions, then `request.model` when it names another model (P26b). */
export async function createChildAgent(parent: ParentAgentConfig, request: ChildAgentRequest): Promise<Agent> {
	const child = new Agent(await childAgentOptions(parent, request));
	if (request.model === undefined) return child;
	const own = parent.childModel?.(request.model);
	if (!own) child.setModel(request.model);
	else {
		// Its own window, which the request may still narrow.
		const windows = [own.options.contextWindow, request.contextWindow].filter((size) => size !== undefined);
		child.setModel(own.model, {
			...own.options,
			...(windows.length > 0 ? { contextWindow: Math.min(...windows) } : {}),
		});
	}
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
	attach(
		agent: Agent,
		options: AgentOptions,
		extra?: Pick<ParentAgentConfig, "childExtensions" | "childTransport" | "childModel">,
	): void;
} {
	const parents = new WeakMap<object, () => ParentAgentConfig>();
	return {
		createAgent: (request, ctx) => {
			const parent = ctx.sessionManager && parents.get(ctx.sessionManager);
			if (!parent) throw new Error("Subagents are not available in this host.");
			return createChildAgent(parent(), request);
		},
		attach: (agent, options, extra) => {
			parents.set(agent.sessionManager(), () => parentAgentConfig(agent, options, extra));
		},
	};
}
