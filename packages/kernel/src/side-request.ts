// A side request (P72, D72; was aside.ts, P39c/P50): one request over the conversation as the next
// request would send it, outside the conversation. The kernel keeps the mechanism — the same prefix
// (so a warm prompt cache serves it), the same channel, the usage logged — and what a caller asks
// (the CLI's /btw: its prompt, earlier exchanges, placeholders for running tools) is the caller's.

import type { AgentInternals } from "./agent-internals.ts";
import { TauError } from "./errors.ts";
import { type AgentMessage, type AssistantMessage, computeUsageCost } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import { withoutHiddenDeclarations } from "./tool-state.ts";

/** What a side request reads from the agent (live: getters and forwarding methods). */
export type SideRequestHost = Pick<
	AgentInternals,
	| "currentModel"
	| "currentThinkingLevel"
	| "enqueueBackground"
	| "extensionContext"
	| "extensions"
	| "hiddenDeclarations"
	| "labels"
	| "messages"
	| "pricingFor"
	| "providerEventHooks"
	| "providerHeaders"
	| "refresh"
	| "session"
	| "transport"
>;

export interface SideRequestOptions {
	/**
	 * Append to the prefix — the context the next request would send (the committed messages, the
	 * `context` hook applied, hidden tool declarations filtered out). Gets a copy and returns the
	 * whole request; `labels` are what this agent's assistant messages carry. Default: the prefix.
	 */
	extend?: (prefix: AgentMessage[], labels: { model: string; provider: string; api: string }) => AgentMessage[];
	signal?: TauAbortSignal;
	onText?: (delta: string) => void;
	/** The kind of the `usage` entry the request is logged as (default "side_request"). */
	usageKind?: string;
}

export interface SideRequestResult {
	/** The reply, its usage priced from the host's pricing; its stopReason may be "error" or "aborted". */
	message: AssistantMessage;
	/** The streamed text. */
	text: string;
}

/**
 * One request over the conversation as the next request would send it (same prefix, so a warm
 * prompt cache serves it), plus what `extend` appends. Nothing joins the conversation and no tool
 * runs; the request still declares the tools (a changed prefix would miss the cache). Works while
 * a run is in flight: it sees the committed messages, not the reply being written. Its usage is
 * logged as a `usage` entry so session totals stay honest.
 */
export async function sideRequest(host: SideRequestHost, options: SideRequestOptions = {}): Promise<SideRequestResult> {
	const ctx = host.extensionContext();
	let prefix: AgentMessage[] = [...host.messages];
	if (host.extensions) prefix = await host.extensions.runContext(prefix, ctx);
	prefix = withoutHiddenDeclarations(prefix, host.hiddenDeclarations);
	const model = host.currentModel;
	const request = options.extend ? options.extend([...prefix], { model, ...host.labels() }) : prefix;
	const headers = await host.providerHeaders(ctx);
	const hooks = host.providerEventHooks(ctx, model);
	const stream = host.transport({
		messages: request,
		...(options.signal ? { signal: options.signal } : {}),
		model,
		...(host.currentThinkingLevel !== undefined ? { thinkingLevel: host.currentThinkingLevel } : {}),
		...(headers ? { headers } : {}),
		...hooks,
	});
	let text = "";
	let message: AssistantMessage | undefined;
	for await (const event of stream) {
		if (event.type === "text_delta") {
			text += event.delta;
			options.onText?.(event.delta);
		} else if (event.type === "response_end") {
			message = event.message;
			break;
		}
	}
	if (!message) throw new TauError("stream_error", "The side request got no reply");
	const reply = message;
	const pricing = host.pricingFor(reply.model);
	if (pricing) reply.usage.cost = computeUsageCost(reply.usage, pricing);
	const kind = options.usageKind ?? "side_request";
	host.enqueueBackground(async () => {
		await host.session.append({
			type: "usage",
			kind,
			provider: reply.provider,
			model: reply.model,
			usage: reply.usage,
		});
		await host.refresh();
	});
	return { message: reply, text };
}
