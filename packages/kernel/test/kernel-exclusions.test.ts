// P79 (D79): what left the kernel. session_before_fork and session_before_switch are
// @yophon/tau-sessions' (createTreeNavigation's extension defines them,
// packages/sessions/test/navigation.test.ts), thinking_level_select is @yophon/tau-host-ext's
// (packages/host-ext/test/host-ext.test.ts), truncateMiddle and limitToolText are
// @yophon/tau-ext-mcp-http's (packages/ext-mcp-http/test/result.test.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent } from "../src/agent.ts";
import { ExtensionRegistry, isKernelEvent } from "../src/extensions.ts";
import * as kernel from "../src/index.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, textTurn } from "./helpers.ts";

const MOVED_EVENTS = ["session_before_fork", "session_before_switch", "thinking_level_select"];

describe("P79: host events, MCP truncation and queue compatibility", () => {
	it("the three events are not kernel events: unowned until a package defines them", async () => {
		for (const name of MOVED_EVENTS) assert.equal(isKernelEvent(name), false, name);
		const subscriber = (api: kernel.ExtensionAPI) => {
			for (const name of MOVED_EVENTS) api.on(name as never, () => undefined);
		};
		const bare = await ExtensionRegistry.load([subscriber]);
		assert.deepEqual(bare.undefinedEvents().sort(), [...MOVED_EVENTS].sort());
		for (const name of MOVED_EVENTS) assert.equal(bare.channel(name as never), undefined, name);

		const defined = await ExtensionRegistry.load([
			{
				name: "owner",
				factory: (api) => {
					for (const name of MOVED_EVENTS) assert.ok(api.defineEvent(name as never), name);
				},
			},
			subscriber,
		]);
		assert.deepEqual(defined.warnings, []);
		assert.deepEqual(defined.undefinedEvents(), []);
		for (const name of MOVED_EVENTS) {
			assert.equal(defined.eventOwner(name), "owner");
			assert.equal(defined.channel(name as never)?.handlers().length, 1, name);
		}
		for (const name of [
			"runSessionBeforeFork",
			"runSessionBeforeSwitch",
			"runThinkingLevelSelectBefore",
			"notifyThinkingLevelSelected",
		]) {
			assert.equal(name in defined, false, name);
		}
	});

	it("the kernel's exports have no truncateMiddle or limitToolText", () => {
		assert.equal("truncateMiddle" in kernel, false);
		assert.equal("limitToolText" in kernel, false);
	});

	it("can clear each queue independently or return both together", async () => {
		const agent = new Agent(
			withCompat({
				config: { baseUrl: "https://fake.test/v1", model: "fake" },
				platform: fakePlatform([makeSseResponse(textTurn("ok"))]),
			}),
		);
		const texts = (messages: readonly { content: unknown }[]) => messages.map((message) => message.content);
		let checked = false;
		for await (const event of agent.prompt("go")) {
			if (event.type !== "assistant_message" || checked) continue;
			checked = true;
			await agent.steer("drop");
			await agent.followUp("later");
			assert.deepEqual(texts(agent.clearSteeringQueue()), ["drop"]);
			const first = agent.clearQueue();
			assert.deepEqual([texts(first.steering), texts(first.followUp)], [[], ["later"]]);
			await agent.steer("now");
			await agent.followUp("drop");
			assert.deepEqual(texts(agent.clearFollowUpQueue()), ["drop"]);
			const second = agent.clearQueue();
			assert.deepEqual([texts(second.steering), texts(second.followUp)], [["now"], []]);
			assert.equal(await agent.steer("steered"), "queued");
			assert.equal(await agent.followUp("followed"), "queued");
			assert.equal(agent.hasQueuedMessages(), true);
			const { steering, followUp } = agent.clearQueue();
			assert.deepEqual([texts(steering), texts(followUp)], [["steered"], ["followed"]]);
		}
		assert.ok(checked);
		assert.equal(agent.hasQueuedMessages(), false);
	});
});
