// The editable working copy's window budget (P89, D89). The model edits its own working history, so
// there is no routine rolling summary: when the known window is nearly used up (or the provider said
// it overflowed, `force`), the older part of the *working copy* is summarized and a recent suffix
// kept. Only working items are summarized — never system messages, never the original session log,
// so history the model removed does not come back. An opt-in `thresholdTokens` turns this into a
// rolling policy. Budgets and prompts are pi's compaction (compaction.ts: reserve/keep scaled to small
// windows, the summary prompt, a cut that never separates a tool call from its result); the trigger,
// the working-copy cut and the chunked default summary (a prefix too large for one request is folded
// in order through pi's update prompt, never truncated) are tau's.
import {
	type AgentMessage,
	type CustomMessage,
	type ExtensionContext,
	emptyUsage,
	estimateTokens,
	TauError,
	type TurnEndEvent,
	throwIfAborted,
} from "@yophon/tau-kernel";
import { type Complete, classifyFailure, completeText } from "@yophon/tau-providers";
import {
	compactionSettingsForWindow,
	DEFAULT_COMPACTION_SETTINGS,
	generateSummaryWithUsage,
	serializeConversation,
} from "./compaction.ts";
import type { ContextItem } from "./editable-items.ts";

export interface EditableBudget {
	/** Tokens kept free below the window; default pi's 16384, capped at a quarter of the window. */
	reserveTokens?: number;
	/** Recent working tokens kept verbatim; default pi's 20000, capped at a quarter of the window. */
	keepRecentTokens?: number;
	/** Opt-in rolling summary: compact whenever the working context exceeds this many tokens. */
	thresholdTokens?: number;
	/**
	 * The summary of the older working items; default: requests over the agent's channel without its
	 * context (one, or a prefix too large for one folded in order chunk by chunk), each request's usage recorded.
	 */
	summarize?: (items: readonly ContextItem[], ctx: ExtensionContext) => Promise<string>;
}

/** customType of the item that replaces the summarized working items. */
export const EDITABLE_SUMMARY_TYPE = "editable_summary";

/** True when the turn failed because the request did not fit (the transport's verdict, else pi's table). */
export function isOverflow(event: TurnEndEvent): boolean {
	return event.outcome === "error" && classifyFailure(event.failure, event.message).overflow;
}

const textTokens = (text: string): number => Math.ceil(text.length / 4);
const systemTokens = (ctx: ExtensionContext): number => textTokens(ctx.getSystemPrompt?.() ?? "");
const itemTokens = (items: readonly ContextItem[]): number =>
	items.reduce((sum, item) => sum + estimateTokens(item), 0);
const isSummary = (item: ContextItem): boolean => item.role === "custom" && item.customType === EDITABLE_SUMMARY_TYPE;
const aborted = "Editable context compaction aborted";

function checkBudget(budget: EditableBudget): void {
	for (const key of ["reserveTokens", "keepRecentTokens", "thresholdTokens"] as const) {
		const value = budget[key];
		const min = key === "thresholdTokens" ? 1 : 0;
		if (value !== undefined && !(Number.isSafeInteger(value) && value >= min))
			throw new TauError("invalid_options", `Editable context ${key} must be an integer >= ${min}, got ${value}`);
	}
}

/**
 * Indexes where the working copy may be cut: not a tool result, and no tool result at or after it
 * answers a call made before it. Ascending.
 */
function safeCuts(items: readonly ContextItem[]): number[] {
	const callAt = new Map<string, number>();
	items.forEach((item, index) => {
		if (item.role === "assistant")
			for (const block of item.content) if (block.type === "toolCall") callAt.set(block.id, index);
	});
	const cuts: number[] = [];
	let earliestCall = Number.POSITIVE_INFINITY;
	for (let i = items.length - 1; i >= 1; i--) {
		const item = items[i];
		if (item.role === "toolResult") earliestCall = Math.min(earliestCall, callAt.get(item.toolCallId) ?? i);
		else if (earliestCall >= i) cuts.push(i);
	}
	return cuts.reverse();
}

/**
 * The newest index the kept suffix may start at: the latest user request (it is never summarized),
 * else, with no user message, the latest item that is not a custom one (a trailing note or summary
 * alone is never the kept suffix).
 */
function latestKept(items: readonly ContextItem[]): number | undefined {
	let other: number | undefined;
	for (let i = items.length - 1; i >= 0; i--) {
		if (items[i].role === "user") return i;
		if (other === undefined && items[i].role !== "custom") other = i;
	}
	return other;
}

/**
 * The first kept index: a safe cut about keepRecent tokens from the end, but never after the latest
 * user request; forced: the newest such cut.
 */
function chooseCut(items: readonly ContextItem[], keepRecent: number, force: boolean): number | undefined {
	const last = latestKept(items);
	if (last === undefined) return undefined;
	const cuts = safeCuts(items).filter((cut) => cut <= last);
	if (cuts.length === 0) return undefined;
	let kept = 0;
	for (let i = items.length - 1; i >= 1; i--) {
		kept += estimateTokens(items[i]);
		if (kept >= keepRecent) return cuts.find((cut) => cut >= i) ?? cuts[cuts.length - 1];
	}
	return force ? cuts[cuts.length - 1] : undefined;
}

/** Tokens of the summary request generateSummaryWithUsage would send for these messages (nothing is sent). */
async function requestTokens(messages: readonly AgentMessage[], previousSummary?: string): Promise<number> {
	let tokens = 0;
	await generateSummaryWithUsage(
		async (request) => {
			tokens = textTokens(request.systemPrompt + request.prompt);
			return { text: "", usage: emptyUsage() };
		},
		messages,
		{ reserveTokens: 0, previousSummary },
	);
	return tokens;
}

/**
 * The default summary over the agent's channel without its context; every request's usage is logged.
 * The whole prefix is summarized: a prefix one request cannot carry within the window (less the
 * reserve) is summarized in order, chunk by chunk, each folded into the previous summary. An item
 * that cannot fit a request even alone fails the summary — nothing is silently left out.
 */
async function defaultSummarize(
	items: readonly ContextItem[],
	ctx: ExtensionContext,
	reserveTokens: number,
	window: number | undefined,
): Promise<string> {
	if (!ctx.nextRequest) throw new TauError("unsupported", "Editable context summaries need an agent's context");
	const next = await ctx.nextRequest({ context: false });
	const { messages: _none, ...channel } = next.request;
	const cap = Math.floor(0.8 * reserveTokens);
	const output = ctx.modelInfo?.maxOutputTokens;
	const maxTokens = Math.max(1, output !== undefined ? Math.min(output, cap) : cap);
	const complete: Complete = async (request) => {
		const reply = await completeText(
			(inner) => next.transport({ ...inner, ...channel, cacheRetention: "none" }),
			request.systemPrompt,
			request.prompt,
			request.maxTokens,
			ctx.signal,
			{ label: request.label },
		);
		await ctx.appendUsage?.({
			kind: EDITABLE_SUMMARY_TYPE,
			provider: next.labels.provider,
			model: channel.model ?? ctx.model ?? "unknown",
			usage: reply.usage,
		});
		return reply;
	};
	const room = window !== undefined ? window - reserveTokens : Number.POSITIVE_INFINITY;
	let summary: string | undefined;
	for (let start = 0; start < items.length; ) {
		throwIfAborted(ctx.signal, aborted);
		let free = room - (await requestTokens([], summary));
		let end = start;
		for (; end < items.length; end++) {
			const cost = textTokens(`${serializeConversation([items[end]])}\n\n`);
			if (cost > free) break;
			free -= cost;
		}
		if (end === start)
			throw new TauError(
				"compaction_failed",
				`Editable context summary: working item ${start} does not fit a summary request within the window`,
			);
		const chunk = await generateSummaryWithUsage(complete, items.slice(start, end), {
			reserveTokens,
			maxTokens,
			...(summary !== undefined ? { previousSummary: summary } : {}),
		});
		if (chunk.text.trim() === "") throw new TauError("compaction_failed", "Editable context summary came back empty");
		summary = chunk.text;
		start = end;
	}
	return summary ?? "";
}

/**
 * Compact the working copy when it is due: `force` (the provider reported an overflow), the opt-in
 * threshold, or a known window with less than the reserve left. Returns the new working copy (a
 * summary item, then the kept suffix), or undefined when nothing is due or nothing new can be cut
 * (no safe cut at or before the latest user request, or only an earlier summary before it). The
 * kept suffix always holds the latest user request and never splits a tool call from its result;
 * the summarizer gets the whole prefix before the cut. Throws TauError("invalid_options") on a budget that is not an integer (≥ 0; threshold ≥ 1), and
 * when the summary fails, is empty, does not shrink the copy, or the operation is aborted.
 * Never mutates `items`.
 */
export async function compactWorking(
	items: readonly ContextItem[],
	ctx: ExtensionContext,
	budget: EditableBudget,
	force: boolean,
): Promise<ContextItem[] | undefined> {
	checkBudget(budget);
	const known = ctx.modelInfo?.contextWindow;
	const window = known !== undefined && Number.isFinite(known) && known > 0 ? known : undefined;
	const scaled = compactionSettingsForWindow(
		{
			...DEFAULT_COMPACTION_SETTINGS,
			...(budget.reserveTokens !== undefined ? { reserveTokens: budget.reserveTokens } : {}),
			...(budget.keepRecentTokens !== undefined ? { keepRecentTokens: budget.keepRecentTokens } : {}),
		},
		window,
	);
	const before = systemTokens(ctx) + itemTokens(items);
	const due =
		force ||
		(budget.thresholdTokens !== undefined && before > budget.thresholdTokens) ||
		(window !== undefined && before > window - scaled.reserveTokens);
	if (!due) return undefined;
	const cut = chooseCut(items, scaled.keepRecentTokens, force);
	if (cut === undefined) return undefined;
	const older = items.slice(0, cut);
	// Re-summarizing a lone earlier summary would only spend a request each turn.
	if (older.every(isSummary)) return undefined;
	throwIfAborted(ctx.signal, aborted);
	const text = budget.summarize
		? await budget.summarize(older, ctx)
		: await defaultSummarize(older, ctx, scaled.reserveTokens, window);
	throwIfAborted(ctx.signal, aborted);
	if (typeof text !== "string" || text.trim() === "")
		throw new TauError("compaction_failed", "Editable context summary came back empty");
	const summary: CustomMessage = {
		role: "custom",
		customType: EDITABLE_SUMMARY_TYPE,
		content: `Summary of earlier working context (older items were replaced by it):\n\n${text.trim()}`,
		display: false,
		timestamp: Date.now(),
	};
	const result: ContextItem[] = [summary, ...items.slice(cut)];
	if (itemTokens(result) >= itemTokens(items))
		throw new TauError("compaction_failed", "Editable context summary did not shrink the working copy");
	return result;
}
