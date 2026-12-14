// Shared harness for the P25 TUI tests: a real Agent on a scripted platform, optional JSONL
// sessions in a temp dir, rendered with ink-testing-library and driven through stdin like a
// terminal. P57: the TUI is a client of an in-process session hub, as in tau itself; the
// harness's workspace stands in for the CLI's.

import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostUiContext, uiHostOf } from "@yophon/tau-host-ext";
import { NodeFileSystem } from "@yophon/tau-host-node";
import {
	Agent,
	type AgentMessage,
	type AgentOptions,
	defaultPlatform,
	ExtensionRegistry,
	type SessionEntry,
	type SessionMetadata,
	SessionRecorder,
	type SessionStore,
	type Tool,
	type ToolResult,
} from "@yophon/tau-kernel";
import type { ApprovalRequest, PermissionMode } from "@yophon/tau-permissions";
import { createMemoryTransportPair, type MessageTransport, TauClient } from "@yophon/tau-protocol";
import { createTreeNavigation, InMemorySessionRepo, JsonlSessionRepo } from "@yophon/tau-sessions";
import { render } from "ink-testing-library";
import React from "react";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform } from "../../kernel/test/helpers.ts";
import { connectTo, socketTransport } from "../src/daemon.ts";
import { type AlwaysOption, openAlwaysOptions, suggestRules } from "../src/permissions.ts";
import { SessionHub } from "../src/server/hub.ts";
import type { HubHost } from "../src/server/thread.ts";
import { App } from "../src/tui/app.ts";
import { TuiController } from "../src/tui/controller.ts";
import { FullscreenApp } from "../src/tui/fullscreen.ts";
import { CARET_END, CARET_MARK } from "../src/tui/render/bottom.ts";
import { LineCache } from "../src/tui/render/lines.ts";
import { TuiSession } from "../src/tui/session-client.ts";
import type { RunTuiOptions, TuiDeps } from "../src/tui/types.ts";
import { type CliExtension, createUiHost } from "../src/ui-host.ts";
import type { Workspace, WorkspaceSpec } from "../src/workspace.ts";
import { installPermissions, withMode } from "./agent-mode.ts";

export type Response = Parameters<typeof fakePlatform>[0][number];

export interface Harness {
	controller: TuiController;
	/** The hub the TUI is a client of (P57). */
	hub: SessionHub;
	/** The shown session's Agent in the hub (tests look behind the protocol). */
	agent(): Agent;
	/** The shown session's metadata and entries in the hub (undefined / none without a session file). */
	metadata(): Promise<SessionMetadata | undefined>;
	entries(): Promise<SessionEntry[]>;
	requests: Array<{ messages: Array<{ role: string; content: unknown }> }>;
	repo?: JsonlSessionRepo;
	/** Text /copy put on the clipboard. */
	copied: string[];
	/** Desktop notifications sent (P34e). */
	notified: string[];
	/** What Ctrl+G returns from the external editor. */
	editorResult: { value: string | undefined };
	frame(): string;
	type(text: string): Promise<void>;
	key(sequence: string): Promise<void>;
	submit(text: string): Promise<void>;
	waitFor(test: (frame: string) => boolean, what: string): Promise<string>;
	cleanup(): void;
	/** P59: cut the TUI's connection to the hub (with `socket`). */
	drop(): void;
}

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How long a TUI test waits for one step (P78b, debt #41); every wait in the harness derives from it.
 * The steps are cheap (a write tool takes milliseconds), but while a task runs the TUI keeps
 * rendering — P78b measured the event loop busy about two thirds of the time while a tool waited,
 * on an idle machine — so in a full parallel test run each I/O round trip queues behind render
 * work, and a write once showed "Running write… 10s" when the 10 s limit (P50e; 3 s before) ran out.
 */
export const TUI_WAIT_MS = 30_000;

export const ENTER = "\r";
export const ESC = "\x1b";
export const ALT_ENTER = "\x1b\r";
export const UP = "\x1b[A";
export const DOWN = "\x1b[B";

/** What the TUI's options held for the session before P57: the harness hands it to the hub. */
export interface HubSideOptions {
	/** The model the session starts on (default test-model). */
	model?: string;
	modelChoices?: string[];
	resolveModelSwitch?: HubHost["resolveModelSwitch"];
	autoTitle?: boolean;
	checkpoints?: HubHost["checkpoints"];
	background?: { readonly foregroundCount: number; moveToBackground(): number };
	consumeReload?: () => boolean;
}

export interface HarnessOptions {
	responses: Response[];
	tools?: Tool[];
	permissionMode?: PermissionMode;
	extensions?: CliExtension[];
	/** Persist to JSONL sessions in a temp dir (needed by /resume, /tree, /fork, /name). */
	sessions?: boolean;
	/** Messages of a session to resume at startup (with `sessions`). */
	resume?: (store: SessionStore, recorder: SessionRecorder) => Promise<void>;
	/** What /reload loads; defaults to the same extensions again. */
	reloadExtensions?: CliExtension[];
	/** Extra RunTuiOptions, and what the hub takes for the session (P28: the model table hooks). */
	tui?: Partial<RunTuiOptions> & HubSideOptions;
	/** Render the full-screen view (P33/P34) instead of the inline one. */
	fullscreen?: boolean;
	/** Extra TuiDeps (P36b: the clipboard). */
	deps?: Partial<TuiDeps>;
	/** P57: another TUI on this hub's session (the hub stays its owner's). */
	join?: { hub: SessionHub; threadId: string };
	/**
	 * P58: reach the hub over a real local socket (JSON on the wire, as a resident server) instead of
	 * the memory transport; TAU_TEST_TRANSPORT=socket does it for every TUI test.
	 */
	socket?: boolean;
	/** P58: the TUI takes the hub for a resident server (its session pickers list what it holds). */
	resident?: boolean;
	/** P59 (with `socket` and `resident`): after a drop (`drop()`), the TUI connects again. */
	reconnectable?: boolean;
	/** P73: each agent built, with its options (ext-subagents' childAgents().attach, as the workspace does). */
	onAgent?: (agent: Agent, options: AgentOptions) => void;
}

/** A client end on `hub` over a local socket (a named pipe on Windows), and how to take it down. */
async function socketClientEnd(hub: SessionHub): Promise<{ transport: MessageTransport; close: () => void }> {
	const address =
		process.platform === "win32"
			? `\\\\.\\pipe\\tau-test-${randomUUID()}`
			: join(mkdtempSync(join(tmpdir(), "tau-sock-")), "hub.sock");
	const server = createServer((socket) => {
		hub.connect(socketTransport(socket));
	});
	await new Promise<void>((resolve) => server.listen(address, resolve));
	const connection = await connectTo(address);
	if (!connection) throw new Error(`Could not connect to ${address}`);
	return {
		transport: socketTransport(connection.socket),
		close: () => {
			connection.socket.destroy();
			server.close();
		},
	};
}

/** What main.ts's workspace offers as "always" for an approval (P37a). */
function alwaysOption(request: ApprovalRequest): AlwaysOption | undefined {
	const edits = request.toolName === "write" || request.toolName === "edit";
	const rules = edits || request.protectedPath ? [] : suggestRules(request, { allow: [], ask: [], deny: [] });
	if (edits) return { label: "Allow all edits this session", kind: "edits", rules: [], apply: () => undefined };
	if (rules.length > 0) {
		return { label: `Always allow in this project: ${rules.join(", ")}`, kind: "rules", rules, apply: () => undefined };
	}
	return undefined;
}

export async function harness(options: HarnessOptions): Promise<Harness> {
	const requests: Harness["requests"] = [];
	const platform = fakePlatform(options.responses, requests);
	const permissionMode = options.permissionMode ?? "autonomous";
	// The real path: on Windows a temp directory under an 8.3 short name (C:UsersRUNNER~1) is not
	// shown under ~, and the long spelling crowds the status line.
	const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "tau-tui-")));
	const { model, modelChoices, resolveModelSwitch, autoTitle, checkpoints, background, consumeReload, ...terminal } =
		options.tui ?? {};

	let repo: JsonlSessionRepo | undefined;
	let resumeId: string | undefined;
	if (options.sessions) {
		repo = new JsonlSessionRepo(new NodeFileSystem("/"), defaultPlatform(), join(cwd, ".sessions"), cwd);
		if (options.resume) {
			const store = await repo.create();
			await options.resume(store, await SessionRecorder.open(store));
			resumeId = (await store.getMetadata()).id;
		}
	}
	const sessionRepo = repo ?? new InMemorySessionRepo(platform, cwd);
	const shell = {
		exec: async (command: string, opts?: { onStdout?: (chunk: string) => void }) => {
			opts?.onStdout?.(`ran: ${command}\n`);
			return { stdout: `ran: ${command}\n`, stderr: "", exitCode: 0 };
		},
	};
	const host: HubHost = {
		cwd,
		modelDisplay: () => model ?? "test-model",
		modelChoices: modelChoices ?? ["test-model", "other-model"],
		...(resolveModelSwitch ? { resolveModelSwitch } : {}),
		// A title request would take the next scripted response: tests that want it turn it on.
		autoTitle: autoTitle ?? false,
		...(checkpoints ? { checkpoints } : {}),
		...(options.sessions ? {} : { noSession: true }),
		openWorkspace: async (spec: WorkspaceSpec) => {
			const onApproval = spec.onApproval;
			// P75: the approval step is an extension in each registry (as the workspace's toolPermissions).
			const ask = async (request: ApprovalRequest): Promise<boolean> => {
				if (!onApproval) return false;
				const always = alwaysOption(request);
				if (always) openAlwaysOptions.set(request.toolCallId, always);
				try {
					return await onApproval(request);
				} finally {
					openAlwaysOptions.delete(request.toolCallId);
				}
			};
			// P79: session_before_fork/switch are the tree navigation's, in every registry (extension-loading.ts).
			const extensions = await installPermissions(
				await ExtensionRegistry.load([createTreeNavigation().extension, ...(options.extensions ?? [])], {
					host: createUiHost().points,
				}),
				ask,
			);
			const buildAgent = (
				messages: AgentMessage[] | undefined,
				session: SessionRecorder | undefined,
				registry: ExtensionRegistry,
			): Agent =>
				withMode(permissionMode, registry, () => {
					const agentOptions = withCompat({
						config: { baseUrl: "http://mock/v1", apiKey: "k", model: "test-model" },
						platform,
						tools: options.tools ?? [],
						extensions: registry,
						// P77b: ctx.ui is a host member, bracketed by ui_prompt_* as the CLI's workspace does.
						hostContext: hostUiContext(spec.ui, uiHostOf(registry)),
						...(messages !== undefined ? { initialMessages: messages } : {}),
						...(session !== undefined ? { session } : {}),
					});
					const agent = new Agent(agentOptions);
					options.onAgent?.(agent, agentOptions);
					return agent;
				});
			const workspace = {
				// P58: a session opened in another directory works there.
				cwd: spec.cwd,
				extensions,
				sessionRepo,
				shell,
				background,
				setPermissionMode: () => undefined,
				settings: () => ({}),
				buildAgent,
				// P99: a candidate the hub commits or discards.
				prepareReload: async () => {
					const registry = await installPermissions(
						await ExtensionRegistry.load(
							[createTreeNavigation().extension, ...(options.reloadExtensions ?? options.extensions ?? [])],
							{ host: createUiHost().points },
						),
						ask,
					);
					return { registry, commit: () => undefined, discard: () => registry.dispose() };
				},
				consumeReload: () => consumeReload?.() ?? false,
			};
			return workspace as unknown as Workspace;
		},
	};
	const hub = options.join?.hub ?? new SessionHub(host, { version: "test" });
	let clientEnd: MessageTransport;
	let closeSocket = (): void => undefined;
	if (options.socket || process.env.TAU_TEST_TRANSPORT === "socket") {
		const end = await socketClientEnd(hub);
		clientEnd = end.transport;
		closeSocket = end.close;
	} else {
		const [memoryClient, serverEnd] = createMemoryTransportPair();
		hub.connect(serverEnd);
		clientEnd = memoryClient;
	}
	const client = new TauClient(clientEnd, { name: "test-tui" });
	await client.initialize({ nativeEvents: true, width: 100 });
	// P59: a new socket to the same hub, initialized as the first was.
	const reconnect = async (): Promise<TauClient> => {
		const end = await socketClientEnd(hub);
		closeSocket = end.close;
		const again = new TauClient(end.transport, { name: "test-tui" });
		await again.initialize({ nativeEvents: true, width: 100 });
		return again;
	};
	const session = new TuiSession(
		client,
		options.resident ? { cwd, resident: true, ...(options.reconnectable ? { reconnect } : {}) } : {},
	);
	if (options.join) await session.join("thread/resume", { threadId: options.join.threadId });
	else if (resumeId) await session.join("thread/resume", { threadId: resumeId });
	else await session.join("thread/start", {});
	const tuiOptions: RunTuiOptions = { session, cwd, ...terminal };
	const copied: string[] = [];
	const notified: string[] = [];
	const editorResult: { value: string | undefined } = { value: undefined };
	const controller = new TuiController(tuiOptions, {
		columns: () => 100,
		readBranch: () => undefined,
		clearScreen: () => undefined,
		copy: async (text) => {
			copied.push(text);
			return "the test clipboard";
		},
		editText: () => editorResult.value,
		notify: (heading, body) => notified.push(`${heading}: ${body}`),
		...options.deps,
	});
	const ink = render(
		options.fullscreen
			? React.createElement(FullscreenApp, { controller, cache: new LineCache() })
			: React.createElement(App, { controller }),
	);
	const cleanup = (): void => {
		ink.unmount();
		void controller.stop();
		session.leaving = true;
		if (!options.join) void hub.close();
		closeSocket();
	};
	await controller.start();
	// Let Ink mount and attach its stdin listener (useInput's raw mode) before anything is typed;
	// a fixed pause lost the first keystroke on a loaded machine. P78b: by the clock, and a TUI that
	// is not listening by then fails here, not later as a keystroke that went nowhere.
	const listening = Date.now() + TUI_WAIT_MS;
	while (ink.stdin.listenerCount("readable") === 0) {
		if (Date.now() > listening) {
			cleanup();
			throw new Error(`The TUI did not listen to its input within ${TUI_WAIT_MS} ms`);
		}
		await pause(5);
	}
	await pause(5);
	const frame = (): string => {
		controller.store.flush();
		// The full-screen caret mark (P38a) is for the painter; tests read the frame without it.
		return (ink.lastFrame() ?? "").replaceAll(CARET_MARK, "").replaceAll(CARET_END, "");
	};
	const waitFor = async (test: (frame: string) => boolean, what: string): Promise<string> => {
		// P78b (debt #41): TUI_WAIT_MS from the start, or from the session's latest progress — a new
		// model request means the step before it is done, so a wait over several tool calls gives each
		// the budget — and never more than three times that in all.
		const started = Date.now();
		const cap = started + 3 * TUI_WAIT_MS;
		let deadline = started + TUI_WAIT_MS;
		let progress = requests.length;
		for (;;) {
			const current = frame();
			if (test(current)) return current;
			if (requests.length !== progress) {
				progress = requests.length;
				deadline = Math.min(Date.now() + TUI_WAIT_MS, cap);
			}
			if (Date.now() > deadline) {
				const waited = ((Date.now() - started) / 1000).toFixed(1);
				throw new Error(`Timed out waiting for ${what} (${waited} s). Last frame:\n${current}`);
			}
			await pause(10);
		}
	};
	// Like the TUI's filtered stdin: the controller takes terminal reports before Ink sees a read.
	const write = (data: string): void => {
		const rest = controller.filterInput(data);
		if (rest !== "") ink.stdin.write(rest);
	};
	const type = async (text: string): Promise<void> => {
		for (const ch of text) {
			write(ch);
			await pause(1);
		}
		await pause(5);
	};
	const key = async (sequence: string): Promise<void> => {
		write(sequence);
		await pause(10);
	};
	const thread = () => {
		const held = hub.loadedThreads.find((candidate) => candidate.id === controller.session.id);
		if (!held) throw new Error(`The hub does not hold session ${controller.session.id}`);
		return held;
	};
	return {
		controller,
		hub,
		agent: () => thread().session.agent,
		metadata: async () => thread().session.store?.getMetadata(),
		entries: async () => (await thread().session.store?.getEntries()) ?? [],
		requests,
		copied,
		notified,
		editorResult,
		...(repo !== undefined ? { repo } : {}),
		frame,
		type,
		key,
		submit: async (text) => {
			await type(text);
			await key(ENTER);
		},
		waitFor,
		cleanup,
		drop: () => closeSocket(),
	};
}

export function textTool(name: string, output: string | (() => Promise<string>), executions: string[] = []): Tool {
	return {
		name,
		description: `${name} tool`,
		parameters: { type: "object", properties: { path: { type: "string" }, command: { type: "string" } } },
		execute: async (args, signal): Promise<ToolResult> => {
			executions.push(JSON.stringify(args));
			const aborted = new Promise<never>((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
			const text = typeof output === "string" ? output : await Promise.race([output(), aborted]);
			return { content: [{ type: "text", text }] };
		},
	};
}

export function deferred(): { promise: Promise<string>; resolve: (value: string) => void } {
	let resolve: (value: string) => void = () => undefined;
	const promise = new Promise<string>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
