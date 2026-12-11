// P78 (D78): commands are @yophon/tau-host-ext's. The pure ES extension packages register theirs
// only where a host gives host-ext's points (registerCommand?.(…)); without them they load as
// before, register no command and report nothing. The CLI's own built-ins do the same.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createLoopDetectionExtension } from "@yophon/tau-ext-loop-detection";
import { createLspExtension } from "@yophon/tau-ext-lsp";
import { createMemoryExtension, fileSystemMemoryStore } from "@yophon/tau-ext-memory";
import { createResourcesExtension } from "@yophon/tau-ext-resources";
import { createSubagentsExtension } from "@yophon/tau-ext-subagents";
import { createUiHost, type UiHostApi, uiHostOf } from "@yophon/tau-host-ext";
import { NodeFileSystem } from "@yophon/tau-host-node";
import {
	Agent,
	type ChatStreamEvent,
	type ChatTransport,
	type Extension,
	ExtensionRegistry,
	emptyUsage,
	userContentText,
} from "@yophon/tau-kernel";
import { createMcpServers } from "../../ext-mcp-http/src/index.ts";
import { HookRunner } from "../src/hooks.ts";
import { createHooksExtension } from "../src/hooks-extension.ts";
import { createSchedulerExtension } from "../src/loop.ts";
import { createStatusLineExtension } from "../src/statusline.ts";

function packages(): Extension[] {
	const dir = mkdtempSync(join(tmpdir(), "tau-p78-"));
	const runner = new HookRunner({
		cwd: dir,
		permissionMode: () => "supervised",
		log: () => {},
		notifications: false,
		idleNotification: false,
	});
	return [
		createLoopDetectionExtension(),
		createLspExtension({ servers: {}, spawn: () => Promise.reject(new Error("no servers")) }).extension,
		createMcpServers({
			servers: [],
			platform: { sleep: () => Promise.resolve() },
			createTransport: () => {
				throw new Error("no servers");
			},
			clientInfo: { name: "tau", version: "0" },
		}).extension,
		createMemoryExtension({ store: fileSystemMemoryStore(new NodeFileSystem(dir)), getScope: () => undefined }),
		createResourcesExtension({ includeDefaults: false }),
		createSubagentsExtension({ directories: { user: [], project: [] } }),
		createHooksExtension(runner),
		createStatusLineExtension(dir),
	];
}

describe("P78: extension packages and host-ext's commands", () => {
	it("with host-ext's points their commands register as before", async () => {
		const registry = await ExtensionRegistry.load(packages(), { host: createUiHost().points });
		assert.deepEqual(registry.loadErrors, []);
		assert.deepEqual([...(uiHostOf(registry)?.commands.keys() ?? [])].sort(), [
			"agents",
			"hooks",
			"loop-detection",
			"lsp",
			"mcp",
			"memory",
			"remember",
			"skills",
			"statusline",
			"tasks",
		]);
	});

	it("without them they load, register no command and report nothing", async () => {
		const registry = await ExtensionRegistry.load(packages());
		assert.deepEqual(registry.loadErrors, []);
		assert.deepEqual(registry.warnings, []);
		assert.equal(uiHostOf(registry), undefined);
	});
});

describe("P78: /loop and commands", () => {
	const scripted: ChatTransport = () =>
		(async function* (): AsyncGenerator<ChatStreamEvent> {
			yield {
				type: "response_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					api: "x",
					provider: "x",
					model: "m",
					usage: emptyUsage(),
					stopReason: "stop",
					timestamp: 1,
				},
			};
		})();

	it("a scheduled prompt naming a command runs it through host-ext (a skill expands); an MCP prompt goes as text", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tau-p78-loop-"));
		let now = new Date(2026, 9, 21, 10, 0, 30).getTime();
		const handle = createSchedulerExtension({
			home: dir,
			cwd: dir,
			projectTrusted: () => false,
			now: () => now,
			tickMs: 5,
		});
		const commands: Extension<UiHostApi> = (api) => {
			api.registerCommand("skill:demo", {
				description: "a skill",
				handler: (args) => ({ action: "prompt", text: `SKILL ${args}` }),
			});
			api.registerCommand("mcp__srv__p", {
				description: "an MCP prompt",
				handler: () => ({ action: "prompt", text: "EXPANDED MCP" }),
			});
		};
		const registry = await ExtensionRegistry.load<UiHostApi>([handle.extension, commands], {
			host: createUiHost().points,
		});
		const agent = new Agent({ model: { id: "m" }, transport: scripted, extensions: registry });
		const sent: string[] = [];
		registry.attachHostActions({ submitPrompt: (content) => void sent.push(userContentText(content)) });
		try {
			await registry.notifySessionStart("startup", agent.extensionContext());
			const create = registry.tools.get("cron_create");
			assert.ok(create);
			await create.execute({ cron: "5 10 21 10 *", prompt: "/skill:demo go", recurring: false });
			await create.execute({ cron: "5 10 21 10 *", prompt: "/mcp__srv__p", recurring: false });
			now = new Date(2026, 9, 21, 10, 6).getTime();
			for (let i = 0; i < 20 && sent.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 20));
			assert.deepEqual(sent, ["SKILL go", "/mcp__srv__p"]);
		} finally {
			handle.dispose();
		}
	});
});
