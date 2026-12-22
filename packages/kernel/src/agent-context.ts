// The context an agent hands its extensions (P122: split out of agent-core.ts when the structure gate's
// ceiling was reached): the agent's reads and writes as ExtensionContext members, checked against the
// agent's binding to its registry (P97), plus the members the host adds (P77b, D77b).
import type { AgentCore, AgentOptions } from "./agent-core.ts";
import type { AgentLog } from "./agent-parts.ts";
import { TauError } from "./errors.ts";
import type { ExtensionCapabilities, ExtensionContext, ExtensionHostActions, ExtensionRegistry } from "./extensions.ts";
import { getCurrentSystemPrompt } from "./projection.ts";

/** What the context reads of its agent; `binding` is undefined without a registry and until it is bound. */
export interface ExtensionContextParts {
	readonly agent: AgentCore;
	readonly log: AgentLog;
	readonly capabilities: ExtensionCapabilities;
	readonly extensions: ExtensionRegistry | undefined;
	binding(): ReturnType<ExtensionRegistry["bindAgent"]> | undefined;
	hostAction<K extends keyof ExtensionHostActions>(name: K): ExtensionHostActions[K];
}

type HostContext = AgentOptions["hostContext"];

export function buildExtensionContext(parts: ExtensionContextParts, hostContext: HostContext): ExtensionContext {
	const { agent, log, capabilities } = parts;
	const binding = parts.binding();
	const ctx: ExtensionContext = {
		...(binding
			? {
					writer: binding.writer,
					tasks: {
						register: (label: string, cancel?: () => void) => {
							parts.binding()?.check();
							return parts.extensions!.registerTask(label, cancel);
						},
					},
				}
			: {}),
		declaredTools: () => agent.getDeclaredTools(),
		get messages() {
			return agent.messages;
		},
		capabilities,
		// P73, P74: neutral reads and writes (the CLI's /btw, @yophon/tau-ext-compaction build on them).
		nextRequest: (options) => agent.nextRequest(options),
		// P113: a write the log cannot take is absent, so an extension degrades before it spends a request.
		appendUsage:
			log.appendEntry &&
			((entry) => {
				parts.binding()?.check();
				return agent.appendUsage(entry);
			}),
		appendCompaction:
			log.appendCompaction &&
			((result) => {
				parts.binding()?.check();
				return agent.appendCompaction(result);
			}),
		appendContextEdit:
			log.appendContextEdit &&
			((targetId, replacement) => {
				parts.binding()?.check();
				return agent.appendContextEdit(targetId, replacement);
			}),
		get modelInfo() {
			return agent.modelInfo;
		},
		abort: () => {
			parts.binding()?.check();
			const hostAbort = parts.hostAction("abort");
			if (hostAbort) hostAbort();
			else agent.abort("Aborted by extension");
		},
		isIdle: () => agent.isIdle,
		get signal() {
			return agent.signal;
		},
		hasPendingMessages: () => agent.hasQueuedMessages(),
		shutdown: () => {
			parts.binding()?.check();
			parts.hostAction("shutdown")?.();
		},
		cwd: capabilities.paths?.cwd ?? capabilities.fs?.cwd ?? "",
		get model() {
			return agent.model;
		},
		get thinkingLevel() {
			return agent.thinkingLevel;
		},
		sessionManager: log.sessionManager?.(),
		getSystemPrompt: () => getCurrentSystemPrompt(agent.messages),
	};
	// P77b (D77b): the host's members (the CLI's ui, isProjectTrusted), passed on as given.
	const members = hostContext?.(() => ctx);
	if (members) {
		for (const key of Object.keys(members)) {
			if (key in ctx || key === "writer" || key === "tasks") {
				throw new TauError("invalid_options", `hostContext member "${key}" is named like a kernel member`);
			}
			Object.defineProperty(ctx, key, {
				...Object.getOwnPropertyDescriptor(members, key),
				enumerable: true,
				configurable: true,
			});
		}
	}
	return ctx;
}

/**
 * P122: a member named like a kernel member is the host's mistake, said when the agent is built rather
 * than at its first prompt. Only that: a hostContext that needs something the host has not set up yet
 * (the agent itself, say) is asked again when a context is needed, and fails there if it still does.
 */
export function assertHostContext(parts: ExtensionContextParts, hostContext: HostContext): void {
	if (!hostContext) return;
	try {
		buildExtensionContext(parts, hostContext);
	} catch (error) {
		if (error instanceof TauError && error.code === "invalid_options") throw error;
	}
}
