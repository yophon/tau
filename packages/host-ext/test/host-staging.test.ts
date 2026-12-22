// P95: a UiHost's registrations are staged with the extension (HostStaging.publish). A failed setup's
// never show, not even while it runs; unloading an extension leaves the commands, suffixes and
// first-wins flags as if it had never loaded; another extension's registrations are untouched.
import assert from "node:assert/strict";
import { it } from "node:test";
import { type ExtensionAPI, ExtensionRegistry, type InlineExtension } from "@yophon/tau-kernel";
import { createUiHost, type UiHostApi } from "../src/index.ts";

const command = (text: string) => ({ description: text, handler: () => text });

function extension(name: string, setup: (api: ExtensionAPI<UiHostApi>) => void): InlineExtension<UiHostApi> {
	return { name, factory: setup };
}

const a = extension("a.ts", (api) => {
	api.registerCommand("deploy", command("a"));
	api.registerFlag("verbose", { type: "boolean", default: false });
	api.registerWidget("status", { handler: () => "a" });
});
const b = extension("b.ts", (api) => {
	api.registerCommand("deploy", command("b"));
	api.registerFlag("verbose", { type: "boolean", default: true });
	api.registerShortcut("save", { key: "ctrl+s", description: "b", handler: () => undefined });
});
const c = extension("c.ts", (api) => {
	api.registerCommand("deploy", command("c"));
	api.registerWidget("status", { handler: () => "c" });
});

function snapshot(host: ReturnType<typeof createUiHost>) {
	return {
		commands: [...host.commands.entries()].map(([name, entry]) => `${name}=${entry.description}`),
		flags: [...host.flags.values()].map((flag) => `${flag.name}=${String(flag.default)}`),
		widgets: [...host.widgets.keys()],
		shortcuts: [...host.shortcuts.keys()],
	};
}

it("unloading B leaves the UiHost as if only A and C loaded", async () => {
	const host = createUiHost();
	const registry = await ExtensionRegistry.load<UiHostApi>([a, b, c], { host: host.points });
	assert.deepEqual(snapshot(host).commands, ["deploy=a", "deploy:1=b", "deploy:2=c"]);
	const warnings = [
		'Command "/deploy" conflicts with a.ts; it is registered under a numbered name',
		'Flag "--verbose" conflicts with a.ts',
		'Command "/deploy" conflicts with a.ts; it is registered under a numbered name',
	];
	assert.deepEqual(registry.warnings, warnings);
	await registry.unload("b.ts");
	assert.deepEqual(registry.warnings, warnings, "said once, not at every replay");

	const onlyHost = createUiHost();
	await ExtensionRegistry.load<UiHostApi>([a, c], { host: onlyHost.points });
	assert.deepEqual(snapshot(host), snapshot(onlyHost));

	await registry.unload("a.ts");
	assert.deepEqual(snapshot(host), { commands: ["deploy=c"], flags: [], widgets: ["status"], shortcuts: [] });
});

it("a failed setup's host registrations never show, even while it runs", async () => {
	const host = createUiHost();
	let during: ReturnType<typeof snapshot> | undefined;
	const registry = await ExtensionRegistry.load<UiHostApi>([a], { host: host.points });
	const { errors } = await registry.add([
		extension("broken.ts", (api) => {
			api.registerCommand("broken", command("broken"));
			api.registerFlag("verbose", { type: "boolean" });
			during = snapshot(host);
			throw new Error("boom");
		}),
	]);
	assert.equal(errors.length, 1);
	assert.deepEqual(during, snapshot(host));
	assert.deepEqual(snapshot(host).commands, ["deploy=a"]);
	assert.deepEqual(registry.warnings, [], "the failed setup's flag conflict is dropped");
});

it("a registration after publication joins at once and leaves with its extension", async () => {
	const host = createUiHost();
	let api!: ExtensionAPI<UiHostApi>;
	const registry = await ExtensionRegistry.load<UiHostApi>(
		[
			extension("late.ts", (extensionApi) => {
				api = extensionApi;
			}),
			c,
		],
		{ host: host.points },
	);
	api.registerCommand("deploy", command("late"));
	assert.deepEqual(snapshot(host).commands, ["deploy=c", "deploy:1=late"]);
	await registry.unload("late.ts");
	assert.deepEqual(snapshot(host).commands, ["deploy=c"]);
});
