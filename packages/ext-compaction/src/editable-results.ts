// Oversized tool results in the editable working copy (P91, D91). API, for editable-context.ts:
//
//   const results = createEditableResults({ thresholdTokens?, maxPageChars? });
//   results.register(api)              // registers the paging tool (results.toolName, "read_tool_result")
//   results.preview(items, ctx)        // → items with giant results replaced by previews (new array; input untouched)
//
// Call preview() on the working copy before a request (after sync/adopt/repair, before the budget);
// a previewed item no longer matches its log entry, so a later call leaves it alone. The original
// stays in the session log; the model pages through it with the tool, by the entry id its preview
// names. Nothing is stored besides the log: both halves resolve the id against the current branch's
// projection at call time (reopening, branches and other sessions see only their own log).
//
// Eligible: a text-only tool result projected unchanged on the current branch (no context_edit of
// it: a host's redaction or a P87 prune stays as the host or model left it), not one of this tool's
// own pages, over the threshold. preview() only replaces a working item whose content still equals
// that entry's content (the meter's trailing "[tau]" parts aside, kept after the preview), so an
// edited item is never swapped for log text, and duplicate call ids resolve by content. The model's
// id is only a lookup key: the tool checks the same eligibility, so it reads nothing the threshold
// would not have previewed. Threshold: `thresholdTokens`, else 1/20 of the known window (at least
// 1000 tokens); with neither nothing is previewed and nothing is readable. Head-and-tail previews
// follow pi's output truncation; paging follows P87's context_recall (surrogate-safe slices).
import {
	type ExtensionAPI,
	type ExtensionContext,
	errorResult,
	type ReadonlySessionManager,
	type Tool,
	type ToolResultMessage,
} from "@yophon/tau-kernel";
import type { ContextItem } from "./editable-items.ts";

export interface EditableResultsOptions {
	/** Preview results over this many tokens (chars / 4); default 1/20 of the known window, at least 1000. */
	thresholdTokens?: number;
	/** Most characters one page returns (default 8000; never more than the threshold's characters). */
	maxPageChars?: number;
}

export interface EditableResults {
	/** Name of the paging tool register() adds. */
	readonly toolName: string;
	/** Register the paging tool. */
	register(api: ExtensionAPI): void;
	/** The working copy with eligible giant results previewed; unchanged items are the same objects. */
	preview(items: readonly ContextItem[], ctx: ExtensionContext): ContextItem[];
}

export const RESULT_PREVIEW_MARKER = "[tau:result ";
const TOOL_NAME = "read_tool_result";
const AUTO_MIN_TOKENS = 1000;
const PREVIEW_CHARS = 2000;

interface Source {
	/** The log entry: what the preview names and the tool reads. */
	id: string;
	callId: string;
	toolName: string;
	/** The text parts, as logged. */
	parts: string[];
	text: string;
}

const tokensOf = (text: string): number => Math.ceil(text.length / 4);

function positive(name: string, value: number | undefined): void {
	if (value !== undefined && !(Number.isSafeInteger(value) && value >= 1))
		throw new RangeError(`createEditableResults: ${name} must be a positive integer, got ${String(value)}`);
}

/** True when `index` falls between the two halves of a UTF-16 surrogate pair. */
function splitsPair(value: string, index: number): boolean {
	if (index <= 0 || index >= value.length) return false;
	const high = value.charCodeAt(index - 1);
	const low = value.charCodeAt(index);
	return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

/** Text parts of a text-only content, or undefined. */
function textParts(content: unknown): string[] | undefined {
	if (!Array.isArray(content) || content.length === 0) return undefined;
	const parts: string[] = [];
	for (const part of content) {
		if (part?.type !== "text" || typeof part.text !== "string") return undefined;
		parts.push(part.text);
	}
	return parts;
}

export function createEditableResults(options: EditableResultsOptions = {}): EditableResults {
	positive("thresholdTokens", options.thresholdTokens);
	positive("maxPageChars", options.maxPageChars);
	const maxPage = options.maxPageChars ?? 8000;

	const thresholdOf = (ctx: ExtensionContext): number | undefined => {
		if (options.thresholdTokens !== undefined) return options.thresholdTokens;
		const window = ctx.modelInfo?.contextWindow;
		return window !== undefined && Number.isFinite(window) && window > 0
			? Math.max(AUTO_MIN_TOKENS, Math.floor(window / 20))
			: undefined;
	};

	/** The eligible results of the current branch, read fresh from the log. */
	const sources = (manager: ReadonlySessionManager, threshold: number): Source[] => {
		const edited = new Set<string>();
		for (const entry of manager.getBranch()) if (entry.type === "context_edit") edited.add(entry.targetId);
		const out: Source[] = [];
		for (const { sourceEntry: entry, messages } of manager.buildSessionProjection().entries) {
			if (entry.type !== "message" || entry.message.role !== "toolResult" || edited.has(entry.id)) continue;
			const message: ToolResultMessage = entry.message;
			if (message.toolName === TOOL_NAME) continue;
			const parts = textParts(message.content);
			// What the projection shows must be the logged text itself (no edit applied).
			const shown = messages.length === 1 ? textParts((messages[0] as { content?: unknown }).content) : undefined;
			if (!parts || !shown || shown.length !== parts.length || shown.some((text, i) => text !== parts[i])) continue;
			const text = parts.join("\n");
			if (tokensOf(text) > threshold)
				out.push({ id: entry.id, callId: message.toolCallId, toolName: message.toolName, parts, text });
		}
		return out;
	};

	const previewText = (source: Source, threshold: number): string => {
		const total = source.text.length;
		const budget = Math.max(2, Math.min(PREVIEW_CHARS, Math.floor((threshold * 4) / 2)));
		let head = Math.ceil((budget * 2) / 3);
		if (splitsPair(source.text, head)) head--;
		let tail = total - Math.floor(budget / 3);
		if (splitsPair(source.text, tail)) tail++;
		const page = Math.min(maxPage, threshold * 4);
		const size = `${total} chars (~${tokensOf(source.text)} tokens)`;
		return (
			`${RESULT_PREVIEW_MARKER}preview] Output of ${source.toolName} is ${size}; only its start and end are shown. ` +
			`The full output stays in the session: call ${TOOL_NAME} with id ` +
			`"${source.id}" and an offset to read it in pages of up to ${page} chars.\n` +
			`${source.text.slice(0, head)}\n[... ${tail - head} chars omitted ...]\n${source.text.slice(tail)}`
		);
	};

	const preview = (items: readonly ContextItem[], ctx: ExtensionContext): ContextItem[] => {
		const manager = ctx.sessionManager;
		const threshold = thresholdOf(ctx);
		if (!manager || threshold === undefined) return [...items];
		const byCall = new Map<string, Source[]>();
		for (const source of sources(manager, threshold)) {
			const list = byCall.get(source.callId) ?? [];
			list.push(source);
			byCall.set(source.callId, list);
		}
		if (byCall.size === 0) return [...items];
		return items.map((item): ContextItem => {
			if (item.role !== "toolResult") return item;
			const candidates = byCall.get(item.toolCallId);
			const parts = candidates && textParts(item.content);
			if (!candidates || !parts) return item;
			// Same call id and the logged text unchanged; anything after it must be host lines (the meter).
			const source = candidates.find(
				(c) =>
					c.toolName === item.toolName &&
					parts.length >= c.parts.length &&
					c.parts.every((text, i) => parts[i] === text) &&
					parts.slice(c.parts.length).every((text) => text.startsWith("[tau]")),
			);
			if (!source) return item;
			const text = previewText(source, threshold);
			// A tiny opt-in threshold: a preview no shorter than the output would only add text.
			if (text.length >= source.text.length) return item;
			const extra = parts.slice(source.parts.length).map((line) => ({ type: "text" as const, text: line }));
			return { ...item, content: [{ type: "text", text }, ...extra] };
		});
	};

	const tool: Tool = {
		name: TOOL_NAME,
		effects: { changes: "nothing" },
		description:
			"Read a page of a large tool output that your context shows only as a preview (it names the id). The full output stays in the session.",
		parameters: {
			type: "object",
			properties: {
				id: { type: "string", description: "The id the preview names" },
				offset: { type: "integer", minimum: 0, description: "Character offset to start from (default 0)" },
				maxChars: { type: "integer", minimum: 1, description: `Characters to return (at most ${maxPage})` },
			},
			required: ["id"],
			additionalProperties: false,
		},
		async execute(args, _signal, _onUpdate, ctx) {
			const manager = ctx?.sessionManager;
			const threshold = ctx && thresholdOf(ctx);
			if (!manager || threshold === undefined) return errorResult(`${TOOL_NAME} needs an agent with a preview limit`);
			const id = typeof args.id === "string" ? args.id : "";
			const source = sources(manager, threshold).find((s) => s.id === id);
			if (!source) return errorResult(`${id}: not a previewed tool result on the current branch`);
			const offset = args.offset ?? 0;
			if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
				return errorResult("offset must be a non-negative integer");
			const page = Math.min(maxPage, threshold * 4);
			const want = args.maxChars ?? page;
			if (typeof want !== "number" || !Number.isSafeInteger(want) || want < 1)
				return errorResult("maxChars must be a positive integer");
			const { text } = source;
			if (offset > text.length) return errorResult(`offset is past the end (${text.length} chars)`);
			const start = splitsPair(text, offset) ? offset - 1 : offset;
			let end = Math.min(text.length, start + Math.min(want, page));
			if (splitsPair(text, end)) end = end - 1 > start ? end - 1 : end + 1;
			const rest = text.length - end;
			const more = rest > 0 ? `\n[${rest} more chars; call again with offset ${end}]` : "";
			return {
				content: [{ type: "text", text: `${text.slice(start, end)}${more}` }],
				details: { id, offset: start, end, total: text.length },
			};
		},
	};

	return { toolName: TOOL_NAME, register: (api) => api.registerTool(tool), preview };
}
