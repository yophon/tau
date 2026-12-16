// Scenario 1: the model answers with text and calls no tool.
import type { Scenario } from "../scenario.ts";

export const answer: Scenario = {
	id: "answer",
	title: { en: "Plain answer", zh: "直接回答" },
	summary: {
		en: "The model answers with text. Both columns receive the same events in the same order.",
		zh: "模型直接回答一段文字。两栏收到的事件相同，顺序也相同。",
	},
	notes: {
		loop: {
			en: "`runLoop()` takes the question and yields events. It keeps nothing between calls: a host stores the messages itself.",
			zh: "`runLoop()` 接收提问并产出事件。两次调用之间它不保存任何东西，消息由宿主自己保存。",
		},
		agent: {
			en: "`agent.prompt()` yields the same event type. The Agent keeps the conversation in its session log.",
			zh: "`agent.prompt()` 产出的是同一种事件。对话保存在 Agent 的会话日志里。",
		},
	},
	prompt: "What is the capital of France?",
	// A string is a text reply. The page streams it a few characters at a time (chunkSize).
	replies: () => ["The capital of France is Paris."],
	tools: () => [],
};
