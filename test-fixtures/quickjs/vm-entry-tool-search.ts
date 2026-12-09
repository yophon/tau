// 裸引擎冒烟 fixture（P64）：tool_search 的分词与 BM25 排序在 QuickJS 里跑中文、中英混合查询。
// 分词用到 Unicode 属性转义（\p{…}、\p{scx=…}）与 String.prototype.normalize，没有 Intl.Segmenter；
// 单独一个入口，不放进 vm-entry.ts（那个被当作内核最小入口量体积）。
// P65：排序分字段（名字、描述、服务说明）后的几条：整名、正好是名字、覆盖面、平分保序。
import { Bm25Ranker, createToolSearchDocument, tokenize } from "../../packages/ext-tool-search/src/index.ts";

const object = { type: "object", properties: {} } as const;
const documents = [
	{ name: "mcp__chat__search_history", description: "搜索聊天记录，按关键词查找以前的消息。" },
	{ name: "mcp__drive__list_files", description: "列出目录里的文件和文件夹。" },
	{ name: "mcp__github__list_issues", description: "List issues in a repository." },
].map((tool) => createToolSearchDocument({ ...tool, parameters: object }));

const ranker = new Bm25Ranker();
const top = (query: string) => ranker.rank(query, documents, 8)[0]?.name ?? null;

const peekaboo = { name: "mcp__peekaboo", instructions: "Peekaboo controls macOS apps by app name." };
const apps = [
	{ name: "mcp__peekaboo__see", description: "Capture the app window of the peekaboo app and describe the app." },
	{ name: "mcp__peekaboo__menu", description: "Click a menu item of an app." },
	{ name: "mcp__peekaboo__app", description: "Launch, quit, focus, or switch applications by name." },
	{ name: "mcp__dev-app__thread_read", description: "Read durable state and a timeline from any thread." },
	{ name: "mcp__peekaboo__image", description: "Take a screenshot of the screen, an app, or a window." },
	{ name: "mcp__peekaboo__window", description: "Move, resize, or close a window of an app." },
].map((tool) =>
	createToolSearchDocument(
		{ ...tool, parameters: object },
		tool.name.startsWith("mcp__peekaboo__") ? peekaboo : undefined,
	),
);
const firstApp = (query: string) => ranker.rank(query, apps, 1)[0]?.name ?? null;

// Twelve tools with the same description: every score ties and the order must stay the documents'. The ranker
// compares indexes rather than rely on sort being stable; both QuickJS builds here happen to sort stably too.
const twins = Array.from({ length: 12 }, (_, i) =>
	createToolSearchDocument({ name: `tool_${i}`, description: "Search the web.", parameters: object }),
);

const globals = globalThis as typeof globalThis & { __RESULT?: string };
globals.__RESULT = JSON.stringify({
	terms: tokenize("用GitHub搜索issues"),
	nfc: tokenize("café").join(","),
	chinese: top("查找聊天记录"),
	files: top("文件夹"),
	mixed: top("github 上的 issues"),
	none: ranker.rank("天气预报", documents, 8).length,
	wholeName: firstApp("peekaboo app"),
	exactName: firstApp("Thread_Read"),
	coverage: firstApp("screenshot window"),
	ties: ranker
		.rank("search", twins, 12)
		.map((match) => match.name.slice(5))
		.join(","),
});
