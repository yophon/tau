// 裸引擎冒烟 fixture（P67；P74 起压缩完全在内核外）：ext-compaction 的 createCompaction 在 QuickJS 里
// 做一次手动压缩、一次切分支的分支摘要（gopan 的助手在安卓 QuickJS 和服务器 qjs 里要用它）。
// 单独一个入口，不放进 vm-entry.ts（那个被当作内核最小入口量体积）；老引擎经 vm-entry-compaction-legacy.ts。
import { BRANCH_SUMMARY_PREAMBLE, createCompaction } from "../../packages/ext-compaction/src/index.ts";
import {
	Agent,
	type AssistantMessage,
	type ChatTransport,
	createIncrementalUtf8Decoder,
	ExtensionRegistry,
	emptyUsage,
	type Platform,
} from "../../packages/kernel/src/index.ts";
import { createTreeNavigation } from "../../packages/sessions/src/navigation.ts";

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

// 两轮对话；压缩切在第二轮中间（keepRecentTokens 1），所以有历史摘要和轮次前缀两次请求；再一次是分支摘要。
const answers = ["第一个回答", "第二个回答", "## Goal\n历史摘要", "## Original Request\n轮次前缀", "## Goal\n分支摘要"];
const systems: string[] = [];
let call = 0;
const transport: ChatTransport = (request) => {
	const system = request.messages[0];
	systems.push(system?.role === "system" && typeof system.content === "string" ? system.content.slice(0, 40) : "");
	const text = answers[call++] ?? "extra";
	return (async function* () {
		yield { type: "response_end" as const, message: reply(text) };
	})();
};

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
};

const compaction = createCompaction({ settings: { keepRecentTokens: 1 } });

const globals = globalThis as typeof globalThis & { __RESULT?: string };
globals.__RESULT = "(pending)";
(async () => {
	const agent = new Agent({
		// P70: the fake transport carries no labels; these are the ones the kernel used to default to.
		model: { id: "fake-model", provider: "openai-compat", api: "openai-completions" },
		platform,
		transport,
		extensions: await ExtensionRegistry.load([compaction.extension]),
	});
	for await (const _event of agent.prompt("第一个问题")) {
		// drain
	}
	for await (const _event of agent.prompt("第二个问题")) {
		// drain
	}
	const compacted = await compaction.compact(agent);
	const afterCompaction = agent.messages.map((message) => message.role).join(",");
	const kept = agent.extensionContext().sessionManager?.getBranch() ?? [];
	const firstAnswer = kept.find((entry) => entry.type === "message" && entry.message.role === "assistant");
	const summarizer = compaction.summarizer(agent);
	// P78: /tree's navigation is @yophon/tau-sessions' (the kernel keeps Agent.moveLeaf).
	const navigation = firstAnswer
		? await createTreeNavigation().navigate(agent, firstAnswer.id, summarizer ? { summarizer } : {})
		: undefined;
	const branch = agent.extensionContext().sessionManager?.getLeafEntry();
	globals.__RESULT = JSON.stringify({
		summary: compacted?.summary ?? null,
		afterCompaction,
		navigated: navigation?.cancelled === false,
		branchSummary: branch?.type === "branch_summary" ? branch.summary : null,
		preamble: BRANCH_SUMMARY_PREAMBLE,
		requests: call,
		systems,
	});
})().catch((error: unknown) => {
	globals.__RESULT = `ERROR: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
});
