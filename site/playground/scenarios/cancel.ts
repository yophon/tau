// Scenario 5: a tool that takes a few seconds. Press Cancel while it runs.
import { errorResult, type TauAbortSignal, type Tool, textResult } from "@yophon/tau-kernel";
import type { Scenario } from "../scenario.ts";

const PAGES = 8;

/** Wait `ms`, or until the signal fires. */
const pause = (ms: number, signal?: TauAbortSignal): Promise<void> =>
	new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			resolve();
		});
	});

/** A tool that works page by page, reports each page, and stops when its run is cancelled. */
const crawl: Tool = {
	name: "crawl",
	description: "Fetch the pages of a site.",
	parameters: { type: "object", properties: { site: { type: "string" } }, required: ["site"] },
	// The second argument fires when the run is cancelled; the third reports progress to the host.
	async execute(args, signal, onUpdate) {
		for (let page = 1; page <= PAGES; page++) {
			// The host receives this as a tool_update event. The model never sees it.
			onUpdate?.(`${String(args.site)}: page ${page} of ${PAGES}`);
			await pause(500, signal);
			// The kernel does not stop a running tool: the tool watches the signal and returns.
			// What it returns is recorded as its result, so say how far it got.
			if (signal?.aborted) return errorResult(`Stopped at page ${page} of ${PAGES}.`);
		}
		return textResult(`${PAGES} pages fetched.`);
	},
};

export const cancel: Scenario = {
	id: "cancel",
	title: { en: "Cancel", zh: "中途取消" },
	summary: {
		en: "The tool `crawl` runs for about four seconds. Press Cancel while it reports progress.",
		zh: "工具 `crawl` 要运行约四秒。在它报告进度的时候点“取消”。",
	},
	notes: {
		loop: {
			en: "Cancel fires the `AbortSignal` passed as `signal`. The tool sees it and returns, and its result is still recorded.",
			zh: "“取消”触发作为 `signal` 传入的 `AbortSignal`。工具看到信号后返回，它的结果照常记录。",
		},
		agent: {
			en: "Cancel calls `agent.abort()`. It only signals: the run still ends through `agent_end` and `agent_settled`.",
			zh: "“取消”调用 `agent.abort()`。它只发出信号：运行仍然经 `agent_end` 和 `agent_settled` 收尾。",
		},
	},
	prompt: "How many pages do the docs have?",
	replies: () => [
		{ text: "Let me crawl the site. ", toolCalls: [{ name: "crawl", arguments: { site: "docs" } }] },
		// Requested only when the run was not cancelled.
		`The docs have ${PAGES} pages.`,
	],
	tools: () => [crawl],
};
