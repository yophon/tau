// Every text of the page that is not part of a scenario, in both languages.
export type Lang = "en" | "zh";

const en = {
	scenarios: "Scenario",
	run: "Run",
	cancel: "Cancel",
	reset: "Reset",
	prompt: "The user asks",
	loopTitle: "Lightweight loop",
	agentTitle: "Agent",
	answer: "Answer",
	answerEmpty: "The answer appears here as its text streams in.",
	events: "Events received",
	eventsEmpty: "Press Run. The same scenario runs in both columns.",
	callback: "callback",
	callbackHint: "Delivered through an extension's callback, not in the event stream.",
	approvalQuestion: "Allow this call?",
	approvalRisk: "risk",
	allow: "Allow",
	decline: "Decline",
	result: "Result",
	idle: "Not run yet.",
	running: "Running…",
	answered: "Answered.",
	failed: "Failed: ",
	cancelled: "Cancelled.",
	threw: "The run threw: ",
	requests: "model requests",
	source: "This scenario's source",
	offline:
		"Everything here runs in your browser on the real kernel. The model is `scriptedTransport` from `@yophon/tau-kernel/testing`: the playground sends no network request and needs no API key.",
};

const zh: typeof en = {
	scenarios: "场景",
	run: "运行",
	cancel: "取消",
	reset: "重置",
	prompt: "用户的提问",
	loopTitle: "轻量循环",
	agentTitle: "Agent",
	answer: "回答",
	answerEmpty: "回答的文字流出时显示在这里。",
	events: "收到的事件",
	eventsEmpty: "点“运行”。同一个场景会在两栏里各跑一遍。",
	callback: "回调",
	callbackHint: "经扩展的回调送达，不在事件流里。",
	approvalQuestion: "允许这次调用吗？",
	approvalRisk: "风险",
	allow: "允许",
	decline: "拒绝",
	result: "结果",
	idle: "还没有运行。",
	running: "运行中…",
	answered: "已回答。",
	failed: "失败：",
	cancelled: "已取消。",
	threw: "运行抛出了错误：",
	requests: "模型请求次数",
	source: "这个场景的源码",
	offline:
		"这里的一切都在你的浏览器里运行，用的是真正的内核。模型是 `@yophon/tau-kernel/testing` 的 `scriptedTransport`：实验台不发任何网络请求，也不需要密钥。",
};

export type Strings = typeof en;

export const STRINGS: Record<Lang, Strings> = { en, zh };
