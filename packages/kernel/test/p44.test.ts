// P44: commands registered again by the same extension, and command prompts with images. (P72: the
// subagent_start/subagent_stop case moved to packages/ext-subagents/test/p72.test.ts with the events;
// P77b: the form cases moved to packages/host-ext/test/ui-form.test.ts with ui-form.ts.)
import assert from "node:assert/strict";
import { test } from "node:test";
import { commandPromptContent, ExtensionRegistry } from "../src/index.ts";

test("the same extension registering a command name again replaces it; another extension's gets a suffix", async () => {
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.registerCommand("p", { description: "first", handler: () => "1" });
			api.registerCommand("p", { description: "second", hidden: true, handler: () => "2" });
		},
		(api) => {
			api.registerCommand("p", { description: "other", handler: () => "3" });
		},
	]);
	assert.deepEqual([...registry.commands.keys()].sort(), ["p:1", "p:2"]);
	assert.equal(registry.commands.get("p:1")?.description, "second");
	assert.equal(registry.commands.get("p:1")?.hidden, true);
	assert.equal(registry.commands.get("p:2")?.description, "other");
});

test("a command prompt with images becomes text followed by the images", () => {
	assert.equal(commandPromptContent({ text: "hi" }), "hi");
	assert.deepEqual(
		commandPromptContent({ text: "hi", images: [{ type: "image", data: "AA", mimeType: "image/png" }] }),
		[
			{ type: "text", text: "hi" },
			{ type: "image", data: "AA", mimeType: "image/png" },
		],
	);
});
