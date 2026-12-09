// P49: the agent's context estimate carries the compactor's reserve (the read tool's allow_large
// moved to packages/tools/test/p49.test.ts with the tools, P68).

import assert from "node:assert/strict";
import { test } from "node:test";
import { createCompactor } from "../../ext-compaction/src/index.ts";
import { Agent } from "../src/index.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, textTurn } from "./helpers.ts";

test("the agent's context estimate carries the compaction reserve when it has a window", () => {
	const withWindow = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "m", contextWindow: 200_000 },
			platform: fakePlatform([makeSseResponse(textTurn("x"))]),
			// P67: the reserve is the compactor's.
			compactor: createCompactor(),
		}),
	);
	assert.equal(withWindow.getContextUsage().reserveTokens, 16_384);
	const without = new Agent(
		withCompat({ config: { baseUrl: "https://fake.test/v1", model: "m" }, platform: fakePlatform([]) }),
	);
	assert.equal(without.getContextUsage().reserveTokens, undefined);
});
