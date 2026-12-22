/**
 * One conversation without a terminal UI (P29): what the RPC and ACP modes
 * drive. It owns the agent of a workspace, runs prompts one at a time (queued
 * input steers or follows up), switches sessions the way the TUI does
 * (session_before_switch, rebuild, session_start), and runs the slash commands
 * that make sense without a screen.
 */

import {
	type Agent,
	type AgentMessage,
	type BackgroundShell,
	type ExtensionRegistry,
	messageText,
	restoreSession,
	SessionRecorder,
	type SessionStore,
	type SetModelOptions,
	type Shell,
	type ThinkingLevel,
	type UserContent,
	userContentText,
} from "@yophon/tau-kernel";
import type { PermissionMode } from "@yophon/tau-permissions";
import { agentPermissionMode, setAgentPermissionMode } from "../agent-permissions.ts";
import { closeExtensions } from "../close-extensions.ts";
import { compactAgent, type HostAgentEvent, listenToCompactions } from "../compaction-host.ts";
import { beforeSwitch } from "../navigation-host.ts";
import { withAgentTransport } from "../provider-host.ts";
import { listenToRetries } from "../retry-host.ts";
import { uiOf } from "../ui-host.ts";

/** What a workspace (workspace.ts openWorkspaceIn) gives a headless session. */
export interface HeadlessWorkspace {
	cwd: string;
	extensions: ExtensionRegistry;
	sessionRepo: {
		create(): Promise<SessionStore>;
		open(metadata: { id: string; cwd: string; timestamp: string; filePath?: string }): Promise<SessionStore>;
		list(): Promise<Array<{ id: string; cwd: string; timestamp: string; filePath?: string; name?: string }>>;
		fork(
			source: { id: string; cwd: string; timestamp: string; filePath?: string },
			options?: { entryId?: string; position?: "before" | "at" },
		): Promise<SessionStore>;
	};
	shell: Shell;
	/** P36a: the workspace's background commands (RPC lists and stops them). */
	background?: BackgroundShell;
	/** P101: the session stopped for good: the workspace's timers stop (the scheduler's). */
	close?(): void;
	buildAgent(
		messages: AgentMessage[] | undefined,
		session: SessionRecorder | undefined,
		extensions: ExtensionRegistry,
	): Agent;
}

export type ModelSwitch =
	| { model: string; display: string; options: SetModelOptions; commit(): void }
	| { error: string };

export interface HeadlessOptions {
	workspace: HeadlessWorkspace;
	/** Every AgentEvent of every run, and the compactions the loop runs (P74), in order. */
	onEvent?: (event: HostAgentEvent) => void;
	/** Something the user should see that is not part of the conversation. */
	onNotice?: (level: "info" | "warning" | "error", text: string) => void;
	/** P57: an extension handler failed (the registry's error sink); default: stderr. */
	onExtensionError?: (event: string, error: Error) => void;
	/** P57: an extension asked to shut down (ctx.shutdown); default: this session stops. */
	onShutdown?: () => void;
	modelDisplay: string;
	modelChoices: readonly string[];
	resolveModelSwitch?: (requested: string) => ModelSwitch;
	/** Later agents (session switches) use these; the host keeps them. */
	setHostModel?: (model: string) => void;
	setHostThinking?: (level: ThinkingLevel | undefined) => void;
	setHostPermissionMode?: (mode: PermissionMode) => void;
	/** P58: a model switch stays this session's (in a resident server it does not move the process's endpoint). */
	keepEndpoint?: boolean;
}

export interface RunOutcome {
	stopReason: string;
	aborted: boolean;
	errorMessage?: string;
}

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const MODES: readonly PermissionMode[] = ["read-only", "supervised", "ci", "accept-edits", "autonomous", "bypass"];

export class HeadlessSession {
	agent: Agent;
	store: SessionStore | undefined;
	recorder: SessionRecorder | undefined;
	modelDisplay: string;
	readonly options: HeadlessOptions;
	private controller: AbortController | undefined;
	private running: Promise<RunOutcome> | undefined;
	private readonly pending: (UserContent | null)[] = [];
	private compacting = false;
	private bashController: AbortController | undefined;
	private compactController: AbortController | undefined;
	private stopped = false;
	/** P99: holds taken by a /reload; while any is held, prompts the extensions submit wait. */
	private holds = 0;
	/** P57: the extensions after a /reload (the workspace keeps the registry it opened with). */
	private registry: ExtensionRegistry | undefined;

	constructor(
		options: HeadlessOptions,
		agent: Agent,
		store: SessionStore | undefined,
		recorder: SessionRecorder | undefined,
	) {
		this.options = options;
		this.agent = agent;
		this.store = store;
		this.recorder = recorder;
		this.modelDisplay = options.modelDisplay;
	}

	get extensions(): ExtensionRegistry {
		return this.registry ?? this.options.workspace.extensions;
	}

	/** P57: use the registry a reload built; its host actions are attached here. */
	adoptRegistry(registry: ExtensionRegistry): void {
		this.registry = registry;
		this.attachHostActions();
	}

	get isRunning(): boolean {
		return this.running !== undefined;
	}

	get isCompacting(): boolean {
		return this.compacting;
	}

	/**
	 * P99: keep runs the extensions start (submitPrompt, resumeTurn) from starting until the
	 * returned release, so a /reload switches agents only while the session is idle. They wait in
	 * order and start, on the agent in use then, once the last hold is released.
	 */
	hold(): () => void {
		this.holds++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.holds--;
			if (this.holds > 0 || this.running || this.stopped) return;
			const next = this.pending.shift();
			if (next !== undefined) void this.run(next);
		};
	}

	/** Host actions first, then session_start (P23e order). */
	async start(reason: "startup" | "resume"): Promise<void> {
		this.attachHostActions();
		await this.extensions.notifySessionStart(reason, this.agent.extensionContext());
	}

	/** Extension submits, resumes and shutdown reach this session; their errors go to onExtensionError. */
	attachHostActions(): void {
		const onError = this.options.onExtensionError;
		if (onError) this.extensions.setErrorSink(({ event, error }) => onError(event, error));
		this.extensions.attachHostActions({
			submitPrompt: (content) => {
				if (this.running || this.holds > 0) this.pending.push(content);
				else void this.run(content);
			},
			resumeTurn: () => {
				if (this.running || this.holds > 0) {
					if (!this.pending.includes(null)) this.pending.push(null);
				} else void this.run(null);
			},
			shutdown: () => {
				if (this.options.onShutdown) this.options.onShutdown();
				else void this.stop();
			},
		});
	}

	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		this.controller?.abort();
		await this.running?.catch(() => undefined);
		try {
			await this.extensions.notifySessionShutdown("quit", this.agent.extensionContext());
		} finally {
			// P99: what the extensions still hold (connections, language servers, timers) is released.
			try {
				await closeExtensions(this.extensions);
			} finally {
				this.options.workspace.close?.();
			}
		}
	}

	/** Run one prompt (or resume with null) to the end; runs queue behind each other. */
	run(content: UserContent | null): Promise<RunOutcome> {
		if (this.running) {
			return this.running.then(() => this.run(content));
		}
		const controller = new AbortController();
		this.controller = controller;
		const task = (async (): Promise<RunOutcome> => {
			let last: AgentMessage | undefined;
			let aborted = false;
			// P74: the compactions the loop runs reach onEvent in order with the run's events.
			const stopListening = listenToCompactions(this.agent, (event) => this.options.onEvent?.(event));
			// P76: so do the retries.
			const stopRetries = listenToRetries(this.agent, (event) => this.options.onEvent?.(event));
			try {
				const events =
					content === null ? this.agent.resume(controller.signal) : this.agent.prompt(content, controller.signal);
				for await (const event of events) {
					if (event.type === "assistant_message") last = event.message;
					if (event.type === "agent_settled") aborted = event.aborted;
					this.options.onEvent?.(event);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.options.onNotice?.("error", message);
				return { stopReason: "error", aborted: controller.signal.aborted, errorMessage: message };
			} finally {
				stopListening();
				stopRetries();
			}
			const stopReason = last?.role === "assistant" ? last.stopReason : "stop";
			const errorMessage = last?.role === "assistant" ? last.errorMessage : undefined;
			return {
				stopReason,
				aborted: aborted || stopReason === "aborted",
				...(errorMessage ? { errorMessage } : {}),
			};
		})();
		this.running = task;
		void task.finally(() => {
			if (this.running === task) this.running = undefined;
			if (this.controller === controller) this.controller = undefined;
			const next = this.pending.shift();
			if (next !== undefined && !this.stopped) void this.run(next);
		});
		return task;
	}

	/**
	 * pi's RPC prompt: while a run is in flight the input must say whether it
	 * steers or follows up; otherwise it starts a run.
	 */
	async submit(
		content: UserContent,
		behavior: "steer" | "followUp" | undefined,
	): Promise<{ disposition: "started" | "queued" | "handled"; run?: Promise<RunOutcome> }> {
		if (this.running) {
			if (!behavior) throw new Error('The agent is running: pass streamingBehavior "steer" or "followUp".');
			const disposition = await (behavior === "steer" ? this.agent.steer(content) : this.agent.followUp(content));
			return { disposition };
		}
		return { disposition: "started", run: this.run(content) };
	}

	abort(): void {
		this.controller?.abort();
		this.bashController?.abort();
		this.compactController?.abort();
	}

	async compact(instructions?: string): Promise<{ summary: string; tokensBefore: number } | undefined> {
		this.compacting = true;
		// P74: a compaction no longer holds the agent; abort() stops it through its own signal.
		const controller = new AbortController();
		this.compactController = controller;
		try {
			const result = await compactAgent(this.agent, {
				...(instructions !== undefined ? { customInstructions: instructions } : {}),
				signal: controller.signal,
			});
			return result ? { summary: result.summary, tokensBefore: result.tokensBefore } : undefined;
		} finally {
			this.compacting = false;
			if (this.compactController === controller) this.compactController = undefined;
		}
	}

	/** `!cmd` (record) / `!!cmd`: run in the workspace shell; recorded output joins the context (TUI runUserBash). */
	async bash(command: string, record = true): Promise<{ output: string; exitCode: number; cancelled: boolean }> {
		const decision = await uiOf(this.extensions).runUserBash(
			{ command, recordInContext: record, cwd: this.agent.extensionContext().cwd || this.options.workspace.cwd },
			this.agent.extensionContext(),
		);
		if (decision.cancel)
			return { output: decision.reason ?? "cancelled by an extension", exitCode: -1, cancelled: true };
		const controller = new AbortController();
		this.bashController = controller;
		try {
			const result = await this.options.workspace.shell.exec(decision.command, { signal: controller.signal });
			const output = [result.stdout, result.stderr]
				.filter((part) => part !== "")
				.join("\n")
				.trimEnd();
			if (decision.recordInContext) {
				await this.agent.appendMessage({
					role: "custom",
					customType: "user_bash",
					content: [`$ ${decision.command}`, output].join("\n\n"),
					display: true,
					details: {
						command: decision.command,
						stdout: result.stdout,
						stderr: result.stderr,
						exitCode: result.exitCode,
					},
					timestamp: Date.now(),
				});
			}
			return { output, exitCode: result.exitCode, cancelled: false };
		} catch (error) {
			if (controller.signal.aborted) return { output: "", exitCode: -1, cancelled: true };
			throw error;
		} finally {
			this.bashController = undefined;
		}
	}

	/** Switch to another session the way the TUI does (session_before_switch, rebuild, session_start). */
	async switchTo(store: SessionStore, reason: "resume" | "fork" | "new"): Promise<{ cancelled: boolean }> {
		const target = await store.getMetadata();
		const decision = await beforeSwitch(
			this.extensions,
			{
				reason: reason === "new" ? "new" : "resume",
				...(target.filePath !== undefined ? { targetSessionFile: target.filePath } : {}),
			},
			this.agent.extensionContext(),
		);
		if (decision.cancelled) return { cancelled: true };
		const restored = await restoreSession(store);
		const recorder = await SessionRecorder.open(store);
		const agent = await this.extensions.handover(() =>
			this.options.workspace.buildAgent(restored.messages, recorder, this.extensions),
		);
		this.store = store;
		this.recorder = recorder;
		this.agent = agent;
		await this.extensions.notifySessionStart(reason === "new" ? "startup" : "resume", this.agent.extensionContext());
		return { cancelled: false };
	}

	async newSession(): Promise<{ cancelled: boolean }> {
		return this.switchTo(await this.options.workspace.sessionRepo.create(), "new");
	}

	setModel(requested: string): { display: string } | { error: string } {
		const resolved = this.options.resolveModelSwitch?.(requested);
		if (resolved && "error" in resolved) return resolved;
		if (resolved) {
			if (!this.options.keepEndpoint) resolved.commit();
			// P77a: the switched transport runs this agent's provider events.
			this.agent.setModel(resolved.model, withAgentTransport(this.agent, resolved.options));
			this.modelDisplay = resolved.display;
		} else {
			this.options.setHostModel?.(requested);
			this.agent.setModel(requested);
			this.modelDisplay = requested;
		}
		return { display: this.modelDisplay };
	}

	setThinking(level: ThinkingLevel | undefined): void {
		this.agent.setThinkingLevel(level);
		this.options.setHostThinking?.(level);
	}

	setPermissionMode(mode: PermissionMode): void {
		setAgentPermissionMode(this.agent, mode);
		this.options.setHostPermissionMode?.(mode);
	}

	/**
	 * A `/command`: extension commands run (a prompt they return starts a run);
	 * the built-ins that make sense without a screen run here. Returns undefined
	 * when the text is not a known command (it is then sent as a prompt).
	 */
	async command(text: string): Promise<{ output?: string; run?: Promise<RunOutcome> } | undefined> {
		const match = /^\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
		if (!match) return undefined;
		const name = match[1] ?? "";
		const args = (match[2] ?? "").trim();
		// P78: host-ext runs an extension command (P44: UserPromptExpansion hooks may stop its prompt).
		const outcome = await uiOf(this.extensions).runCommand(name, args, this.agent.extensionContext(), { typed: true });
		if (outcome.kind === "output") return { output: outcome.text };
		if (outcome.kind === "blocked")
			return { output: `/${name} blocked${outcome.reason ? `: ${outcome.reason}` : "."}` };
		if (outcome.kind === "prompt") return { run: this.run(outcome.content) };
		if (outcome.kind === "done") return {};
		switch (name) {
			case "compact": {
				const result = await this.compact(args === "" ? undefined : args);
				return { output: result ? `Compacted (was ~${result.tokensBefore} tokens).` : "Nothing to compact." };
			}
			case "model": {
				if (args === "") return { output: `Model: ${this.modelDisplay}` };
				const result = this.setModel(args);
				return { output: "error" in result ? result.error : `Model set to ${result.display}.` };
			}
			case "thinking": {
				if (args === "") return { output: `Reasoning effort: ${this.agent.thinkingLevel ?? "default"}` };
				const level = args === "default" ? undefined : (args as ThinkingLevel);
				if (level !== undefined && !THINKING_LEVELS.includes(level)) return { output: `Unknown level "${args}".` };
				this.setThinking(level);
				return { output: `Reasoning effort: ${level ?? "default"}.` };
			}
			case "mode": {
				if (args === "") return { output: `Permission mode: ${agentPermissionMode(this.agent)}` };
				if (!(MODES as readonly string[]).includes(args)) return { output: `Unknown mode "${args}".` };
				this.setPermissionMode(args as PermissionMode);
				return { output: `Permission mode: ${args}.` };
			}
			case "name": {
				if (!this.recorder || args === "") return { output: "Usage: /name <name>" };
				await this.agent.setSessionName(args);
				return { output: `Session named "${args}".` };
			}
			case "new": {
				const result = await this.newSession();
				return { output: result.cancelled ? "New session cancelled by an extension." : "New session." };
			}
			case "help":
			case "hotkeys":
			case "clear":
			case "copy":
			case "tools":
			case "settings":
			case "reasoning":
			case "quit":
			case "exit":
				return { output: `/${name} is a terminal command; it does nothing here.` };
			default:
				return undefined;
		}
	}

	/** The last assistant answer's text (pi get_last_assistant_text). */
	lastAssistantText(): string | undefined {
		const last = this.agent.messages.findLast((message) => message.role === "assistant");
		return last ? messageText(last) : undefined;
	}

	/** User and custom message text of the session, for previews. */
	static contentText(content: UserContent): string {
		return userContentText(content);
	}
}
