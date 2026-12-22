// With the standard assembly's approval step: handing in an answer is not an action to approve, in any mode.
import assert from "node:assert/strict";
import { it } from "node:test";
import { createAssembly } from "@yophon/tau-assembly";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createDefaultPolicy, type PermissionMode } from "@yophon/tau-permissions";
import { createStructuredOutput, OUTPUT_TOOL } from "../src/index.ts";

const MODES: PermissionMode[] = ["read-only", "supervised", "ci", "accept-edits", "autonomous", "bypass"];

for (const mode of MODES) {
	it(`${mode}: the answer goes through without asking`, async () => {
		const output = createStructuredOutput();
		let asked = 0;
		const assembly = createAssembly({
			permissions: {
				policy: () => createDefaultPolicy({ mode }),
				ask: async () => {
					asked++;
					return false;
				},
			},
		});
		const registry = await assembly.load([output.extension], { strict: true });
		const transport = scriptedTransport([{ toolCalls: [{ name: OUTPUT_TOOL, arguments: { value: "red" } }] }]);
		const agent = assembly.createAgent({ model: { id: "m" }, transport, extensions: registry });
		assert.equal(await output.request(agent, "q", { schema: { type: "string" } }), "red");
		assert.equal(asked, 0);
	});
}
