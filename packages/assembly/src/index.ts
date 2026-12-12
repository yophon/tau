// @yophon/tau-assembly (P80, D80): the standard combination of what P73–P78 moved out of the kernel —
// compaction, provider events and prices, /tree's navigation, permissions, tool result images,
// retries and subagents — for one extension registry, with the wiring rules written once instead of
// in every host. Source: pi's createAgentSession() (packages/coding-agent/src/core/sdk.ts) assembles a
// session in one call; this is the host-free part of it — no settings files, directories or session
// files: the host gives the platform, the transport, the capabilities and the session recorder.
import { type Compaction, type CompactionOptions, createCompaction } from "@yophon/tau-ext-compaction";
import { createRetry, type Retry, type RetryOptions } from "@yophon/tau-ext-retry";
import {
	type ChildAgentRequest,
	type CreateChildAgent,
	childAgents,
	createSubagentsExtension,
	type SubagentsOptions,
} from "@yophon/tau-ext-subagents";
import {
	Agent,
	type AgentOptions,
	type ChatTransport,
	type Extension,
	type ExtensionContext,
	ExtensionRegistry,
	type ImageProcessor,
	type InlineExtension,
	PreflightLock,
	type Tool,
} from "@yophon/tau-kernel";
import { type ApprovalRequest, createToolPermissions, type PermissionPolicy } from "@yophon/tau-permissions";
import {
	createProviderEvents,
	type ModelPricing,
	type ProviderEvents,
	unwrapProviderEvents,
	withPricing,
} from "@yophon/tau-providers";
import { createTreeNavigation, type TreeNavigation } from "@yophon/tau-sessions";
import { createCodingTools, createToolResultImages, type ReadToolOptions } from "@yophon/tau-tools";

/** The approval step (P75): the policy and who asks. */
export interface AssemblyPermissions {
	/** The policy of an agent built without one (and before any agent is built). */
	policy: () => PermissionPolicy;
	/** The host's approval UI; absent: ctx.ui.confirm, and with neither a call that needs approval is denied. */
	ask?: (request: ApprovalRequest) => Promise<boolean>;
}

/** What a registry loads. */
export type AnyExtension = Extension | InlineExtension;

/** Options or a function read each time they are used, with the context of the agent they are read for. */
type Read<T> = T | ((ctx?: ExtensionContext) => T);

export interface AssemblyOptions {
	/** P74. false: no compaction. Default: pi's thresholds. A summary model's requests run the agent's provider events. */
	compaction?: false | Read<CompactionOptions>;
	/** P76. false: no retries. Default: the default backoff, no fallback. Fallback models' requests run the agent's provider events. */
	retry?: false | Read<RetryOptions>;
	/** P77a's before_provider_headers/request, after_provider_response, provider_stream_event (default true). */
	providerEvents?: boolean;
	/**
	 * P78's /tree navigation and its session_before_tree/session_tree events, P79's session_before_fork/
	 * session_before_switch (treeNavigationOf finds them by registry). Default true; false: none of the four.
	 */
	navigation?: boolean;
	/** P75. A function is read by last() and when each child is built. Default: no approval step. */
	permissions?: AssemblyPermissions | (() => AssemblyPermissions | undefined);
	/** P77a: shrink the images tool results carry. Default: not registered. */
	images?: ImageProcessor;
	/** Register createSubagentsExtension (last in first()), its createAgent this assembly's. Default: the host registers its own. */
	subagents?: Omit<SubagentsOptions, "createAgent">;
}

/** Prices for a transport (@yophon/tau-providers' withPricing). */
export type AssemblyPricing = ModelPricing | ((model: string) => ModelPricing | undefined);

export interface AssembledAgentOptions extends AgentOptions {
	/** Prices for `transport`, applied under the provider events. */
	pricing?: AssemblyPricing;
	/** This agent's policy: the registry's approval step decides with it, its children's narrow it (forChild). */
	policy?: PermissionPolicy;
	/** More extensions for each child of this agent, after the standard ones and before its retries. */
	childExtensions?: (request: ChildAgentRequest) => readonly Extension[];
}

/** One registry's standard extensions, and how agents are built over that registry. */
export interface Assembly {
	readonly compaction: Compaction | undefined;
	readonly retry: Retry | undefined;
	readonly providerEvents: ProviderEvents | undefined;
	readonly navigation: TreeNavigation | undefined;
	/** For a subagents extension the host registers itself (createSubagentsExtension({ createAgent })). */
	readonly createChildAgent: CreateChildAgent;
	/** read's allow_large budget: the room compaction leaves in the context (P74); undefined without compaction. */
	readonly contextUsage: ReadToolOptions["contextUsage"] | undefined;
	/** Register before the rest: compaction, provider events, navigation, then the subagents option's extension. */
	first(): AnyExtension[];
	/**
	 * Register after the rest: the approval step, the images (after every other tool_result handler), `tail`
	 * (the host's output event stream: it sees the shrunk images), then the retries, which must be last.
	 */
	last(tail?: readonly AnyExtension[]): AnyExtension[];
	/** A registry of first(), `extensions`, then last(tail). */
	load(extensions: readonly AnyExtension[], options?: { tail?: readonly AnyExtension[] }): Promise<ExtensionRegistry>;
	/** An agent's channel: its provider events around the priced `base` (wrap(withPricing(base))). */
	transport(base: ChatTransport, context: () => ExtensionContext, pricing?: AssemblyPricing): ChatTransport;
	/** @yophon/tau-tools' createCodingTools with this assembly's image processor and read budget. */
	codingTools(
		capabilities: Parameters<typeof createCodingTools>[0],
		options?: Parameters<typeof createCodingTools>[1],
	): Tool[];
	/**
	 * An Agent over the registry this assembly was loaded into: `transport` wrapped as transport() does, a
	 * preflight lock of its own (unless given) that its children share, and this assembly's subagents
	 * attached to it — a child's requests skip the provider events (its prices stay), and it runs its own
	 * compaction (reporting nothing), approval step narrowed to its mode, images and retries (never
	 * switching models), in the parent's order.
	 */
	createAgent(options: AssembledAgentOptions): Agent;
}

function reader<T extends object>(option: false | Read<T> | undefined): ((ctx?: ExtensionContext) => T) | undefined {
	if (option === false) return undefined;
	if (typeof option === "function") return option as (ctx?: ExtensionContext) => T;
	const fixed = option ?? ({} as T);
	return () => fixed;
}

/** The standard combination for one registry (load first() and last() into one registry only). */
export function createAssembly(options: AssemblyOptions = {}): Assembly {
	const events = options.providerEvents === false ? undefined : createProviderEvents();
	const navigation = options.navigation === false ? undefined : createTreeNavigation();
	const children = childAgents();
	const readCompaction = reader(options.compaction);
	const readRetry = reader(options.retry);
	const readPermissions = (): AssemblyPermissions | undefined =>
		typeof options.permissions === "function" ? options.permissions() : options.permissions;
	/** A summary or fallback model's channel, used for the agent `ctx` belongs to: in that agent's provider events. */
	const forAgent = (transport: ChatTransport, ctx: ExtensionContext | undefined): ChatTransport =>
		events && ctx ? events.wrap(transport, () => ctx) : transport;
	const compaction =
		readCompaction &&
		createCompaction((ctx) => {
			const current = readCompaction(ctx);
			const summary = current.summaryModel;
			return summary
				? { ...current, summaryModel: { ...summary, transport: forAgent(summary.transport, ctx) } }
				: current;
		});
	const retry =
		readRetry &&
		createRetry((ctx) => {
			const current = readRetry(ctx);
			const fallback = current.fallback;
			if (!fallback || !events || !ctx) return current;
			const routes = fallback.routes.map((route) => ({ ...route, transport: forAgent(route.transport, ctx) }));
			return { ...current, fallback: { ...fallback, routes } };
		});
	const contextUsage: ReadToolOptions["contextUsage"] | undefined = compaction
		? (ctx) => (ctx ? compaction.usage(ctx) : undefined)
		: undefined;
	/** The policy of the agent last built (one agent per registry at a time). */
	let current: PermissionPolicy | undefined;
	const first: AnyExtension[] = [
		...(compaction ? [compaction.extension] : []),
		...(events ? [events.extension] : []),
		...(navigation ? [navigation.extension] : []),
		...(options.subagents
			? [createSubagentsExtension({ ...options.subagents, createAgent: children.createAgent })]
			: []),
	];
	const last = (tail: readonly AnyExtension[] = []): AnyExtension[] => {
		const permissions = readPermissions();
		return [
			...(permissions
				? [createToolPermissions({ policy: () => current ?? permissions.policy(), ask: permissions.ask })]
				: []),
			...(options.images ? [createToolResultImages(options.images)] : []),
			...tail,
			...(retry ? [retry.extension] : []),
		];
	};
	/** A child's extensions, in the parent's order. */
	const childExtensions =
		(policy: PermissionPolicy | undefined, extra: AssembledAgentOptions["childExtensions"]) =>
		(request: ChildAgentRequest): Extension[] => {
			const permissions = readPermissions();
			const parentPolicy = policy ?? permissions?.policy();
			const retrySettings = readRetry?.().retry;
			return [
				// The parent's options without its event listener, its summary model outside the provider events.
				...(readCompaction
					? [
							createCompaction((ctx) => {
								const { onEvent: _onEvent, ...rest } = readCompaction(ctx);
								return rest;
							}).extension,
						]
					: []),
				...(permissions && parentPolicy
					? [
							createToolPermissions({
								policy: parentPolicy.forChild(request.mode),
								ask: permissions.ask,
								marks: {
									...(request.label !== undefined ? { subagent: request.label } : {}),
									...(request.detached ? { detached: true } : {}),
								},
							}),
						]
					: []),
				...(options.images ? [createToolResultImages(options.images)] : []),
				...(extra?.(request) ?? []),
				...(readRetry ? [createRetry(retrySettings ? { retry: retrySettings } : {}).extension] : []),
			];
		};
	const transport = (base: ChatTransport, context: () => ExtensionContext, pricing?: AssemblyPricing) => {
		const priced = pricing ? withPricing(base, pricing) : base;
		return events ? events.wrap(priced, context) : priced;
	};
	return {
		compaction,
		retry,
		providerEvents: events,
		navigation,
		createChildAgent: children.createAgent,
		contextUsage,
		first: () => [...first],
		last,
		async load(extensions, loadOptions = {}) {
			const registry = await ExtensionRegistry.load([...first, ...extensions]);
			await registry.add(last(loadOptions.tail));
			return registry;
		},
		transport,
		codingTools: (capabilities, toolOptions = {}) =>
			createCodingTools(
				{ ...(options.images ? { images: options.images } : {}), ...capabilities },
				{ ...(contextUsage ? { contextUsage } : {}), ...toolOptions },
			),
		createAgent(agentOptions) {
			const { pricing, policy, childExtensions: extra, ...rest } = agentOptions;
			const built: AgentOptions = {
				...rest,
				transport: transport(rest.transport, () => agent.extensionContext(), pricing),
				// Shared with this agent's children: they never run preflight (approvals) for two calls at once (D22-2).
				preflightLock: rest.preflightLock ?? new PreflightLock(),
			};
			const agent = new Agent(built);
			current = policy;
			children.attach(agent, built, {
				...(events ? { childTransport: unwrapProviderEvents } : {}),
				childExtensions: childExtensions(policy, extra),
			});
			return agent;
		},
	};
}
