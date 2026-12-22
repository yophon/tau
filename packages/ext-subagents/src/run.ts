// What a subagent is (P72, D72; moved from the kernel's subagent-spawn.ts and registry): a child
// Agent with a composed system prompt, SubagentStart / SubagentStop (P44, Claude Code's hooks) and
// the child's text, messages and usage. P73 (D73): the kernel no longer spawns agents — the child
// comes from the host's createAgent (spawn.ts has the derivation from the parent); this package
// owns the lifecycle events (P71's non-kernel events: api.defineEvent, EventChannel).
import type {
	AgentEvent,
	AgentMessage,
	EventBus,
	EventChannel,
	Extension,
	ExtensionAPI,
	ExtensionContext,
	TauAbortSignal,
	Usage,
} from "@yophon/tau-kernel";
import { createServiceKey, messageText, TauError } from "@yophon/tau-kernel";
import type { ChildAgentRequest, CreateChildAgent } from "./spawn.ts";

declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		subagent_start: { event: SubagentStartEvent; result: SubagentStartEventResult };
		subagent_stop: { event: SubagentStopEvent; result: SubagentStopEventResult };
	}
}

/**
 * Fired when runSubagent starts a child (P44, tau; Claude Code's SubagentStart hook). Results'
 * `context` joins the child's system prompt. P72: defined by this package (it was a kernel event).
 */
export interface SubagentStartEvent {
	type: "subagent_start";
	agentId: string;
	/** The spawn's label (this package: the agent's name). */
	agentType?: string;
	prompt: string;
}

export type SubagentStartEventResult = { context?: string } | undefined;

/**
 * Fired when a child's prompt settles (P44, tau; Claude Code's SubagentStop hook). A result with
 * `continue` keeps the child running with that text as its next prompt; `stopHookActive` says
 * this stop follows such a continuation. P72: defined by this package (it was a kernel event).
 */
export interface SubagentStopEvent {
	type: "subagent_stop";
	agentId: string;
	agentType?: string;
	lastAssistantMessage: string;
	stopHookActive: boolean;
}

export type SubagentStopEventResult = { continue?: string } | undefined;

/** What {@link AgentSpawnOptions.onSpawn} hands over. */
export interface SubagentHandle {
	steer(content: string): void;
	messages(): AgentMessage[];
}

export interface AgentRunResult {
	text: string;
	messages: AgentMessage[];
	/** Summed usage of the child's LLM calls; a tool can return it as its result's usage (pi 0.81.0). */
	usage: Usage;
}

/** The lifecycle events' channels in one registry (subagentEvents or createSubagentsExtension defined them). */
export interface SubagentLifecycle {
	start?: EventChannel<"subagent_start">;
	stop?: EventChannel<"subagent_stop">;
}

/** A subagent run: how the child differs from its parent (ChildAgentRequest) and what runs around it. */
export interface AgentSpawnOptions extends Omit<ChildAgentRequest, "systemPrompt"> {
	/**
	 * Builds the child (P73: the kernel no longer spawns; createSubagentsExtension passes its
	 * own). Absent: "Subagents are not available in this host.".
	 */
	createAgent?: CreateChildAgent;
	/** Replaces the parent's system prompt. */
	systemPrompt?: string;
	/** Appended to the child's system prompt (the parent's unless systemPrompt replaces it), after a blank line. */
	appendSystemPrompt?: string;
	/** Every event the child emits, for progress display. */
	onEvent?: (event: AgentEvent) => void;
	/**
	 * Called once the child exists (P46, Claude Code's SendMessage): `steer` queues a message
	 * into its current run, `messages` is its conversation so far (also after an abort).
	 */
	onSpawn?: (handle: SubagentHandle) => void;
	/**
	 * Where subagent_start and subagent_stop go (P72). createSubagentsExtension's tools pass their
	 * registry's; another extension gets them with subagentLifecycle(api.events). Absent: none fire.
	 */
	lifecycle?: SubagentLifecycle;
}

/** The lifecycle defined in each registry, by its event bus (P72). */
const LIFECYCLE = createServiceKey<SubagentLifecycle>("subagents.lifecycle");

/** Define subagent_start and subagent_stop in this registry; the first definer owns them (P71). */
export function defineSubagentEvents(api: ExtensionAPI): SubagentLifecycle {
	const known = api.service(LIFECYCLE);
	if (known) return known;
	const start = api.defineEvent("subagent_start");
	const stop = api.defineEvent("subagent_stop");
	const lifecycle: SubagentLifecycle = { ...(start ? { start } : {}), ...(stop ? { stop } : {}) };
	api.provide(LIFECYCLE, lifecycle);
	return lifecycle;
}

/** An extension that only defines the lifecycle events (createSubagentsExtension does it itself). */
export function subagentEvents(): Extension {
	return (api) => {
		defineSubagentEvents(api);
	};
}

/** The lifecycle the registry of this event bus defined (subagentEvents, createSubagentsExtension), if any. */
export function subagentLifecycle(events: EventBus): SubagentLifecycle | undefined {
	return events.service(LIFECYCLE);
}

/** subagent_start (P44; was the kernel registry's runSubagentStart): every handler's context, in order. */
export async function runSubagentStart(
	channel: EventChannel<"subagent_start"> | undefined,
	event: Omit<SubagentStartEvent, "type">,
	ctx: ExtensionContext,
): Promise<string[]> {
	const contexts: string[] = [];
	for (const handler of channel?.handlers() ?? []) {
		const result = await channel?.guarded(() => handler({ type: "subagent_start", ...event }, ctx));
		if (typeof result?.context === "string" && result.context.trim() !== "") contexts.push(result.context.trim());
	}
	return contexts;
}

/** subagent_stop (P44; was the kernel registry's runSubagentStop): the first handler asking the child to go on wins. */
export async function runSubagentStop(
	channel: EventChannel<"subagent_stop"> | undefined,
	event: Omit<SubagentStopEvent, "type">,
	ctx: ExtensionContext,
): Promise<string | undefined> {
	for (const handler of channel?.handlers() ?? []) {
		const result = await channel?.guarded(() => handler({ type: "subagent_stop", ...event }, ctx));
		if (typeof result?.continue === "string" && result.continue.trim() !== "") return result.continue;
	}
	return undefined;
}

/**
 * Run a prompt in a child agent (P72: was the kernel's ctx.runSubagent; same options and result).
 * P73: the child comes from `options.createAgent`.
 */
export async function runSubagent(
	ctx: ExtensionContext,
	prompt: string,
	options: AgentSpawnOptions = {},
	signal?: TauAbortSignal,
): Promise<AgentRunResult> {
	const { systemPrompt: replaced, appendSystemPrompt, onEvent, onSpawn, lifecycle, createAgent, ...spawn } = options;
	if (!createAgent) throw new Error("Subagents are not available in this host.");
	// P44: the parent's extensions hear the child start (Claude Code's SubagentStart) and may add context.
	const agentId = `agent-${Math.random().toString(16).slice(2, 10)}`;
	const label = options.label;
	const startContext = await runSubagentStart(
		lifecycle?.start,
		{ agentId, ...(label !== undefined ? { agentType: label } : {}), prompt },
		ctx,
	);
	const child = await createAgent(
		{
			...spawn,
			systemPrompt: (parent) =>
				[replaced ?? parent, ...(appendSystemPrompt === undefined ? [] : [appendSystemPrompt]), ...startContext]
					.filter((part) => part !== undefined && part !== "")
					.join("\n\n"),
		},
		ctx,
	);
	/** Messages for the child while it is not running: before its first run, or as one ends (P122). */
	const waiting: string[] = [];
	let running = false;
	const steer = (content: string): void => {
		if (!running) waiting.push(content);
		else
			child.steer(content).catch((error: unknown) => {
				// Any other failure is its input handler's, which the registry has reported.
				if (error instanceof TauError && error.code === "not_running") waiting.push(content);
			});
	};
	onSpawn?.({
		steer,
		messages: () => [...child.messages],
	});
	let text = "";
	let lastAssistantText = "";
	let next: string | undefined = prompt;
	let stopHookActive = false;
	while (next !== undefined) {
		text = "";
		for await (const event of child.prompt(next, signal)) {
			running = event.type !== "agent_settled";
			if (running) for (const content of waiting.splice(0)) steer(content);
			onEvent?.(event);
			if (event.type === "text_delta") text += event.delta;
			if (event.type === "assistant_message") lastAssistantText = messageText(event.message);
		}
		next = undefined;
		// One that came as the run ended is the next instruction: its sender was told the child reads it.
		if (waiting.length > 0 && !signal?.aborted) {
			next = waiting.splice(0).join("\n\n");
			continue;
		}
		// P44: Claude Code's SubagentStop — a handler may keep the child going with its next instruction.
		if (lifecycle?.stop && !signal?.aborted) {
			next = await runSubagentStop(
				lifecycle.stop,
				{
					agentId,
					...(label !== undefined ? { agentType: label } : {}),
					lastAssistantMessage: text === "" ? lastAssistantText : text,
					stopHookActive,
				},
				ctx,
			);
			stopHookActive = next !== undefined;
		}
	}
	return {
		text: text === "" ? lastAssistantText : text,
		messages: [...child.messages],
		usage: child.getSessionUsage(),
	};
}
