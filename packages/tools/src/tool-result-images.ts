// The images tools return, converted and shrunk once as they enter the log (P43, pi
// normalizeToolResultImages, coding-agent agent-session.ts _afterToolCall; P77a, D77a: an extension
// here, the kernel no longer processes images). `read` and `@file` process their images already, but
// tools that produce images themselves (MCP servers, extensions, screenshot tools) hand back
// arbitrary base64 that would go into every later request; an oversized image makes the provider
// reject the whole conversation. pi runs the tool_result hooks, then normalizes; here a tool_result
// handler shrinks what the result has when it runs (a host registers it after the other tool_result
// handlers — the calling tool of a nested call gets that), and the tool result's message_end catches
// images a later handler added, before the result is logged. Each image is processed once.
import {
	decodeBase64,
	type Extension,
	type ImageContent,
	type ImageProcessor,
	type TextContent,
} from "@yophon/tau-kernel";

/** Image blocks already processed (or produced) by a normalization: never processed again. */
const processed = new WeakSet<object>();

async function normalize(
	content: (TextContent | ImageContent)[],
	images: ImageProcessor,
	seen?: WeakSet<object>,
): Promise<(TextContent | ImageContent)[]> {
	if (!content.some((block) => block.type === "image" && !seen?.has(block))) return content;
	const normalized: (TextContent | ImageContent)[] = [];
	let changed = false;
	for (const block of content) {
		if (block.type !== "image" || seen?.has(block)) {
			normalized.push(block);
			continue;
		}
		let result: Awaited<ReturnType<ImageProcessor["process"]>>;
		try {
			result = await images.process(decodeBase64(block.data), block.mimeType);
		} catch {
			seen?.add(block);
			normalized.push(block);
			continue;
		}
		if (!result.ok) {
			seen?.add(block);
			normalized.push(block);
			continue;
		}
		if (result.data === block.data && result.mimeType === block.mimeType && result.hints.length === 0) {
			seen?.add(block);
			normalized.push(block);
			continue;
		}
		const image: ImageContent = { type: "image", data: result.data, mimeType: result.mimeType };
		seen?.add(image);
		normalized.push(image);
		if (result.hints.length > 0) normalized.push({ type: "text", text: result.hints.join("\n") });
		changed = true;
	}
	return changed ? normalized : content;
}

/**
 * Images a tool returned, converted and shrunk (P43, pi normalizeToolResultImages; moved from the
 * kernel unchanged). An image the processor cannot handle is kept, as the tool produced it (pi).
 * Returns the original array when nothing changed.
 */
export function normalizeToolResultImages(
	content: (TextContent | ImageContent)[],
	images: ImageProcessor,
): Promise<(TextContent | ImageContent)[]> {
	return normalize(content, images);
}

/**
 * Converts and shrinks the images tool results carry before they are logged (P43; P77a: an
 * extension). tool_result, every call: what the result has after the handlers before it (register
 * this after them; a nested call's calling tool gets it). message_end of a toolResult message: images
 * added later, whatever the load order. Without it, results are logged as the tools return them.
 */
export function createToolResultImages(images: ImageProcessor): Extension {
	return (api) => {
		api.on("tool_result", async (event) => {
			const content = await normalize(event.content, images, processed);
			if (content === event.content) return undefined;
			// New content alone would drop structuredContent (pi): it still describes the same result.
			return {
				content,
				...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
			};
		});
		api.on("message_end", async (event) => {
			const message = event.message;
			if (message.role !== "toolResult") return undefined;
			const content = await normalize(message.content, images, processed);
			return content === message.content ? undefined : { message: { ...message, content } };
		});
	};
}
