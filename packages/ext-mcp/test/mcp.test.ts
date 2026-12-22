import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	Agent,
	type AgentEvent,
	type Extension,
	ExtensionRegistry,
	messageText,
	type PlatformResponse,
	textResult,
} from "@yophon/tau-kernel";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import {
	createMcpExtension,
	type McpExtensionOptions,
	type McpServerConfig,
	type McpServerStatus,
	StdioTransport,
} from "../src/index.ts";

const MOCK_SERVER = fileURLToPath(new URL("./mock-mcp-server.mjs", import.meta.url));
const mock = (name = "mock", extra: Partial<McpServerConfig> = {}): McpServerConfig => ({
	name,
	command: process.execPath,
	args: [MOCK_SERVER],
	...extra,
});

async function drain(events: AsyncGenerator<AgentEvent>): Promise<void> {
	for await (const _event of events) {
		// drain
	}
}

/** A session over the MCP extension; `settled()` waits until every server has a final status. */
async function session(
	servers: McpServerConfig[],
	responses: PlatformResponse[] = [],
	options: {
		extensions?: Extension[];
		startupWaitMs?: number;
		protocolNegotiation?: McpExtensionOptions["protocolNegotiation"];
	} = {},
) {
	const statuses: McpServerStatus[] = [];
	const requests: unknown[] = [];
	const registry = await ExtensionRegistry.load([
		createMcpExtension({
			servers,
			onStatus: (status) => statuses.push(status),
			startupWaitMs: options.startupWaitMs,
			...(options.protocolNegotiation ? { protocolNegotiation: options.protocolNegotiation } : {}),
		}),
		...(options.extensions ?? []),
	]);
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake-model" },
			platform: fakePlatform(responses, requests),
			extensions: registry,
		}),
	);
	await registry.notifySessionStart("startup", agent.extensionContext());
	const final = (server: string) =>
		statuses.findLast((status) => status.server === server && status.state !== "connecting");
	const settled = async () => {
		for (let i = 0; i < 250 && servers.some((server) => !final(server.name)); i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};
	const end = () => registry.notifySessionShutdown("quit", agent.extensionContext());
	return { registry, agent, statuses, requests, settled, final, end };
}

function wireTools(request: unknown): string[] {
	return ((request as { tools?: { function: { name: string } }[] }).tools ?? []).map((tool) => tool.function.name);
}

test("MCP stdio server tools are registered and callable; the first prompt waits for direct servers", async () => {
	const s = await session(
		[mock("mock", { env: { MOCK_INITIALIZE_DELAY_MS: "300" } })],
		[makeSseResponse(toolCallTurn("mcp__mock__echo", { text: "hello" })), makeSseResponse(textTurn("parent done"))],
	);
	try {
		// session_start returned before the (slow) server connected.
		assert.equal(s.registry.tools.has("mcp__mock__echo"), false);
		await drain(s.agent.prompt("use mcp"));
	} finally {
		await s.end();
	}
	assert.ok(wireTools(s.requests[0]).includes("mcp__mock__echo"), JSON.stringify(s.requests[0]));
	const toolResult = s.agent.messages.find((message) => message.role === "toolResult");
	assert.ok(toolResult?.role === "toolResult");
	assert.equal(messageText(toolResult), "mcp:hello");
	assert.equal(messageText(s.agent.messages.at(-1) ?? toolResult), "parent done");
});

test("a server that never answers does not hold the first prompt past the startup wait", async () => {
	const s = await session(
		[{ name: "silent", command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] }],
		[makeSseResponse(textTurn("no tools"))],
		{ startupWaitMs: 200 },
	);
	const started = Date.now();
	try {
		await drain(s.agent.prompt("go"));
	} finally {
		await s.end();
	}
	assert.ok(Date.now() - started < 5_000);
	assert.equal(messageText(s.agent.messages.at(-1) ?? s.agent.messages[0]), "no tools");
});

test("one unreachable server does not cost the others their tools; images reach the model (HF-12, P43)", async () => {
	const s = await session(
		[{ name: "broken", command: process.execPath, args: ["-e", "process.exit(3)"] }, mock()],
		[makeSseResponse(toolCallTurn("mcp__mock__snapshot", {})), makeSseResponse(textTurn("done"))],
	);
	try {
		await s.settled();
		assert.equal(s.final("broken")?.state, "offline");
		assert.equal(s.final("mock")?.state, "connected");
		assert.ok(s.registry.tools.has("mcp__mock__echo"));
		await drain(s.agent.prompt("snap"));
	} finally {
		await s.end();
	}
	const toolResult = s.agent.messages.find((message) => message.role === "toolResult");
	assert.ok(toolResult);
	assert.match(messageText(toolResult), /see image/);
	// pi: MCP images go to the model as images (they used to become placeholder text, HF-15).
	const image = (toolResult as { content: Array<{ type: string; mimeType?: string; data?: string }> }).content.find(
		(block) => block.type === "image",
	);
	assert.equal(image?.mimeType, "image/png");
	assert.ok((image?.data ?? "").length > 1000);
});

test("tools whose names sanitize alike both get a hash suffix (pi createMcpToolName)", async () => {
	const s = await session([mock()]);
	try {
		await s.settled();
		const names = [...s.registry.tools.keys()].filter((name) => name.startsWith("mcp__mock__a_b"));
		assert.equal(names.length, 2, names.join(","));
		for (const name of names) assert.match(name, /^mcp__mock__a_b_[0-9a-f]{8}$/);
		assert.notEqual(names[0], names[1]);
		const results = await Promise.all(names.map((name) => s.registry.tools.get(name)?.execute({})));
		assert.deepEqual(results.map((result) => (result?.content[0] as { text: string } | undefined)?.text).sort(), [
			"a-b",
			"a_b",
		]);
	} finally {
		await s.end();
	}
});

test("server names that differ only in - and _ clash; the second is reported", async () => {
	const s = await session([mock("my-srv"), mock("my_srv")]);
	try {
		await s.settled();
		assert.equal(s.final("my_srv")?.state, "offline");
		assert.match(s.final("my_srv")?.error ?? "", /server "my_srv" conflicts with "my-srv"/);
		assert.ok(s.registry.tools.has("mcp__my_srv__echo"), "the first server's tools");
	} finally {
		await s.end();
	}
});

test("exposure: deferred tools are not declared, the mcp_servers section lists the server, tool_search activates", async () => {
	const toolSearch: Extension = (api) => {
		api.registerTool({
			name: "tool_search",
			description: "search",
			parameters: { type: "object", properties: {} },
			exposure: "model-only",
			defaultActive: false,
			reachesTools: () => "all",
			execute: async () => textResult("searched"),
		});
	};
	const s = await session(
		[
			mock("docs", {
				exposure: "deferred",
				toolExposure: { echo: "direct", "a*": "hidden" },
				description: "Docs server",
			}),
		],
		[makeSseResponse(textTurn("ok"))],
		{ extensions: [toolSearch] },
	);
	try {
		await s.settled();
		const exposures = Object.fromEntries(s.agent.getAllTools().map((info) => [info.name, info.exposure]));
		assert.equal(exposures.mcp__docs__echo, "direct");
		assert.equal(exposures.mcp__docs__snapshot, "deferred");
		assert.ok(
			Object.entries(exposures).some(([name, exposure]) => name.startsWith("mcp__docs__a_b") && exposure === "hidden"),
		);
		const info = s.agent.getAllTools().find((entry) => entry.name === "mcp__docs__snapshot");
		assert.deepEqual(info?.namespace, {
			name: "mcp__docs",
			aliases: ["docs"],
			description: "Docs server",
			instructions: "Mock tools for tests.",
		});
		await drain(s.agent.prompt("go"));
	} finally {
		await s.end();
	}
	// P46: echo is a direct tool, so the model may need to wait for the server (wait_for_mcp_servers).
	assert.deepEqual(wireTools(s.requests[0]).sort(), ["mcp__docs__echo", "tool_search", "wait_for_mcp_servers"]);
	const system = (s.requests[0] as { messages: { role: string; content: string }[] }).messages[0];
	assert.equal(system.role, "system");
	assert.match(system.content, /MCP servers whose tools are not declared to you\./);
	assert.match(system.content, /- mcp__docs \(tool_search\): Docs server/);
});

test("scripts get the whole CallToolResult as structuredContent; the model gets the text", async () => {
	let structured: unknown;
	const caller: Extension = (api) => {
		api.registerTool({
			name: "script",
			description: "calls stats",
			parameters: { type: "object", properties: {} },
			exposure: "model-only",
			execute: async (_args, _signal, _onUpdate, ctx) => {
				const outcome = await ctx?.executeTool?.("mcp__mock__stats", {});
				structured = outcome?.result.structuredContent;
				return textResult("ok");
			},
		});
	};
	const s = await session(
		[mock("mock", { exposure: "codemode" })],
		[makeSseResponse(toolCallTurn("script", {})), makeSseResponse(textTurn("done"))],
		{ extensions: [caller] },
	);
	try {
		await s.settled();
		const stats = s.agent.getAllTools().find((entry) => entry.name === "mcp__mock__stats");
		assert.equal(stats?.exposure, "deferred", "MCP codemode exposure registers deferred (pi 0.99.2)");
		const output = stats?.outputSchema as { properties: { structuredContent: unknown } };
		assert.deepEqual(output.properties.structuredContent, {
			type: "object",
			properties: { count: { type: "number" } },
			required: ["count"],
		});
		await drain(s.agent.prompt("go"));
	} finally {
		await s.end();
	}
	assert.deepEqual(structured, { content: [{ type: "text", text: '{"count":3}' }], structuredContent: { count: 3 } });
});

test("tools/list_changed withdraws a dropped tool: it becomes hidden and unreachable", async () => {
	const s = await session([mock()]);
	try {
		await s.settled();
		assert.equal(s.agent.getAllTools().find((info) => info.name === "mcp__mock__snapshot")?.exposure, "direct");
		await s.registry.tools.get("mcp__mock__drop")?.execute({});
		for (let i = 0; i < 100; i++) {
			if (s.agent.getAllTools().find((info) => info.name === "mcp__mock__snapshot")?.exposure === "hidden") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(s.agent.getAllTools().find((info) => info.name === "mcp__mock__snapshot")?.exposure, "hidden");
		assert.ok(!s.agent.getActiveTools().includes("mcp__mock__snapshot"));
	} finally {
		await s.end();
	}
});

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("StdioTransport.close() ends the server process", async () => {
	const transport = new StdioTransport({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] });
	await transport.start();
	const pid = transport.pid;
	assert.ok(pid);
	assert.ok(isAlive(pid));
	await transport.close();
	for (let i = 0; i < 50 && isAlive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(isAlive(pid), false);
});

test("shutdown while a server is still connecting closes it instead of registering its tools", async () => {
	const s = await session([{ name: "silent", command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] }]);
	await new Promise((resolve) => setTimeout(resolve, 100));
	await s.end();
	await s.settled();
	assert.equal([...s.registry.tools.keys()].filter((name) => name.startsWith("mcp__")).length, 0);
	assert.equal(s.final("silent")?.state, "offline");
});

test("a .cmd shim starts as a stdio server on Windows (cross-spawn)", {
	skip: process.platform !== "win32",
}, async () => {
	const dir = mkdtempSync(join(tmpdir(), "tau-mcp-cmd-"));
	const shim = join(dir, "mock server.cmd");
	writeFileSync(shim, ["@echo off", `"${process.execPath}" "${MOCK_SERVER}" %*`, ""].join("\r\n"));
	const s = await session([{ name: "shim", command: shim }]);
	try {
		await s.settled();
		const result = await s.registry.tools.get("mcp__shim__echo")?.execute({ text: "via cmd" });
		assert.equal((result?.content[0] as { text: string } | undefined)?.text, "mcp:via cmd");
	} finally {
		await s.end();
	}
});

// P64 (cross-spawn 7.1): on Windows a command with its arguments written into it used to run
// through cmd.exe by accident; now it is one program name there too, as on other systems.
test("a command with its arguments written into it does not start; arguments go in args", async () => {
	// The usual shape is `npx -y some-server`. Here node from PATH and a script name relative to cwd:
	// with cross-spawn 7.0.6 this form connected on Windows (a drive path in it did not).
	const inline = { name: "inline", command: "node mock-mcp-server.mjs", cwd: dirname(MOCK_SERVER) };
	const s = await session([inline, mock()]);
	try {
		await s.settled();
		assert.equal(s.final("inline")?.state, "offline");
		assert.equal(s.final("mock")?.state, "connected");
	} finally {
		await s.end();
	}
});

test("a .cmd shim gets its arguments verbatim on Windows (cross-spawn 7.1)", {
	skip: process.platform !== "win32",
}, async () => {
	const dir = mkdtempSync(join(tmpdir(), "tau-mcp-cmd-"));
	const shim = join(dir, "mock server.cmd");
	writeFileSync(shim, ["@echo off", `"${process.execPath}" "${MOCK_SERVER}" %*`, ""].join("\r\n"));
	// cross-spawn 7.0.6 dropped the ^ (c^d arrived as cd); the rest are cmd.exe's metacharacters.
	const args = ["a&b", "%PATH%", 'q"x', "c^d", "two words", "x|y>z"];
	const s = await session([{ name: "shim", command: shim, args, env: { MOCK_ARGV_TOOL: "1" } }]);
	try {
		await s.settled();
		const result = await s.registry.tools.get("mcp__shim__argv")?.execute({});
		assert.deepEqual(JSON.parse((result?.content[0] as { text: string } | undefined)?.text ?? "null"), args);
	} finally {
		await s.end();
	}
});

test("a .cmd shim with a line break in an argument is refused on Windows; other servers connect", {
	skip: process.platform !== "win32",
}, async () => {
	const dir = mkdtempSync(join(tmpdir(), "tau-mcp-cmd-"));
	const shim = join(dir, "mock.cmd");
	writeFileSync(shim, ["@echo off", `"${process.execPath}" "${MOCK_SERVER}" %*`, ""].join("\r\n"));
	const s = await session([{ name: "shim", command: shim, args: ["line1\nline2"] }, mock()]);
	try {
		await s.settled();
		assert.equal(s.final("shim")?.state, "offline");
		assert.match(s.final("shim")?.error ?? "", /line breaks/);
		assert.equal(s.final("mock")?.state, "connected");
	} finally {
		await s.end();
	}
});

test("a tool that reaches a connecting server waits for it (reachesTools)", async () => {
	let echoed: string | undefined;
	const caller: Extension = (api) => {
		api.registerTool({
			name: "script",
			description: "calls echo",
			parameters: { type: "object", properties: { code: { type: "string" } } },
			exposure: "model-only",
			reachesTools: (input) => String(input.code ?? "").match(/\w+/g) ?? [],
			execute: async (_args, _signal, _onUpdate, ctx) => {
				const outcome = await ctx?.executeTool?.("mcp__slow__echo", { text: "late" });
				echoed = outcome?.result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
				return textResult("ok");
			},
		});
	};
	const s = await session(
		[mock("slow", { exposure: "codemode", env: { MOCK_INITIALIZE_DELAY_MS: "400" } })],
		[makeSseResponse(toolCallTurn("script", { code: "tools.mcp__slow__echo()" })), makeSseResponse(textTurn("done"))],
		{ extensions: [caller] },
	);
	try {
		await drain(s.agent.prompt("go"));
	} finally {
		await s.end();
	}
	assert.equal(echoed, "mcp:late");
});

test("tool_search is active for a deferred server before it finished connecting", async () => {
	const toolSearch: Extension = (api) => {
		api.registerTool({
			name: "tool_search",
			description: "search",
			parameters: { type: "object", properties: {} },
			exposure: "model-only",
			defaultActive: false,
			execute: async () => textResult("searched"),
		});
	};
	const s = await session(
		[mock("slow", { exposure: "deferred", env: { MOCK_INITIALIZE_DELAY_MS: "500" } })],
		[makeSseResponse(textTurn("ok"))],
		{ extensions: [toolSearch] },
	);
	try {
		assert.ok(s.agent.getActiveTools().includes("tool_search"));
		await drain(s.agent.prompt("go"));
	} finally {
		await s.end();
	}
	assert.ok(wireTools(s.requests[0]).includes("tool_search"));
});

test('P117: without protocolNegotiation the first request is server/discover; "legacy" only shakes hands', async () => {
	const dir = mkdtempSync(join(tmpdir(), "tau-mcp-era-"));
	const methods = (file: string) => readFileSync(file, "utf8").trim().split("\n");
	const record = (name: string) => join(dir, `${name}.log`);
	const server = (name: string, era?: string) =>
		mock(name, { env: { MOCK_RECORD: record(name), ...(era ? { MOCK_ERA: era } : {}) } });

	// The default: a 2026-07-28 server is spoken to in its revision, a 2025 one after the probe.
	const probed = await session([server("modern", "modern"), server("old")]);
	try {
		await probed.settled();
		assert.equal(probed.final("modern")?.state, "connected", probed.final("modern")?.error);
		assert.equal(probed.final("modern")?.protocolVersion, "2026-07-28");
		assert.equal(probed.final("old")?.state, "connected", probed.final("old")?.error);
		assert.equal(probed.final("old")?.protocolVersion, "2025-11-25");
	} finally {
		await probed.end();
	}
	assert.equal(methods(record("modern"))[0], "server/discover");
	assert.deepEqual(methods(record("old")).slice(0, 2), ["server/discover", "initialize"]);

	const handshake = await session([server("plain")], [], { protocolNegotiation: "legacy" });
	try {
		await handshake.settled();
		assert.equal(handshake.final("plain")?.state, "connected", handshake.final("plain")?.error);
	} finally {
		await handshake.end();
	}
	assert.equal(methods(record("plain"))[0], "initialize");
	assert.ok(!methods(record("plain")).includes("server/discover"));
});

test("P125: a server that ends before the handshake is reported with why", async () => {
	const offline = async (config: McpServerConfig): Promise<string> => {
		const run = await session([config]);
		await run.settled();
		await run.end();
		return run.statuses.find((status) => status.state === "offline")?.error ?? "";
	};
	const crashed = await offline({
		name: "crash",
		command: process.execPath,
		args: ["-e", 'console.error("missing GITHUB_TOKEN"); process.exit(3)'],
	});
	assert.match(crashed, /exited with code 3: .*missing GITHUB_TOKEN/);
	assert.match(await offline({ name: "typo", command: "tau-no-such-command" }), /tau-no-such-command.*ENOENT/);
});
