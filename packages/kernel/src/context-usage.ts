// Token estimation and context usage (P67: split out of compaction.ts, which moved to
// @yophon/tau-ext-compaction). Ported from pi 1.2.0 (packages/coding-agent/src/core/compaction/
// compaction.ts), with tau's CJK-aware weighting (P14). The kernel keeps it: getContextUsage(),
// read's allow_large and the footer read it whether or not a compactor is installed.
import type { AgentMessage, Usage } from "./messages.ts";
import { getCurrentSystemMessage, type SessionProjection } from "./projection.ts";
import type { SessionEntry } from "./session.ts";

export interface ContextUsageEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
}

export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function getAssistantUsage(message: AgentMessage): Usage | undefined {
	if (message.role !== "assistant") return undefined;
	if (message.stopReason === "aborted" || message.stopReason === "error" || message.stopReason === "pending") {
		return undefined;
	}
	return calculateContextTokens(message.usage) > 0 ? message.usage : undefined;
}

const ESTIMATED_IMAGE_CHARS = 4800;
const ESTIMATED_IMAGE_TOKENS = ESTIMATED_IMAGE_CHARS / 4;

/**
 * CJK-aware weighted token estimate. Deviation from pi's chars/4 heuristic (P14):
 * mainstream BPE tokenizers emit roughly one token per CJK character, so chars/4
 * undercounts Chinese/Japanese/Korean text 3-4x and delays compaction badly for
 * tau's primary audience. CJK-range characters count 1 token each; everything
 * else keeps pi's chars/4. Single pass, charCodeAt only (bare-engine friendly;
 * surrogate halves fall into the non-CJK bucket, which is fine for an estimate).
 */
export function estimateStringTokens(text: string): number {
	let cjk = 0;
	let other = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (
			(code >= 0x3000 && code <= 0x30ff) || // CJK punctuation, hiragana, katakana
			(code >= 0x3400 && code <= 0x4dbf) || // CJK extension A
			(code >= 0x4e00 && code <= 0x9fff) || // CJK unified ideographs
			(code >= 0xac00 && code <= 0xd7af) || // Hangul syllables
			(code >= 0xf900 && code <= 0xfaff) || // CJK compatibility ideographs
			(code >= 0xff00 && code <= 0xffef) // full/half-width forms
		) {
			cjk++;
		} else {
			other++;
		}
	}
	return cjk + Math.ceil(other / 4);
}

function contentTokens(content: string | { type: string; text?: string; data?: string }[]): number {
	if (typeof content === "string") return estimateStringTokens(content);
	let tokens = 0;
	for (const block of content) {
		if (block.type === "text" && block.text) tokens += estimateStringTokens(block.text);
		else if (block.type === "image") tokens += ESTIMATED_IMAGE_TOKENS;
	}
	return tokens;
}

function safeJsonStringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "undefined";
	} catch {
		return "[unserializable]";
	}
}

/** Estimate token count for one message (weighted heuristic, see estimateStringTokens). */
export function estimateTokens(message: AgentMessage): number {
	switch (message.role) {
		case "user":
		case "custom":
		case "toolResult":
			return contentTokens(message.content);
		case "assistant": {
			let tokens = 0;
			for (const block of message.content) {
				if (block.type === "text") tokens += estimateStringTokens(block.text);
				else if (block.type === "thinking") tokens += estimateStringTokens(block.thinking);
				else if (block.type === "toolCall")
					tokens += estimateStringTokens(block.name + safeJsonStringify(block.arguments));
			}
			return tokens;
		}
		case "compactionSummary":
		case "branchSummary":
			return estimateStringTokens(message.summary);
		case "system": {
			// pi estimateTokens: content, live sections, and the declared tools' JSON.
			let tokens = contentTokens(message.content);
			for (const section of Object.values(message.sections ?? {})) {
				if (section) tokens += estimateStringTokens(section);
			}
			if (message.toolsAdded) tokens += estimateStringTokens(safeJsonStringify(message.toolsAdded));
			return tokens;
		}
	}
}

/** Estimate context tokens: last valid assistant usage + heuristic for trailing messages. */
export function estimateContextTokens(messages: readonly AgentMessage[]): ContextUsageEstimate {
	let usageInfo: { usage: Usage; index: number } | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const usage = getAssistantUsage(messages[i]);
		if (usage) {
			usageInfo = { usage, index: i };
			break;
		}
	}
	if (!usageInfo) {
		let estimated = 0;
		for (const message of messages) estimated += estimateTokens(message);
		return { tokens: estimated, usageTokens: 0, trailingTokens: estimated, lastUsageIndex: null };
	}
	const usageTokens = calculateContextTokens(usageInfo.usage);
	let trailingTokens = 0;
	for (let i = usageInfo.index + 1; i < messages.length; i++) trailingTokens += estimateTokens(messages[i]);
	return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: usageInfo.index };
}

/**
 * Estimate the projected context without trusting usage captured before a
 * later context edit or compaction on the branch (pi 1.2.0
 * estimateProjectedContextTokens): the kept tail of a compaction still carries
 * assistant usage from the pre-compaction context, and a /compact right below
 * the threshold would otherwise compact again on the next turn.
 */
export function estimateProjectedContextTokens(
	projection: SessionProjection,
	branchEntries: readonly SessionEntry[],
): ContextUsageEstimate {
	const estimate = estimateContextTokens(projection.messages);
	if (estimate.lastUsageIndex !== null) {
		let projectedMessageIndex = 0;
		let usageEntryId: string | undefined;
		for (const entry of projection.entries) {
			const nextMessageIndex = projectedMessageIndex + entry.messages.length;
			if (estimate.lastUsageIndex < nextMessageIndex) {
				usageEntryId = entry.sourceEntry.id;
				break;
			}
			projectedMessageIndex = nextMessageIndex;
		}
		const usageEntryIndex = usageEntryId ? branchEntries.findIndex((entry) => entry.id === usageEntryId) : -1;
		let latestInvalidatingEntryIndex = -1;
		for (let i = branchEntries.length - 1; i >= 0; i--) {
			const entry = branchEntries[i];
			if (entry.type === "context_edit" || entry.type === "compaction") {
				latestInvalidatingEntryIndex = i;
				break;
			}
		}
		if (usageEntryIndex > latestInvalidatingEntryIndex) return estimate;
	}
	const currentSystem = getCurrentSystemMessage(projection.messages);
	let tokens = currentSystem ? estimateTokens(currentSystem) : 0;
	for (const message of projection.messages) {
		if (message.role !== "system") tokens += estimateTokens(message);
	}
	return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
}

/**
 * What Agent.getContextUsage() returns: the estimate, the model's window, and the tokens a
 * compaction keeps free at that window (the compactor's reserveTokens; absent without one).
 */
export type ContextUsage = ContextUsageEstimate & { contextWindow?: number; reserveTokens?: number };
