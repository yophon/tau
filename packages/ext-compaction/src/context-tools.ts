// Model-callable context tools (P87): inspect, prune, compact and recall tool outputs on the
// current branch through append-only context_edit entries (pi 0.87.0's mechanism, the kernel's
// ctx.appendContextEdit since P74). Placeholders that say how to get the output back follow Claude's
// context editing (clear_tool_uses) and OpenCode's dynamic context pruning; the summary comes from
// the model, no extra request. Deviation: nothing is kept in memory — what this extension manages
// is read back from the log, so reopening, branching and other sessions in the same registry see
// only their own branch. An edit is this extension's only when its replacement carries the
// structured `tauContextTools` record naming that edit's own target (projection reads only
// `content`, so the record never reaches the model); the placeholder text alone proves nothing.
import {
	type ContextEditableContent,
	type Extension,
	type ExtensionToolContext,
	errorResult,
	estimateTokens,
	type SessionEntry,
	type Tool,
	type ToolResult,
	type ToolResultMessage,
} from "@yophon/tau-kernel";
import { contextUsage } from "./usage.ts";

/**
 * Prefix of every placeholder this extension writes. Only a readable hint for the model and the
 * host: ownership is the structured record on the replacement, never this prefix.
 */
export const CONTEXT_EDIT_MARKER = "[tau:context ";

export interface ContextToolsOptions {
	/** Most characters one context_recall returns (default 8000; a call's maxChars can only lower it). */
	maxRecallChars?: number;
	/** Most characters of a context_compact summary (default 4000). */
	maxSummaryChars?: number;
	/** Most targets of one prune or compact (default 50). */
	maxTargets?: number;
	/**
	 * The host's trust: outputs of these tools may be recalled even when this extension never
	 * edited them (e.g. "read"). Default none: only entries it pruned or compacted.
	 */
	recallableTools?: readonly string[];
}

export interface ContextTools {
	/** Registers context_inspect, context_prune, context_compact and context_recall. */
	extension: Extension;
}

type State = "visible" | "pruned" | "compacted" | "redacted" | "out_of_context";
type Kind = "pruned" | "compacted";
type ResultEntry = SessionEntry & { type: "message"; message: ToolResultMessage };
type EditEntry = SessionEntry & { type: "context_edit" };

/**
 * A replacement this extension writes: the placeholder plus a provenance record tying it to its
 * target. The kernel stores the replacement as given; projection uses only `content`.
 */
interface OwnedReplacement {
	content: ContextEditableContent;
	tauContextTools: Provenance;
}
interface Provenance {
	kind: Kind;
	targetId: string;
}

interface Target {
	entry: ResultEntry;
	/** Edits on this branch written by this extension, and by anyone else. */
	ours: number;
	foreign: boolean;
	lastKind?: Kind;
	inContext: boolean;
}

const INSPECT_LIMIT = 50;

function text(value: string, details?: ToolResult["details"]): ToolResult {
	return { content: [{ type: "text", text: value }], ...(details !== undefined ? { details } : {}) };
}

/**
 * The kind of an edit this extension wrote, or undefined for anyone else's. Owned means: the
 * replacement carries a `tauContextTools` record whose kind is known and whose targetId is this
 * edit's own target, and its content is the single placeholder block of that kind. A host
 * redaction that merely starts with CONTEXT_EDIT_MARKER has no record and counts as foreign.
 */
function ownKind(edit: EditEntry): Kind | undefined {
	const replacement = edit.replacement;
	if (!replacement) return undefined;
	// Read as untrusted log data: any shape may be there.
	const record = (replacement as unknown as { tauContextTools?: Partial<Provenance> | null }).tauContextTools;
	if (!record || record.targetId !== edit.targetId) return undefined;
	const kind = record.kind;
	if (kind !== "pruned" && kind !== "compacted") return undefined;
	const content = replacement.content;
	const block = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
	const value = block?.type === "text" ? block.text : undefined;
	return value?.startsWith(`${CONTEXT_EDIT_MARKER}${kind}]`) ? kind : undefined;
}

/** A positive safe integer option, or its default; anything else is the host's bug. */
function positiveOption(name: string, value: number | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new RangeError(`createContextTools: ${name} must be a positive integer, got ${String(value)}`);
	}
	return value;
}

/** A tool argument that must be a safe integer of at least `min` (absent: `fallback`), or undefined. */
function integerArg(value: unknown, fallback: number, min: number): number | undefined {
	const n = value ?? fallback;
	return typeof n === "number" && Number.isSafeInteger(n) && n >= min ? n : undefined;
}

/** True when `index` falls between the two halves of a UTF-16 surrogate pair. */
function splitsPair(value: string, index: number): boolean {
	if (index <= 0 || index >= value.length) return false;
	const high = value.charCodeAt(index - 1);
	const low = value.charCodeAt(index);
	return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

/** The tool results of the current branch with their edit history, read fresh from the log. */
function scan(ctx: ExtensionToolContext): Map<string, Target> {
	const manager = ctx.sessionManager;
	const targets = new Map<string, Target>();
	if (!manager) return targets;
	for (const entry of manager.getBranch()) {
		if (entry.type === "message" && entry.message.role === "toolResult") {
			targets.set(entry.id, { entry: entry as ResultEntry, ours: 0, foreign: false, inContext: false });
		} else if (entry.type === "context_edit") {
			const target = targets.get(entry.targetId);
			if (!target) continue;
			const kind = ownKind(entry);
			if (kind) {
				target.ours++;
				target.lastKind = kind;
			} else target.foreign = true;
		}
	}
	for (const entry of manager.buildContextEntries()) {
		const target = targets.get(entry.id);
		if (target) target.inContext = true;
	}
	return targets;
}

function stateOf(target: Target): State {
	if (target.foreign) return "redacted";
	if (!target.inContext) return "out_of_context";
	return target.lastKind ?? "visible";
}

function originalText(message: ToolResultMessage): string {
	return message.content.map((block) => (block.type === "text" ? block.text : "[image]")).join("\n");
}

function needsAgent(ctx: ExtensionToolContext | undefined): string | undefined {
	return ctx?.sessionManager && ctx.appendContextEdit ? undefined : "Context tools need an agent's context";
}

/** Every target valid for an edit, or the reasons none is written. */
function resolveTargets(
	ctx: ExtensionToolContext,
	raw: unknown,
	max: number,
): { targets: Target[] } | { error: string } {
	if (!Array.isArray(raw) || raw.length === 0 || !raw.every((id) => typeof id === "string")) {
		return { error: "ids must be a non-empty array of entry ids (see context_inspect)" };
	}
	if (raw.length > max) return { error: `At most ${max} ids per call` };
	if (new Set(raw).size !== raw.length) return { error: "ids contains duplicates" };
	const known = scan(ctx);
	const problems: string[] = [];
	const targets: Target[] = [];
	for (const id of raw as string[]) {
		const target = known.get(id);
		if (!target) problems.push(`${id}: not a tool result on the current branch`);
		else if (target.foreign) problems.push(`${id}: edited by the host; left as it is`);
		else if (!target.inContext) problems.push(`${id}: no longer in the model's context`);
		else targets.push(target);
	}
	return problems.length > 0 ? { error: `Nothing changed. ${problems.join("; ")}` } : { targets };
}

async function edit(
	ctx: ExtensionToolContext,
	targets: Target[],
	kind: Kind,
	placeholder: (target: Target) => string,
): Promise<void> {
	// Content only, never an omission: the tool call keeps its result (pairing).
	for (const target of targets) {
		const targetId = target.entry.id;
		const replacement: OwnedReplacement = {
			content: [{ type: "text", text: placeholder(target) }],
			tauContextTools: { kind, targetId },
		};
		await ctx.appendContextEdit?.(targetId, replacement);
	}
}

const idsSchema = {
	type: "array",
	items: { type: "string" },
	description: "Entry ids of tool results, as context_inspect lists them",
};

/** The four context tools as one opt-in extension (P87). Stateless: every call reads the agent's log. */
export function createContextTools(options: ContextToolsOptions = {}): ContextTools {
	const maxRecall = positiveOption("maxRecallChars", options.maxRecallChars, 8000);
	const maxSummary = positiveOption("maxSummaryChars", options.maxSummaryChars, 4000);
	const maxTargets = positiveOption("maxTargets", options.maxTargets, 50);
	const tools = options.recallableTools ?? [];
	if (!Array.isArray(tools) || !tools.every((name) => typeof name === "string")) {
		throw new TypeError("createContextTools: recallableTools must be an array of tool names");
	}
	const recallable = new Set(tools);

	const inspect: Tool = {
		name: "context_inspect",
		effects: { changes: "nothing" },
		description:
			"List the tool results in your context on this branch: entry id, tool, size and state, plus overall context usage. Use the ids with context_prune, context_compact and context_recall.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute(_args, _signal, _onUpdate, ctx) {
			const missing = needsAgent(ctx);
			if (missing || !ctx) return errorResult(missing ?? "");
			const all = [...scan(ctx).values()];
			const shown = all.slice(-INSPECT_LIMIT);
			const items = shown.map((target) => {
				const message = target.entry.message;
				return {
					id: target.entry.id,
					tool: message.toolName,
					chars: originalText(message).length,
					tokens: estimateTokens(message),
					state: stateOf(target),
				};
			});
			const usage = contextUsage(ctx);
			const of = usage.contextWindow ? ` of ${usage.contextWindow}` : "";
			const newest = all.length > shown.length ? ` (newest ${shown.length} shown)` : "";
			const lines = items.map(
				(item) => `${item.id}  ${item.tool}  ${item.chars} chars ~${item.tokens} tokens  ${item.state}`,
			);
			const header = `Context: ~${usage.tokens} tokens${of}. Tool results: ${all.length}${newest}.`;
			return text([header, ...lines].join("\n"), {
				tokens: usage.tokens,
				...(usage.contextWindow !== undefined ? { contextWindow: usage.contextWindow } : {}),
				items,
			});
		},
	};

	const prune: Tool = {
		name: "context_prune",
		effects: { changes: "agent" },
		description:
			"Replace old tool outputs you no longer need with a short placeholder. The originals stay in the session; context_recall reads them back.",
		parameters: {
			type: "object",
			properties: { ids: idsSchema },
			required: ["ids"],
			additionalProperties: false,
		},
		async execute(args, _signal, _onUpdate, ctx) {
			const missing = needsAgent(ctx);
			if (missing || !ctx) return errorResult(missing ?? "");
			const resolved = resolveTargets(ctx, args.ids, maxTargets);
			if ("error" in resolved) return errorResult(resolved.error);
			const fresh = resolved.targets.filter((target) => target.lastKind !== "pruned");
			await edit(ctx, fresh, "pruned", (target) => {
				const { toolName } = target.entry.message;
				const size = originalText(target.entry.message).length;
				const hint = `call context_recall with id "${target.entry.id}" to read it.`;
				return `${CONTEXT_EDIT_MARKER}pruned] Output of ${toolName} (${size} chars) pruned; ${hint}`;
			});
			const ids = fresh.map((target) => target.entry.id);
			const list = ids.length > 0 ? `: ${ids.join(", ")}` : " (already pruned)";
			return text(`Pruned ${ids.length} tool result(s)${list}.`, { pruned: ids });
		},
	};

	const compact: Tool = {
		name: "context_compact",
		effects: { changes: "agent" },
		description:
			"Replace a group of tool outputs with your own summary of them. The first id carries the summary, the others point to it; the originals stay recallable.",
		parameters: {
			type: "object",
			properties: {
				ids: idsSchema,
				summary: { type: "string", description: "What the selected results said that you still need" },
			},
			required: ["ids", "summary"],
			additionalProperties: false,
		},
		async execute(args, _signal, _onUpdate, ctx) {
			const missing = needsAgent(ctx);
			if (missing || !ctx) return errorResult(missing ?? "");
			const summary = typeof args.summary === "string" ? args.summary.trim() : "";
			if (!summary) return errorResult("summary must be a non-empty string");
			if (summary.length > maxSummary) return errorResult(`summary is longer than ${maxSummary} characters`);
			const resolved = resolveTargets(ctx, args.ids, maxTargets);
			if ("error" in resolved) return errorResult(resolved.error);
			const [first] = resolved.targets;
			const ids = resolved.targets.map((target) => target.entry.id);
			await edit(ctx, resolved.targets, "compacted", (target) => {
				if (target === first) return `${CONTEXT_EDIT_MARKER}compacted] Summary of ${ids.join(", ")}: ${summary}`;
				const hint = `call context_recall with id "${target.entry.id}" for the original.`;
				return `${CONTEXT_EDIT_MARKER}compacted] Summarized with ${first.entry.id}; ${hint}`;
			});
			return text(`Compacted ${ids.length} tool result(s): ${ids.join(", ")}.`, { compacted: ids });
		},
	};

	const recall: Tool = {
		name: "context_recall",
		effects: { changes: "nothing" },
		description:
			"Read back the original output of a tool result you pruned or compacted (also after the conversation was compacted), in bounded slices.",
		parameters: {
			type: "object",
			properties: {
				id: { type: "string", description: "Entry id of the tool result" },
				offset: { type: "integer", minimum: 0, description: "Character offset to start from (default 0)" },
				maxChars: { type: "integer", minimum: 1, description: `Characters to return (at most ${maxRecall})` },
			},
			required: ["id"],
			additionalProperties: false,
		},
		async execute(args, _signal, _onUpdate, ctx) {
			const missing = needsAgent(ctx);
			if (missing || !ctx) return errorResult(missing ?? "");
			const id = typeof args.id === "string" ? args.id : "";
			const target = scan(ctx).get(id);
			if (!target) return errorResult(`${id}: not a tool result on the current branch`);
			if (target.foreign) return errorResult(`${id}: edited by the host; not recallable`);
			if (target.ours === 0 && !recallable.has(target.entry.message.toolName)) {
				return errorResult(`${id}: only pruned or compacted results can be recalled`);
			}
			const offset = integerArg(args.offset, 0, 0);
			if (offset === undefined) return errorResult("offset must be a non-negative integer");
			const want = integerArg(args.maxChars, maxRecall, 1);
			if (want === undefined) return errorResult("maxChars must be a positive integer");
			const original = originalText(target.entry.message);
			if (offset > original.length) return errorResult(`offset is past the end (${original.length} chars)`);
			// Offsets count UTF-16 units like String#length; a page never splits a surrogate pair, so
			// an offset inside one starts at the pair and a cut inside one ends before it (or after
			// it, when the pair alone is the page).
			const start = splitsPair(original, offset) ? offset - 1 : offset;
			let end = Math.min(original.length, start + Math.min(want, maxRecall));
			if (splitsPair(original, end)) end = end - 1 > start ? end - 1 : end + 1;
			const rest = original.length - end;
			const more = rest > 0 ? `\n[${rest} more chars; call again with offset ${end}]` : "";
			return text(`${original.slice(start, end)}${more}`, { id, offset: start, end, total: original.length });
		},
	};

	return {
		extension: (api) => {
			for (const tool of [inspect, prune, compact, recall]) api.registerTool(tool);
		},
	};
}
