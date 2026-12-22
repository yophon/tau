// P73 (D73): the kernel no longer spawns agents. What its spawnAgent derived from the parent is
// childAgentOptions / createChildAgent here, item for item; the kernel's P72 spawn tests moved here
// with their assertions. A host without createAgent has no subagents.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentOptions,
	type ChatTransport,
	ExtensionRegistry,
	PreflightLock,
	type Tool,
} from "@yophon/tau-kernel";
import { type ApprovalRequest, createToolPermissions, type ToolPolicy } from "@yophon/tau-permissions";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import { withPermissions } from "../../permissions/test/with-permissions.ts";
import {
	type ChildAgentRequest,
	childAgentOptions,
	childAgents,
	createChildAgent,
	createSubagentsExtension,
	parentAgentConfig,
} from "../src/index.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake-model" };

type WireRequest = { messages: Array<{ role: string; content: unknown }> };

const echo = (name: string): Tool => ({
	name,
	description: name,
	parameters: { type: "object", properties: {} },
	execute: async () => ({ content: [{ type: "text", text: `${name} ran` }] }),
});

describe("P73: childAgentOptions is the kernel's former spawnAgent", () => {
	it("inherits the parent's channel, model, thinking level and what the host passed", async () => {
		const transport: ChatTransport = async function* () {
			yield* [];
		};
		const preflightLock = new PreflightLock();
		const ui = {
			notify: () => undefined,
			confirm: async () => true,
			input: async () => undefined,
			select: async () => undefined,
		};
		const capabilities = { paths: { cwd: "/parent" } };
		const isProjectTrusted = () => true;
		// P77b: the ui and the trust decision are host members, handed to the child as they are.
		const hostContext = () => ({ ui, isProjectTrusted });
		const platform = fakePlatform([]);
		const options: AgentOptions = {
			model: { id: "parent-model", contextWindow: 10_000 },
			transport,
			platform,
			systemPrompt: "base",
			tools: [echo("a")],
			hostContext,
			capabilities,
			steeringMode: "all",
			followUpMode: "all",
			toolExecution: "sequential",
			preflightLock,
			maxTurnsPerPrompt: 9,
			thinkingLevel: "low",
		};
		const parent = new Agent(options);
		const child = await childAgentOptions(parentAgentConfig(parent, options), {});
		assert.equal(child.transport, transport);
		assert.deepEqual(child.model, { id: "parent-model", contextWindow: 10_000 });
		assert.equal(child.thinkingLevel, "low");
		assert.equal(child.platform, platform);
		assert.equal(child.systemPrompt, "base");
		assert.deepEqual(
			child.tools?.map((tool) => tool.name),
			["a"],
		);
		assert.equal(child.hostContext, hostContext);
		const childContext = new Agent(child).extensionContext();
		assert.equal(childContext.ui, ui);
		assert.equal(childContext.isProjectTrusted, isProjectTrusted);
		assert.equal(child.capabilities, capabilities);
		// P76: no retry option to inherit; a child retries with the host's childExtensions (createRetry).
		// P77a: no prices or image processor either — the transport prices, childExtensions shrink images.
		assert.equal(child.steeringMode, "all");
		assert.equal(child.followUpMode, "all");
		assert.equal(child.toolExecution, "sequential");
		assert.equal(child.preflightLock, preflightLock);
		assert.equal(child.maxTurnsPerPrompt, 9);
		assert.equal(child.extensions, undefined, "no parent registry, no guards");
		// P77a: the host's childTransport picks the channel under the parent's provider events.
		const under: ChatTransport = async function* () {
			yield* [];
		};
		const unwrapped = await childAgentOptions(parentAgentConfig(parent, options, { childTransport: () => under }), {});
		assert.equal(unwrapped.transport, under);
		// The request wins where it says something; the window only narrows (P49).
		const narrowed = await childAgentOptions(parentAgentConfig(parent, options), {
			contextWindow: 5000,
			maxTurnsPerPrompt: 2,
			thinkingLevel: "high",
			capabilities: { paths: { cwd: "/worktree" } },
		});
		assert.deepEqual(narrowed.model, { id: "parent-model", contextWindow: 5000 });
		assert.equal(narrowed.maxTurnsPerPrompt, 2);
		assert.equal(narrowed.thinkingLevel, "high");
		assert.deepEqual(narrowed.capabilities, { paths: { cwd: "/worktree" } });
		const wider = await childAgentOptions(parentAgentConfig(parent, options), { contextWindow: 50_000 });
		assert.deepEqual(wider.model, { id: "parent-model", contextWindow: 10_000 });
		// setModel later: the child reads the parent when it starts.
		const other: ChatTransport = async function* () {
			yield* [];
		};
		parent.setModel("switched", { transport: other });
		const later = await childAgentOptions(parentAgentConfig(parent, options), {});
		assert.equal(later.transport, other);
		assert.equal(later.model.id, "switched");
	});

	it("hands the host's childExtensions the request; what they return runs after the parent's guards (P75)", async () => {
		const seen: ChildAgentRequest[] = [];
		const order: string[] = [];
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.on("tool_call", () => {
					order.push("parent guard");
					return undefined;
				});
			},
		]);
		const options = withCompat({
			config,
			platform: fakePlatform([makeSseResponse(toolCallTurn("a", {})), makeSseResponse(textTurn("done"))]),
			tools: [echo("a")],
			extensions: registry,
		});
		const parent = new Agent(options);
		const request: ChildAgentRequest = { mode: "read-only", label: "scout", detached: true };
		const child = await createChildAgent(
			parentAgentConfig(parent, options, {
				childExtensions: (given) => {
					seen.push(given);
					return [
						(api) => {
							api.on("tool_call", () => {
								order.push("child extension");
								return undefined;
							});
						},
					];
				},
			}),
			request,
		);
		for await (const _event of child.prompt("go")) {
			// drain
		}
		assert.equal(seen.length, 1);
		assert.equal(seen[0]?.mode, "read-only");
		assert.equal(seen[0]?.label, "scout");
		assert.equal(seen[0]?.detached, true);
		assert.deepEqual(order, ["parent guard", "child extension"]);
		const bare = await childAgentOptions(parentAgentConfig(parent, options), {});
		assert.ok(bare.extensions, "the parent's guards alone");
	});

	it("inherits the parent's system prompt, or gives it to a function; picks and overrides tools by name", async () => {
		const requests: unknown[] = [];
		const override: Tool = {
			...echo("b"),
			execute: async () => ({ content: [{ type: "text", text: "b (override)" }] }),
		};
		const options = withCompat({
			config,
			platform: fakePlatform(
				[
					makeSseResponse(textTurn("first child")),
					makeSseResponse(toolCallTurn("b", {})),
					makeSseResponse(textTurn("second child")),
				],
				requests,
			),
			systemPrompt: "base",
			tools: [echo("a"), echo("b")],
		});
		const parent = new Agent(options);
		const first = await createChildAgent(parentAgentConfig(parent, options), {});
		for await (const _event of first.prompt("one")) {
			// drain
		}
		assert.equal((requests[0] as WireRequest).messages[0]?.content, "base");
		const second = await createChildAgent(parentAgentConfig(parent, options), {
			systemPrompt: (prompt) => `${prompt}\n\nextra`,
			toolNames: ["b", "missing"],
			toolOverrides: [override],
		});
		assert.deepEqual(
			second.getAllTools().map((tool) => tool.name),
			["b"],
		);
		for await (const _event of second.prompt("two")) {
			// drain
		}
		assert.equal((requests[1] as WireRequest).messages[0]?.content, "base\n\nextra");
		const toolResult = second.messages.find((message) => message.role === "toolResult");
		assert.ok(toolResult && toolResult.role === "toolResult");
		assert.deepEqual(toolResult.content, [{ type: "text", text: "b (override)" }]);
		// The parent is untouched.
		assert.equal(parent.messages.length, 0);
	});

	it("picks the parent's extension tools by name too, and switches to request.model", async () => {
		const registry = await ExtensionRegistry.load([(api) => api.registerTool(echo("ext"))]);
		const options = withCompat({ config, platform: fakePlatform([]), tools: [echo("a")], extensions: registry });
		const parent = new Agent(options);
		const child = await createChildAgent(parentAgentConfig(parent, options), {
			toolNames: ["ext", "a"],
			model: "child-model",
		});
		assert.deepEqual(
			child.getAllTools().map((tool) => tool.name),
			["ext", "a"],
		);
		assert.equal(child.model, "child-model");
	});

	it("a permission extension the host gives the child asks through the host's handler, marked with the child", async () => {
		const asked: ApprovalRequest[] = [];
		const askAll: ToolPolicy = { assess: () => ({ action: "ask", risk: "medium" }) };
		const ask = async (request: ApprovalRequest) => {
			asked.push(request);
			return true;
		};
		const options = withCompat(
			await withPermissions({
				config,
				platform: fakePlatform([makeSseResponse(toolCallTurn("a", {})), makeSseResponse(textTurn("done"))]),
				tools: [echo("a")],
				policy: askAll,
				onApproval: ask,
			}),
		);
		const parent = new Agent(options);
		const child = await createChildAgent(
			parentAgentConfig(parent, options, {
				childExtensions: (request) => [
					createToolPermissions({
						policy: askAll,
						ask,
						marks: {
							...(request.label !== undefined ? { subagent: request.label } : {}),
							...(request.detached ? { detached: true } : {}),
						},
					}),
				],
			}),
			{ label: "scout", detached: true },
		);
		for await (const _event of child.prompt("go")) {
			// drain
		}
		assert.deepEqual(
			asked.map((request) => [request.toolName, request.subagent, request.detached]),
			[["a", "scout", true]],
		);
	});

	it("puts the parent's tool_call hooks on the child's calls, and no other parent event", async () => {
		const seen: string[] = [];
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.on("tool_call", (event) => {
					seen.push(`tool_call:${event.toolName}`);
					return event.toolName === "a" ? { block: true, reason: "guarded" } : undefined;
				});
				api.on("agent_start", () => {
					seen.push("agent_start");
				});
			},
		]);
		const options = withCompat({
			config,
			platform: fakePlatform([makeSseResponse(toolCallTurn("a", {})), makeSseResponse(textTurn("done"))]),
			tools: [echo("a")],
			extensions: registry,
		});
		const parent = new Agent(options);
		const child = await createChildAgent(parentAgentConfig(parent, options), {});
		for await (const _event of child.prompt("go")) {
			// drain
		}
		assert.deepEqual(seen, ["tool_call:a"]);
		assert.match(JSON.stringify(child.messages), /guarded/);
	});
});

describe("P73: a host without createAgent has no subagents", () => {
	it("the subagent tool says so; childAgents fails the same way until an agent is attached", async () => {
		const registry = await ExtensionRegistry.load([
			createSubagentsExtension({ directories: { user: [], project: [] } }),
		]);
		const options = withCompat({
			config,
			platform: fakePlatform([
				makeSseResponse(toolCallTurn("subagent", { agent: "worker", task: "x" })),
				makeSseResponse(textTurn("ok")),
			]),
			extensions: registry,
		});
		const agent = new Agent(options);
		for await (const _event of agent.prompt("go")) {
			// drain
		}
		const result = agent.messages.find((message) => message.role === "toolResult");
		assert.match(JSON.stringify(result), /Subagents are not available in this host\./);
		const children = childAgents();
		assert.throws(
			() => children.createAgent({}, agent.extensionContext()),
			/Subagents are not available in this host\./,
		);
		children.attach(agent, options);
		assert.ok((await children.createAgent({}, agent.extensionContext())) instanceof Agent);
	});
});

describe("P126: a child's model on another provider", () => {
	it("goes to that provider's transport with its window, narrowed by the request; an unknown name stays an id", async () => {
		const parentTransport: ChatTransport = async function* () {};
		const other: ChatTransport = async function* () {};
		const options: AgentOptions = { model: { id: "p", contextWindow: 10_000 }, transport: parentTransport };
		const parent = new Agent(options);
		const config = parentAgentConfig(parent, options, {
			childModel: (ref) =>
				ref === "other/m" ? { model: "m", options: { transport: other, contextWindow: 200_000 } } : undefined,
		});
		const switched = await createChildAgent(config, { model: "other/m" });
		assert.equal(switched.model, "m");
		assert.equal(switched.transport, other);
		assert.equal(switched.modelInfo.contextWindow, 200_000);
		const narrowed = await createChildAgent(config, { model: "other/m", contextWindow: 120_000 });
		assert.equal(narrowed.modelInfo.contextWindow, 120_000);
		const plain = await createChildAgent(config, { model: "p2" });
		assert.equal(plain.model, "p2");
		assert.equal(plain.transport, parentTransport);
		assert.equal(parent.transport, parentTransport);
	});
});
