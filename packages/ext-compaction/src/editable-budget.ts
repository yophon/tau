// The editable working copy's window budget (P89, D89). The model edits its own working history, so
// there is no routine rolling summary: when the known window is nearly used up (or the provider said
// it overflowed, `force`), the older part of the *working copy* is summarized and a recent suffix
// kept. Only working items are summarized — never system messages, never the original session log,
// so history the model removed does not come back. An opt-in `thresholdTokens` turns this into a
// rolling policy. Budgets and prompts are pi's compaction (compaction.ts: reserve/keep scaled to small
// windows, the summary prompt, a cut that never separates a tool call from its result); the trigger,
// the working-copy cut and the chunked default summary (a prefix too large for one request is folded
// in order through pi's update prompt, never truncated) are tau's. P91 (D91): when the latest
// request with its tool loop does not fit by itself (or the provider overflowed with it over the keep
// budget), the completed older tool loops *inside* that request are summarized too, after the request
// — pi's split-turn idea, kept as a second summary item instead of a cut through the turn — so one
// long request can run past the window. The request itself and its newest loop are always kept.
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
 * answers a call made before it. A result answers the nearest earlier reply with its call id (some
 * providers restart ids in each reply). Ascending.
 */
function safeCuts(items: readonly ContextItem[]): number[] {
	const callAt = new Map<string, number>();
	const owner = items.map((item, index) => {
		if (item.role === "assistant")
			for (const block of item.content) if (block.type === "toolCall") callAt.set(block.id, index);
		return item.role === "toolResult" ? (callAt.get(item.toolCallId) ?? index) : index;
	});
	const cuts: number[] = [];
	let earliestCall = Number.POSITIVE_INFINITY;
	for (let i = items.length - 1; i >= 1; i--) {
		if (items[i].role === "toolResult") earliestCall = Math.min(earliestCall, owner[i]);
		else if (earliestCall >= i) cuts.push(i);
	}
	return cuts.reverse();
}

/** suffix[i]: estimated tokens of items[i..]; suffix[items.length] is 0. */
function suffixTokens(items: readonly ContextItem[]): number[] {
	const suffix = new Array<number>(items.length + 1).fill(0);
	for (let i = items.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + estimateTokens(items[i]);
	return suffix;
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
 * The first kept index among ascending `cuts`: the first at or after `reached` (where the last
 * keepRecent tokens begin; 0 when everything is less: forced, the newest cut, else the oldest),
 * then moved later while what it keeps does not fit.
 */
function pickCut(
	cuts: readonly number[],
	reached: number,
	force: boolean,
	fits: (cut: number) => boolean,
): number | undefined {
	if (cuts.length === 0) return undefined;
	let at = reached === 0 && force ? cuts.length - 1 : cuts.findIndex((cut) => cut >= reached);
	if (at === -1) at = cuts.length - 1;
	while (at < cuts.length - 1 && !fits(cuts[at])) at++;
	return cuts[at];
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
 * threshold, or a known window with less than the reserve left. Returns the whole new working copy,
 * or undefined when nothing is due or nothing new can be summarized (a lone earlier summary is never
 * re-summarized).
 *
 * First the older prefix: a summary item replaces everything before a safe cut at or before the
 * latest user request, the cut about keepRecent tokens from the end and moved later while the rest
 * does not fit (forced with less than keepRecent in all: the newest cut). When the latest request
 * with what follows it does not fit by itself, has no prefix to summarize while forced, or is over
 * keepRecent while forced, the whole prefix goes and the completed older tool loops after the
 * request are replaced by a second summary item right after it (a middle range), keeping about
 * keepRecent tokens, fewer while that does not fit, and always the newest loop. The latest request
 * is kept as it is and no tool call is separated from its result. Throws TauError("invalid_options")
 * on a budget that is not an integer (≥ 0; threshold ≥ 1), and when a summary fails, is empty,
 * does not shrink the copy, or the operation is aborted. Never mutates `items`.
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
	const last = latestKept(items);
	if (last === undefined) return undefined;
	const limit = Math.min(
		budget.thresholdTokens ?? Number.POSITIVE_INFINITY,
		window !== undefined ? window - scaled.reserveTokens : Number.POSITIVE_INFINITY,
	);
	const system = systemTokens(ctx);
	const fits = (tokens: number) => system + tokens <= limit;
	const keep = scaled.keepRecentTokens;
	const suffix = suffixTokens(items);
	let reached = items.length - 1;
	while (reached >= 1 && suffix[reached] < keep) reached--;
	const cuts = safeCuts(items);
	const head = cuts.filter((cut) => cut <= last);
	// Where the latest request's kept head begins; its first loop starts at turnCuts[0].
	const start = head.length > 0 ? head[head.length - 1] : 0;
	const prefix = pickCut(head, reached, force, (cut) => fits(suffix[cut]));
	// Re-summarizing a lone earlier summary would only spend a request each turn.
	const fresh = (from: number, to: number) => from < to && !items.slice(from, to).every(isSummary);
	// A trailing status note alone cannot serve as the newest tool loop.
	let latestReply = items.length - 1;
	while (latestReply > last && items[latestReply].role !== "assistant") latestReply--;
	const turnCuts = items[last].role === "user" ? cuts.filter((cut) => cut > last && cut <= latestReply) : [];
	let end = prefix ?? 0;
	let turn: { from: number; to: number } | undefined;
	if (turnCuts.length > 1 && (!fits(suffix[start]) || (force && (!fresh(0, end) || suffix[start] > keep)))) {
		const from = turnCuts[0];
		const headTokens = suffix[start] - suffix[from];
		const to = pickCut(turnCuts.slice(1), reached, force, (cut) => fits(headTokens + suffix[cut])) as number;
		end = start;
		if (fresh(from, to)) turn = { from, to };
	}
	if (!fresh(0, end) && !turn) return undefined;
	const summaryOf = async (part: readonly ContextItem[], lead: string): Promise<CustomMessage> => {
		throwIfAborted(ctx.signal, aborted);
		const text = budget.summarize
			? await budget.summarize(part, ctx)
			: await defaultSummarize(part, ctx, scaled.reserveTokens, window);
		throwIfAborted(ctx.signal, aborted);
		if (typeof text !== "string" || text.trim() === "")
			throw new TauError("compaction_failed", "Editable context summary came back empty");
		const content = `${lead} (older items were replaced by it):\n\n${text.trim()}`;
		return { role: "custom", customType: EDITABLE_SUMMARY_TYPE, content, display: false, timestamp: Date.now() };
	};
	const older = items.slice(0, end);
	const result: ContextItem[] = fresh(0, end) ? [await summaryOf(older, "Summary of earlier working context")] : older;
	if (turn)
		result.push(
			...items.slice(end, turn.from),
			await summaryOf(items.slice(turn.from, turn.to), "Summary of earlier work on the current request"),
			...items.slice(turn.to),
		);
	else result.push(...items.slice(end));
	if (itemTokens(result) >= itemTokens(items))
		throw new TauError("compaction_failed", "Editable context summary did not shrink the working copy");
	return result;
}
