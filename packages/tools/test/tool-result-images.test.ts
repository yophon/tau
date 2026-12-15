// P77a (D77a): tool result images shrunk by an extension, not the kernel. normalizeToolResultImages
// and the agent case moved from packages/kernel/test/base64-and-sse-fields.test.ts (assertions unchanged; the agent
// gets createToolResultImages where it had imageProcessor); the rest is what moving it out changed:
// load order, the tool_result event, nested calls, processing each image once.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentEvent,
	type Extension,
	ExtensionRegistry,
	encodeBase64,
	type ImageProcessor,
	type Tool,
	type ToolResultMessage,
} from "@yophon/tau-kernel";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import { createToolResultImages, normalizeToolResultImages } from "../src/index.ts";

const CONFIG = { baseUrl: "https://fake.test/v1", apiKey: "test-key", model: "fake-model", stallTimeoutMs: 0 };

/** A processor that shrinks PNGs to a marker, refuses GIFs and throws on BMPs; counts its calls. */
let processed = 0;
const processor: ImageProcessor = {
	async process(bytes, mimeType) {
		processed++;
		if (mimeType === "image/gif") return { ok: false, message: "no gif" };
		if (mimeType === "image/bmp") throw new Error("decoder crashed");
		if (mimeType === "image/png" && bytes.length > 3) {
			return { ok: true, data: encodeBase64(Uint8Array.from([1, 2, 3])), mimeType: "image/jpeg", hints: ["[resized]"] };
		}
		return { ok: true, data: encodeBase64(bytes), mimeType, hints: [] };
	},
};

const big = encodeBase64(Uint8Array.from([9, 9, 9, 9, 9]));
const shot: Tool = {
	name: "shot",
	description: "screenshot",
	parameters: { type: "object", properties: {} },
	execute: async () => ({ content: [{ type: "image" as const, data: big, mimeType: "image/png" }] }),
};
/** A tool_result handler that adds a big image to every result. */
const adder: Extension = (api) => {
	api.on("tool_result", (event) => ({
		content: [...event.content, { type: "image", data: big, mimeType: "image/png" }],
	}));
};

async function runShot(
	extensions: ExtensionRegistry | undefined,
	tools: Tool[] = [shot],
	tool = "shot",
): Promise<{ logged?: string[]; shown?: string[]; events: AgentEvent[] }> {
	const agent = new Agent(
		withCompat({
			config: CONFIG,
			platform: fakePlatform([makeSseResponse(toolCallTurn(tool, {})), makeSseResponse(textTurn("seen"))]),
			tools,
			...(extensions ? { extensions } : {}),
		}),
	);
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt("look")) events.push(event);
	const kinds = (content: ToolResultMessage["content"]) =>
		content.map((block) => (block.type === "image" ? block.mimeType : block.text));
	const result = agent.messages.find((message): message is ToolResultMessage => message.role === "toolResult");
	const shown = events.find((event) => event.type === "tool_result");
	return {
		...(result ? { logged: kinds(result.content) } : {}),
		...(shown?.type === "tool_result" ? { shown: kinds(shown.result.content) } : {}),
		events,
	};
}

describe("P43 → P77a: normalizeToolResultImages", () => {
	it("converts what the processor changes, keeps what it cannot handle (pi)", async () => {
		const small = encodeBase64(Uint8Array.from([7]));
		const content = [
			{ type: "text" as const, text: "shot" },
			{ type: "image" as const, data: big, mimeType: "image/png" },
			{ type: "image" as const, data: small, mimeType: "image/png" },
			{ type: "image" as const, data: "R0lG", mimeType: "image/gif" },
			{ type: "image" as const, data: "Qk0=", mimeType: "image/bmp" },
		];
		assert.deepEqual(await normalizeToolResultImages(content, processor), [
			{ type: "text", text: "shot" },
			{ type: "image", data: encodeBase64(Uint8Array.from([1, 2, 3])), mimeType: "image/jpeg" },
			{ type: "text", text: "[resized]" },
			content[2],
			content[3],
			content[4],
		]);
		const unchanged = [content[0], content[2]] as typeof content;
		assert.equal(await normalizeToolResultImages(unchanged, processor), unchanged, "same array when nothing changed");
	});
});

describe("P77a: createToolResultImages", () => {
	it("the agent logs tool result images normalized, including ones a tool_result handler adds", async () => {
		const registry = await ExtensionRegistry.load([adder, createToolResultImages(processor)]);
		assert.deepEqual((await runShot(registry)).logged, ["image/jpeg", "[resized]", "image/jpeg", "[resized]"]);
		assert.deepEqual((await runShot(undefined)).logged, ["image/png"], "no extension: kept as returned");
		const without = await ExtensionRegistry.load([adder]);
		assert.deepEqual((await runShot(without)).logged, ["image/png", "image/png"], "no extension: kept as returned");
	});

	it("an image added by a handler loaded later (a project extension) is shrunk at message_end; the event shows the logged result", async () => {
		const registry = await ExtensionRegistry.load([createToolResultImages(processor)]);
		await registry.add([adder]);
		const run = await runShot(registry);
		assert.deepEqual(run.logged, ["image/jpeg", "[resized]", "image/jpeg", "[resized]"]);
		assert.deepEqual(run.shown, run.logged);
	});

	it("each image is processed once, though both hooks see it", async () => {
		const registry = await ExtensionRegistry.load([adder, createToolResultImages(processor)]);
		processed = 0;
		await runShot(registry);
		assert.equal(processed, 2, "the tool's image and the added one");
	});

	it("a nested call (ctx.executeTool) hands its caller the shrunk images", async () => {
		let nested: string[] = [];
		const caller: Tool = {
			name: "caller",
			description: "calls shot",
			parameters: { type: "object", properties: {} },
			execute: async (_args, _signal, _onUpdate, ctx) => {
				const outcome = await ctx?.executeTool?.("shot", {});
				nested = (outcome?.result.content ?? []).map((block) => (block.type === "image" ? block.mimeType : block.text));
				return { content: [{ type: "text", text: "called" }] };
			},
		};
		const registry = await ExtensionRegistry.load([createToolResultImages(processor)]);
		await runShot(registry, [shot, caller], "caller");
		assert.deepEqual(nested, ["image/jpeg", "[resized]"]);
	});

	it("structured content stays when the images change", async () => {
		const structured: Tool = {
			...shot,
			execute: async () => ({
				content: [{ type: "image" as const, data: big, mimeType: "image/png" }],
				structuredContent: { width: 5 },
			}),
		};
		let seen: unknown;
		const registry = await ExtensionRegistry.load([
			createToolResultImages(processor),
			(api) => {
				api.on("tool_result", (event) => {
					seen = event.structuredContent;
					return undefined;
				});
			},
		]);
		await runShot(registry, [structured]);
		assert.deepEqual(seen, { width: 5 });
	});
});
