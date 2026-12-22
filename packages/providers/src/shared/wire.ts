// Small wire helpers shared by the protocols (P70: moved out of the kernel's openai.ts; public, for
// hosts that write their own transport).
import type { PlatformResponse } from "@yophon/tau-kernel";

/**
 * Removes unpaired UTF-16 surrogates, verbatim from pi utils/sanitize-unicode.ts:
 * they make many providers reject the JSON body. Paired surrogates (emoji) stay.
 */
export function sanitizeSurrogates(text: string): string {
	return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

/**
 * A tool result's text for the protocols without a field that marks a failure (both of OpenAI's): the
 * model reads it from the text, unless it already begins that way.
 */
export function toolResultText(text: string, isError: boolean): string {
	return isError && !/^\s*error\b/i.test(text) ? `Error: ${text}` : text;
}

/**
 * Tool call ids for Chat Completions replay, from pi's normalizeToolCallId:
 * Responses-style `call_id|item_id` ids are sanitized and held to 40 characters
 * (keeping calls that share a call_id distinct); OpenAI's own endpoint caps
 * plain ids at 40 too.
 */
export function normalizeToolCallId(id: string, provider: string): string {
	if (id.includes("|")) {
		const separatorIndex = id.indexOf("|");
		const callId = id.slice(0, separatorIndex).replace(/[^a-zA-Z0-9_-]/g, "_");
		const itemId = id.slice(separatorIndex + 1).replace(/[^a-zA-Z0-9_-]/g, "_");
		const combinedId = itemId.length > 0 ? `${callId}_${itemId}` : callId;
		if (combinedId.length <= 40) return combinedId;
		const hash = shortHash(id).slice(0, 8);
		const prefix = callId.slice(0, Math.max(1, 40 - hash.length - 1));
		return `${prefix}_${hash}`;
	}
	if (provider === "openai") return id.length > 40 ? id.slice(0, 40) : id;
	return id;
}

/** Fast non-cryptographic hash, verbatim from pi utils/hash.ts. */
export function shortHash(str: string): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < str.length; i++) {
		const ch = str.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
}

/**
 * Merge request-level header changes onto a header set (pi ProviderHeaders): a
 * string adds or replaces, null deletes; names compare case-insensitively.
 */
export function applyHeaderChanges(
	headers: Record<string, string>,
	changes: Record<string, string | null> | undefined,
): Record<string, string> {
	if (!changes) return headers;
	const result = { ...headers };
	for (const [name, value] of Object.entries(changes)) {
		for (const existing of Object.keys(result)) {
			if (existing.toLowerCase() === name.toLowerCase()) delete result[existing];
		}
		if (value !== null) result[name] = value;
	}
	return result;
}

/** A response's headers as a plain object (P40d), when the platform can list them; else empty. */
export function responseHeaders(response: PlatformResponse): Record<string, string> {
	const out: Record<string, string> = {};
	const headers = response.headers as
		| (PlatformResponse["headers"] & { forEach?: (callback: (value: string, key: string) => void) => void })
		| undefined;
	headers?.forEach?.((value, key) => {
		out[key] = value;
	});
	return out;
}
