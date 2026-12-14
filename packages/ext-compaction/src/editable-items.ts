// The editable working context's items (P89): parsing and checking what the model wrote, tool-pair
// repair, the per-turn meter and the model's instructions. From tau-freehand's transcript.ts and
// meter.ts (FreeHand's transcript.json and status line), rewritten for tau: objects are rebuilt from
// known fields only (host-only fields such as details, usage of tools and nestedCalls never pass
// through), system messages and tool declarations are refused, call ids must be unique within a reply,
// and repair follows the transports (shared/transform.ts): errored/aborted replies open no calls.
import {
	type AgentMessage,
	type AssistantMessage,
	emptyUsage,
	estimateContextTokens,
	type ImageContent,
	type JsonObject,
	type TextContent,
	type ToolResultMessage,
	type Usage,
} from "@yophon/tau-kernel";

export type ContextItem = Extract<AgentMessage, { role: "user" | "assistant" | "toolResult" | "custom" }>;

/** Lineage of an assistant reply written without one: matches no model, so transports drop its signatures. */
export const UNKNOWN_LINEAGE = "unknown";
export const MISSING_RESULT_TEXT = "[tau] no result: the call was interrupted or its result was removed";

/** Keys that would declare instructions or tools; those stay the host's. */
const DECLARATIONS = ["system", "systemPrompt", "tools", "toolsAdded", "toolsRemoved", "sections"];
const STOP_REASONS = new Set(["stop", "length", "toolUse", "error", "aborted"]);
const ASSISTANT_STRINGS = ["errorMessage", "responseId", "responseModel", "rawStopReason", "thinkingLevel"] as const;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refuseDeclarations(value: Json, where: string): void {
	const found = DECLARATIONS.filter((key) => key in value);
	if (found.length > 0) {
		throw new Error(`${where} has ${found.join(", ")}: the system prompt and tools are the host's, not editable here`);
	}
}

function textPart(part: Json, at: string, keepSignature: boolean): TextContent {
	if (typeof part.text !== "string") throw new Error(`${at} is a text part without a "text" string`);
	const out: TextContent = { type: "text", text: part.text };
	if (keepSignature && typeof part.textSignature === "string") out.textSignature = part.textSignature;
	return out;
}

/** Text and image parts; a bare string becomes one text part. */
function mediaParts(value: unknown, where: string): (TextContent | ImageContent)[] {
	if (typeof value === "string") return [{ type: "text", text: value }];
	if (!Array.isArray(value)) throw new Error(`${where}.content must be a string or an array of parts`);
	return value.map((part, index): TextContent | ImageContent => {
		const at = `${where}.content[${index}]`;
		if (!isObject(part)) throw new Error(`${at} is not an object`);
		if (part.type === "text") return textPart(part, at, false);
		if (part.type === "image") {
			if (typeof part.data !== "string" || !part.data || typeof part.mimeType !== "string" || !part.mimeType) {
				throw new Error(`${at} is an image part without non-empty "data" and "mimeType" strings`);
			}
			return { type: "image", data: part.data, mimeType: part.mimeType };
		}
		throw new Error(`${at} has type ${JSON.stringify(part.type)}; allowed here: text, image`);
	});
}

/** User-side content: a non-empty string stays a string; parts are checked. Empty content is refused. */
function userContent(value: unknown, where: string): string | (TextContent | ImageContent)[] {
	const content = typeof value === "string" ? value : mediaParts(value, where);
	if (content.length === 0) throw new Error(`${where}.content is empty`);
	return content;
}

function assistantParts(value: unknown, where: string, seen: Map<string, string>): AssistantMessage["content"] {
	if (typeof value === "string") return [{ type: "text", text: value }];
	if (!Array.isArray(value)) throw new Error(`${where}.content must be a string or an array of parts`);
	return value.map((part, index): AssistantMessage["content"][number] => {
		const at = `${where}.content[${index}]`;
		if (!isObject(part)) throw new Error(`${at} is not an object`);
		if (part.type === "text") return textPart(part, at, true);
		if (part.type === "thinking") {
			if (typeof part.thinking !== "string") throw new Error(`${at} is a thinking part without a "thinking" string`);
			return {
				type: "thinking",
				thinking: part.thinking,
				...(typeof part.thinkingSignature === "string" ? { thinkingSignature: part.thinkingSignature } : {}),
				...(part.redacted === true ? { redacted: true } : {}),
			};
		}
		if (part.type === "toolCall") {
			if (typeof part.id !== "string" || !part.id || typeof part.name !== "string" || !part.name) {
				throw new Error(`${at} is a toolCall without non-empty "id" and "name" strings`);
			}
			const first = seen.get(part.id);
			if (first) throw new Error(`${at} repeats tool call id ${JSON.stringify(part.id)} (first at ${first})`);
			seen.set(part.id, at);
			let args: unknown = part.arguments ?? {};
			if (typeof args === "string") {
				try {
					args = JSON.parse(args);
				} catch {
					throw new Error(`${at}.arguments is a string that is not JSON`);
				}
			}
			if (!isObject(args)) throw new Error(`${at}.arguments must be an object`);
			return {
				type: "toolCall",
				id: part.id,
				name: part.name,
				arguments: args as JsonObject,
				...(typeof part.argumentsError === "string" ? { argumentsError: part.argumentsError } : {}),
				...(typeof part.thoughtSignature === "string" ? { thoughtSignature: part.thoughtSignature } : {}),
			};
		}
		throw new Error(`${at} has type ${JSON.stringify(part.type)}; allowed here: text, thinking, toolCall`);
	});
}

function count(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** A well-formed Usage, copied; anything else counts as none. */
function usageOf(value: unknown): Usage {
	if (!isObject(value) || !isObject(value.cost)) return emptyUsage();
	const { cost } = value;
	const fields = [value.input, value.output, value.cacheRead, value.cacheWrite, value.totalTokens];
	const costs = [cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total];
	if (![...fields, ...costs].every(count)) return emptyUsage();
	const [input, output, cacheRead, cacheWrite, totalTokens] = fields as number[];
	const [ci, co, cr, cw, total] = costs as number[];
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		...(count(value.reasoning) ? { reasoning: value.reasoning } : {}),
		totalTokens,
		cost: { input: ci, output: co, cacheRead: cr, cacheWrite: cw, total },
	};
}

function normalizeItem(
	raw: unknown,
	index: number,
	calls: Map<string, string>,
	names: Map<string, string>,
): ContextItem {
	const where = `items[${index}]`;
	if (!isObject(raw)) throw new Error(`${where} is not an object`);
	refuseDeclarations(raw, where);
	const timestamp = typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp) ? raw.timestamp : Date.now();
	switch (raw.role) {
		case "user":
			return { role: "user", content: userContent(raw.content, where), timestamp };
		case "custom":
			return {
				role: "custom",
				customType: typeof raw.customType === "string" && raw.customType ? raw.customType : "editable_note",
				content: userContent(raw.content, where),
				display: raw.display === true,
				timestamp,
			};
		case "toolResult": {
			if (typeof raw.toolCallId !== "string" || !raw.toolCallId) {
				throw new Error(`${where} is a toolResult without a non-empty "toolCallId" string`);
			}
			const toolName = typeof raw.toolName === "string" && raw.toolName ? raw.toolName : names.get(raw.toolCallId);
			return {
				role: "toolResult",
				toolCallId: raw.toolCallId,
				toolName: toolName ?? UNKNOWN_LINEAGE,
				content: mediaParts(raw.content ?? [], where),
				isError: raw.isError === true,
				timestamp,
			};
		}
		case "assistant": {
			const content = assistantParts(raw.content, where, calls);
			for (const part of content) if (part.type === "toolCall") names.set(part.id, part.name);
			const hasCalls = content.some((part) => part.type === "toolCall");
			const lineage = (key: "api" | "provider" | "model") =>
				typeof raw[key] === "string" && raw[key] ? (raw[key] as string) : UNKNOWN_LINEAGE;
			const item: AssistantMessage = {
				role: "assistant",
				content,
				api: lineage("api"),
				provider: lineage("provider"),
				model: lineage("model"),
				usage: usageOf(raw.usage),
				stopReason: STOP_REASONS.has(raw.stopReason as string)
					? (raw.stopReason as AssistantMessage["stopReason"])
					: hasCalls
						? "toolUse"
						: "stop",
				timestamp,
			};
			for (const key of ASSISTANT_STRINGS) if (typeof raw[key] === "string") item[key] = raw[key] as string;
			if (count(raw.durationMs)) item.durationMs = raw.durationMs;
			return item;
		}
		case "system":
			throw new Error(`${where} has role "system": the system prompt and tools are the host's, not editable here`);
		default:
			throw new Error(`${where} has role ${JSON.stringify(raw.role)}; allowed: user, assistant, toolResult, custom`);
	}
}

/**
 * Parse edited items: `{ "items": [...] }` or a bare array, in tau's message format. Content may be a
 * plain string; missing assistant fields get defaults. Throws an Error naming the first problem.
 */
export function parseItems(text: string): ContextItem[] {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (error) {
		throw new Error(`not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (isObject(data)) refuseDeclarations(data, "the file");
	const list = Array.isArray(data) ? data : isObject(data) ? data.items : undefined;
	if (!Array.isArray(list)) throw new Error('expected an object with an "items" array, or an array');
	const names = new Map<string, string>();
	// Some providers restart call ids at call_0 in each reply. Only siblings share a namespace.
	return list.map((raw, index) => normalizeItem(raw, index, new Map(), names));
}

/**
 * A log message as the working copy holds it: rebuilt from known fields like an edit, so host-only
 * ones (a result's details, usage, nestedCalls, a custom message's details) stay in the log. A
 * message the edit format refuses (empty content, say) loses only those fields. New object.
 */
export function logItem(message: ContextItem): ContextItem {
	try {
		return normalizeItem(message, 0, new Map(), new Map());
	} catch {
		const copy = JSON.parse(JSON.stringify(message)) as ContextItem & Json;
		for (const key of ["details", "usage", "nestedCalls", "durationMs"])
			if (message.role !== "assistant") delete copy[key];
		return copy;
	}
}

/**
 * Each reply is followed by its tool results. The input stays untouched. Results that
 * answer no open call there (orphans, duplicates, results of errored/aborted replies, which
 * transports skip) are dropped; calls left without one get an error stand-in.
 */
export function repairPairs(items: readonly ContextItem[]): ContextItem[] {
	const out: ContextItem[] = [];
	let open: { id: string; name: string; timestamp: number }[] = [];
	const close = () => {
		for (const call of open) {
			out.push({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: MISSING_RESULT_TEXT }],
				isError: true,
				timestamp: call.timestamp,
			} satisfies ToolResultMessage);
		}
		open = [];
	};
	for (const item of items) {
		if (item.role === "toolResult") {
			const at = open.findIndex((call) => call.id === item.toolCallId);
			if (at !== -1) {
				open.splice(at, 1);
				out.push(item);
			}
			continue;
		}
		close();
		out.push(item);
		if (item.role === "assistant" && item.stopReason !== "error" && item.stopReason !== "aborted") {
			for (const part of item.content) {
				if (part.type === "toolCall") open.push({ id: part.id, name: part.name, timestamp: item.timestamp });
			}
		}
	}
	close();
	return out;
}

/** 1234567 → "1,234,567" without Intl (bare engines may not have it). */
function digits(value: number): string {
	return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * The meter line: turn, context estimate (the last reply's reported usage plus what came after it),
 * cumulative tokens of every reply in `messages`, cost when a transport priced it, elapsed time. Pass
 * the session's messages (its branch) as `messages`, so removed history still counts in the totals,
 * and what the next request sends as `context` (default `messages`); only the estimate reads it.
 */
export function meterLine(
	messages: readonly AgentMessage[],
	turn: number,
	elapsedMs: number,
	window?: number,
	context: readonly AgentMessage[] = messages,
): string {
	let input = 0;
	let cached = 0;
	let output = 0;
	let cost = 0;
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		const { usage } = message;
		input += usage.input + usage.cacheRead + usage.cacheWrite;
		cached += usage.cacheRead;
		output += usage.output;
		cost += usage.cost.total;
	}
	const tokens = estimateContextTokens(context).tokens;
	const of = window !== undefined && window > 0 ? ` / ${digits(window)}` : "";
	const price = cost > 0 ? ` | $${cost.toFixed(2)}` : "";
	const minutes = (Math.max(0, elapsedMs) / 60_000).toFixed(1);
	return (
		`[tau] turn ${turn} | context ~${digits(tokens)}${of} tokens | ` +
		`total in ${digits(input)} (cached ${digits(cached)}) out ${digits(output)}${price} | ${minutes} min elapsed`
	);
}

/** Instructions for the model: where its working context is and how editing it works. */
export function editableNotes(path?: string): string {
	const rules =
		'Format: {"items": [...]} (or a bare array) of tau messages with role user, assistant, toolResult or custom; ' +
		"content may be a plain string. The system prompt and tool declarations are not in it and cannot be changed there. " +
		"Keep each assistant toolCall followed by its toolResult (same toolCallId); unpaired ones are repaired. " +
		"Messages added after your edit are kept after it. If the provider rejects the edited history, " +
		"the last accepted version is restored and you are told why. Lines starting with [tau] come from the host.";
	if (path === undefined) {
		return `Your working context is a copy of the conversation the host may rewrite or trim between requests. ${rules}`;
	}
	return (
		`Your working context is editable: ${path} holds the history the next request sends. ` +
		`To drop, shorten or reorder history, edit that file with your file tools; the change applies from the next request. ${rules}`
	);
}
