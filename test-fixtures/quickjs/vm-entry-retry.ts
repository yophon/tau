// 裸引擎冒烟 fixture（P76：重试和备用模型搬出内核）：ext-retry 的 createRetry 在 QuickJS 里接住一次
// 流到一半断掉的请求——界面已收到半句话——退避后重跑这一轮，失败那次移出上下文。
// 单独一个入口，不放进 vm-entry.ts（那个被当作内核最小入口量体积）。
import { createRetry } from "../../packages/ext-retry/src/index.ts";
import {
	Agent,
	type AssistantMessage,
	type ChatTransport,
	createIncrementalUtf8Decoder,
	ExtensionRegistry,
	emptyUsage,
	type Platform,
	TauError,
} from "../../packages/kernel/src/index.ts";

const reply = (text: string): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-completions",
	provider: "fake",
	model: "fake-model",
	usage: emptyUsage(),
	stopReason: "stop",
	timestamp: 1,
});

let call = 0;
const transport: ChatTransport = () =>
	(async function* () {
		if (call++ === 0) {
			yield { type: "text_delta" as const, delta: "半句" };
			throw new TauError("network_error", "Stream read failed: terminated (other side closed)");
		}
		yield { type: "text_delta" as const, delta: "重试成功" };
		yield { type: "response_end" as const, message: reply("重试成功") };
	})();

const sleeps: number[] = [];
const platform: Platform = {
	fetch: async () => {
		throw new Error("the transport answers; fetch is not used");
	},
	createUtf8Decoder: createIncrementalUtf8Decoder,
	randomBytes: (length) => {
		let state = 7;
		const bytes = new Uint8Array(length);
		for (let i = 0; i < length; i++) {
			state = (state * 1103515245 + 12345) & 0x7fffffff;
			bytes[i] = state & 0xff;
		}
		return bytes;
	},
	// 裸引擎没有计时器：记下要等多久，立刻放行。
	sleep: async (ms) => {
		sleeps.push(ms);
	},
};

const retryEvents: string[] = [];
const retry = createRetry({ onEvent: (event) => retryEvents.push(`${event.type}:${event.attempt}`) });

const globals = globalThis as typeof globalThis & { __RESULT?: string };
globals.__RESULT = "(pending)";
(async () => {
	const agent = new Agent({
		model: { id: "fake-model", provider: "openai-compat", api: "openai-completions" },
		platform,
		transport,
		extensions: await ExtensionRegistry.load([retry.extension]),
	});
	let streamed = "";
	for await (const event of agent.prompt("问题")) {
		if (event.type === "text_delta") streamed += event.delta;
	}
	const last = agent.messages.at(-1) as AssistantMessage;
	globals.__RESULT = JSON.stringify({
		streamed,
		requests: call,
		sleeps,
		retryEvents,
		lastStopReason: last.stopReason,
		roles: agent.messages.map((message) => message.role).join(","),
	});
})().catch((error: unknown) => {
	globals.__RESULT = `ERROR: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
});
