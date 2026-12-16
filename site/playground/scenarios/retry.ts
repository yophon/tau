// Scenario 3: the first model request fails, the second one succeeds.
import { createRetry } from "@yophon/tau-ext-retry";
import type { Scenario } from "../scenario.ts";

export const retry: Scenario = {
	id: "retry",
	title: { en: "Failure and retry", zh: "失败后重试" },
	summary: {
		en: "The first request fails with a rate limit. Whether a second request follows depends on the retry extension.",
		zh: "第一次请求因限流失败。会不会有第二次请求，取决于有没有装重试扩展。",
	},
	notes: {
		loop: {
			en: "The lightweight loop takes no extensions and does not retry: the failed reply ends the run.",
			zh: "轻量循环不接扩展，也不重试：这条出错的回复就是这次运行的结局。",
		},
		agent: {
			en: "With `@yophon/tau-ext-retry` the failed turn runs again after a wait. The retry events come through `onEvent`, not in the event stream.",
			zh: "装了 `@yophon/tau-ext-retry`，失败的那一轮等一会儿后重新运行。重试事件经 `onEvent` 回调送达，不在事件流里。",
		},
	},
	prompt: "How many notes do I have?",
	replies: () => [
		// A failed request. The retry extension judges a failure by its text, so it reads like a real one.
		{ error: "HTTP 429: rate limit exceeded" },
		"You have four notes.",
	],
	tools: () => [],
	extensions: (host) => [
		createRetry({
			// Up to 3 retries. The wait is real time (Platform.sleep): 600 ms here, 2000 ms by default.
			retry: { maxRetries: 3, baseDelayMs: 600 },
			onEvent: host.onRetryEvent,
		}).extension,
	],
};
