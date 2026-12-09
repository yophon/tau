// 裸引擎冒烟 fixture（P64）：tool_search 的分词与 BM25 排序在 QuickJS 里跑中文、中英混合查询。
// 分词用到 Unicode 属性转义（\p{…}、\p{scx=…}）与 String.prototype.normalize，没有 Intl.Segmenter；
// 单独一个入口，不放进 vm-entry.ts（那个被当作内核最小入口量体积）。
import { Bm25Ranker, createToolSearchDocument, tokenize } from "../../packages/ext-tool-search/src/index.ts";

const object = { type: "object", properties: {} } as const;
const documents = [
	{ name: "mcp__chat__search_history", description: "搜索聊天记录，按关键词查找以前的消息。" },
	{ name: "mcp__drive__list_files", description: "列出目录里的文件和文件夹。" },
	{ name: "mcp__github__list_issues", description: "List issues in a repository." },
].map((tool) => createToolSearchDocument({ ...tool, parameters: object }));

const ranker = new Bm25Ranker();
const top = (query: string) => ranker.rank(query, documents, 8)[0]?.name ?? null;

const globals = globalThis as typeof globalThis & { __RESULT?: string };
globals.__RESULT = JSON.stringify({
	terms: tokenize("用GitHub搜索issues"),
	nfc: tokenize("café").join(","),
	chinese: top("查找聊天记录"),
	files: top("文件夹"),
	mixed: top("github 上的 issues"),
	none: ranker.rank("天气预报", documents, 8).length,
});
