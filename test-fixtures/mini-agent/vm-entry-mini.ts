// 裸引擎冒烟 fixture（P94）：独立打包的 MiniAgent（mini.ts，第二个 LoopDriver）在 QuickJS 里答一问。
// 只从 mini.ts 和内核的具体模块导入——不碰 index.ts / agent.ts，bundle 里就没有标准循环
// （smoke 用 esbuild metafile 核对）。流式文本、落盘（内存 SessionStore 的条目）和结算事件都交给 smoke 断言。

import { type AssistantMessage, emptyUsage } from "../../packages/kernel/src/messages.ts";
import type { Platform } from "../../packages/kernel/src/platform.ts";
import { InMemorySessionStore, SessionRecorder } from "../../packages/kernel/src/session.ts";
import type { ChatTransport } from "../../packages/kernel/src/transport.ts";
import { createIncrementalUtf8Decoder } from "../../packages/kernel/src/utf8.ts";
import { MiniAgent } from "./mini.ts";

const answer = "迷你循环答复 ☀️";

let requests = 0;
const transport: ChatTransport = () =>
	(async function* () {
		requests++;
		for (const delta of ["迷你", "循环答复", " ☀️"]) yield { type: "text_delta" as const, delta };
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: answer }],
			api: "script",
			provider: "fake",
			model: "fake-model",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: 1,
		};
		yield { type: "response_end" as const, message };
	})();

let state = 11;
const randomBytes: Platform["randomBytes"] = (length) => {
	const bytes = new Uint8Array(length);
	for (let i = 0; i < length; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		bytes[i] = state >>> 24;
	}
	return bytes;
};
const platform: Platform = {
	fetch: async () => {
		throw new Error("the transport answers; fetch is not used");
	},
	createUtf8Decoder: createIncrementalUtf8Decoder,
	randomBytes,
};

const globals = globalThis as typeof globalThis & { __RESULT?: string };
globals.__RESULT = "(pending)";
(async () => {
	const store = new InMemorySessionStore({ id: "mini", cwd: "/", timestamp: "2026-12-13T00:00:00.000Z" }, randomBytes);
	const agent = new MiniAgent({
		model: { id: "fake-model" },
		platform,
		transport,
		systemPrompt: "base",
		session: SessionRecorder.attach(store, null),
	});
	let streamed = "";
	const eventTypes: string[] = [];
	for await (const event of agent.prompt("问一句")) {
		eventTypes.push(event.type);
		if (event.type === "text_delta") streamed += event.delta;
	}
	const entries = await store.getEntries();
	if (new Set(entries.map((entry) => entry.id)).size !== entries.length) throw new Error("duplicate session entry id");
	const persisted = entries.filter((entry) => entry.type === "message").map((entry) => entry.message);
	const last = persisted[persisted.length - 1] as AssistantMessage;
	globals.__RESULT = JSON.stringify({
		streamed,
		requests,
		eventTypes,
		roles: agent.messages.map((message) => message.role).join(","),
		persistedRoles: persisted.map((message) => message.role).join(","),
		persistedText: last.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
		persistedStopReason: last.stopReason,
		idle: agent.isIdle,
	});
})().catch((error: unknown) => {
	globals.__RESULT = `ERROR: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
});
