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
	type ExtensionRegistry,
	type ImageProcessor,
	type InlineExtension,
	PreflightLock,
	TauError,
	type Tool,
} from "@yophon/tau-kernel";
import type { LoopCapabilities } from "@yophon/tau-kernel/compose";
import {
	type ApprovalHandler,
	createDefaultPolicy,
	createToolPermissions,
	type PermissionPolicy,
	type PermissionVoter,
} from "@yophon/tau-permissions";
import {
	createProviderEvents,
	type ModelPricing,
	type ProviderEvents,
	unwrapProviderEvents,
	withPricing,
} from "@yophon/tau-providers";
import { createTreeNavigation, type TreeNavigation } from "@yophon/tau-sessions";
import { createCodingTools, createToolResultImages, type ReadToolOptions } from "@yophon/tau-tools";

import { loadPlan, type PlanEntry } from "./plan.ts";

export {
	type ExtensionPlan,
	loadPlan,
	type PlanEntry,
	type PlanNeed,
	planExtensions,
} from "./plan.ts";

/** The approval step (P75): the policy and who asks. */
export interface AssemblyPermissions {
	/**
	 * The policy of an agent built without one (and before any agent is built). Default (P117): one
	 * createDefaultPolicy({ mode: "supervised" }) for the assembly — low-risk calls run (the read
	 * tools, a tool declaring risk: "low"), everything else asks.
	 */
	policy?: () => PermissionPolicy;
	/** Only this host's voter can relax a risk-based approval. */
	allowVotesFrom?: PermissionVoter;
	/**
	 * The host's approval UI; absent: ctx.ui.confirm, and with neither a call that needs approval is denied.
	 * P117: the second argument is the call's abort signal — close the prompt when it fires.
	 */
	ask?: ApprovalHandler;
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
	/**
	 * P75. A function is read by last() and when each child is built. P117: the approval step is part
	 * of the standard combination — not given (or a function returning nothing), it is installed with
	 * the supervised default policy and nobody to ask but ctx.ui, so a call that needs approval is
	 * denied where there is no UI. false (also from the function): no approval step, every call runs.
	 */
	permissions?: false | AssemblyPermissions | (() => AssemblyPermissions | false | undefined);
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
	/** Required built-ins for hosts composing a plan before project trust is known. */
	firstPlan(): PlanEntry[];
	/**
	 * Register after the rest: the approval step, the images (after every other tool_result handler), `tail`
	 * (the host's output event stream: it sees the shrunk images), then the retries, which must be last.
	 */
	last(tail?: readonly AnyExtension[]): AnyExtension[];
	/**
	 * A registry of first(), `extensions`, then last(tail). `driver` (P108): what the loop driver of the
	 * agents built over it supports; an entry that needs more fails the load, or is skipped when optional.
	 * A plain extension in `extensions` is optional: when its setup fails the rest still load and the
	 * failure is in the registry's `loadErrors`. `strict` (P117): it is required instead, so the first
	 * failure releases what was loaded and rejects.
	 */
	load(
		extensions: readonly (AnyExtension | PlanEntry)[],
		options?: { tail?: readonly AnyExtension[]; driver?: LoopCapabilities; strict?: boolean },
	): Promise<ExtensionRegistry>;
	/** An agent's channel: its provider events around the priced `base` (wrap(withPricing(base))). */
	transport(base: ChatTransport, context: () => ExtensionContext, pricing?: AssemblyPricing): ChatTransport;
	/** @yophon/tau-tools' createCodingTools with this assembly's image processor and read budget. */
	codingTools(
		capabilities: Parameters<typeof createCodingTools>[0],
		options?: Parameters<typeof createCodingTools>[1],
	): Tool[];
	/**
	 * An Agent over the registry this assembly was loaded into (`extensions`, or else the one load() returned
	 * last; with neither, and any standard extension enabled, it throws): `transport` wrapped as transport() does, a
	 * preflight lock of its own (unless given) that its children share, and this assembly's subagents
	 * attached to it — a child's requests skip the provider events (its prices stay), and it runs its own
	 * compaction (reporting nothing), approval step narrowed to its mode (unless `permissions` is false),
	 * images and retries (never switching models), in the parent's order.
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
	// P117: what an assembly given no policy decides with; one per assembly, as a host's own would be.
	let standardPolicy: PermissionPolicy | undefined;
	const defaultPolicy = (): PermissionPolicy => {
		standardPolicy ??= createDefaultPolicy({ mode: "supervised" });
		return standardPolicy;
	};
	/** The approval step's settings now; undefined only when the host turned it off (P117). */
	const readPermissions = (): (AssemblyPermissions & { policy: () => PermissionPolicy }) | undefined => {
		const given = typeof options.permissions === "function" ? options.permissions() : options.permissions;
		if (given === false) return undefined;
		return { ...given, policy: given?.policy ?? defaultPolicy };
	};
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
	// The stable session view identifies the agent which dispatched the hook, including after a rebind.
	const policies = new WeakMap<object, PermissionPolicy>();
	// Ancestor guards see the child's execution context (including its cwd). Resolve the
	// policy of the parent which created that child, even if another Agent was attached later.
	const createChildAgent: CreateChildAgent = async (request, ctx) => {
		const policy = ctx.sessionManager && policies.get(ctx.sessionManager);
		const child = await children.createAgent(request, ctx);
		if (policy) policies.set(child.sessionManager(), policy);
		return child;
	};
	const first: PlanEntry[] = [];
	if (compaction) first.push({ id: "tau:compaction", extension: compaction.extension });
	if (events) first.push({ id: "tau:provider-events", extension: events.extension });
	if (navigation) first.push({ id: "tau:navigation", extension: navigation.extension });
	if (options.subagents)
		first.push({
			id: "tau:subagents",
			extension: createSubagentsExtension({ ...options.subagents, createAgent: createChildAgent }),
		});
	const last = (tail: readonly AnyExtension[] = []): PlanEntry[] => {
		const permissions = readPermissions();
		const entries: PlanEntry[] = [];
		if (permissions)
			entries.push({
				id: "tau:permissions",
				extension: createToolPermissions({
					policy: (ctx: ExtensionContext) =>
						(ctx.sessionManager && policies.get(ctx.sessionManager)) ?? permissions.policy(),
					ask: permissions.ask,
					allowVotesFrom: permissions.allowVotesFrom,
				}),
			});
		if (options.images) entries.push({ id: "tau:images", extension: createToolResultImages(options.images) });
		for (const [i, extension] of tail.entries())
			entries.push({ id: typeof extension === "function" ? `tau:tail:${i}` : extension.name, extension });
		if (retry) entries.push({ id: "tau:retry", extension: retry.extension });
		return entries;
	};
	/** A child's extensions, in the parent's order. */
	const childExtensions =
		(policy: PermissionPolicy | undefined, extra: AssembledAgentOptions["childExtensions"]) =>
		(request: ChildAgentRequest): Extension[] => {
			const permissions = readPermissions();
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
				...(permissions
					? [
							createToolPermissions({
								policy: (policy ?? permissions.policy()).forChild(request.mode),
								ask: permissions.ask,
								allowVotesFrom: permissions.allowVotesFrom,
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
	/** The registry load() built last: createAgent()'s default. */
	let loaded: ExtensionRegistry | undefined;
	const transport = (base: ChatTransport, context: () => ExtensionContext, pricing?: AssemblyPricing) => {
		const priced = pricing ? withPricing(base, pricing) : base;
		return events ? events.wrap(priced, context) : priced;
	};
	return {
		compaction,
		retry,
		providerEvents: events,
		navigation,
		createChildAgent,
		contextUsage,
		first: () => first.map((entry) => entry.extension),
		firstPlan: () => first.map((entry) => ({ ...entry })),
		last: (tail) => last(tail).map((entry) => entry.extension),
		async load(extensions, loadOptions = {}) {
			const middle: PlanEntry[] = extensions.map((item, i) => {
				if (typeof item !== "function" && "extension" in item) return item;
				return {
					id: typeof item === "function" ? `extension #${i + 1}` : item.name,
					extension: item,
					optional: loadOptions.strict !== true,
				};
			});
			const lastEntries = last(loadOptions.tail);
			// Keep the host's front and back boundaries even when a user supplies order constraints.
			loaded = await loadPlan(
				[
					...first,
					...middle.map((entry) => ({
						...entry,
						after: [...first.map((item) => item.id), ...(entry.after ?? [])],
					})),
					...lastEntries.map((entry) => ({ ...entry, after: middle.map((item) => item.id) })),
				],
				undefined,
				loadOptions.driver,
			);
			return loaded;
		},
		transport,
		codingTools: (capabilities, toolOptions = {}) =>
			createCodingTools(
				{ ...(options.images ? { images: options.images } : {}), ...capabilities },
				{ ...(contextUsage ? { contextUsage } : {}), ...toolOptions },
			),
		createAgent(agentOptions) {
			const { pricing, policy, childExtensions: extra, ...rest } = agentOptions;
			// Without a registry the agent would run with none of the standard extensions: no approval step, no
			// retries, and nothing to say so. Take the one load() built; refuse when there is none to take.
			const extensions = rest.extensions ?? loaded;
			if (!extensions && first.length + last().length > 0) {
				throw new TauError(
					"invalid_options",
					"createAgent() needs the registry of this assembly: await assembly.load([...]) first, or pass { extensions } built from first() and last()",
				);
			}
			const built: AgentOptions = {
				...rest,
				...(extensions ? { extensions } : {}),
				transport: transport(rest.transport, () => agent.extensionContext(), pricing),
				// Shared with this agent's children: they never run preflight (approvals) for two calls at once (D22-2).
				preflightLock: rest.preflightLock ?? new PreflightLock(),
			};
			const agent = new Agent(built);
			if (policy) policies.set(agent.sessionManager(), policy);
			children.attach(agent, built, {
				...(events ? { childTransport: unwrapProviderEvents } : {}),
				childExtensions: childExtensions(policy, extra),
			});
			return agent;
		},
	};
}
