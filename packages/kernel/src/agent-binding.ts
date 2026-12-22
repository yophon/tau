// P107: a registry may be handed over while idle. Retained actions belong to
// their original binding, including a plugin loaded before the first agent.
import { TauError } from "./errors.ts";
import { staleBindingError } from "./extension-scope.ts";
import type { ExtensionHostActions, SessionWriter } from "./extension-types.ts";

type Owner = { readonly isIdle: boolean; flush(): Promise<void> };

export class AgentBindings {
	private owner?: Owner;
	/** P121: the current owner's, called once a handover replaced it. */
	private onReplaced?: () => void;
	private token: object = {};
	private switching = false;
	private accepting = false;
	private actions: ExtensionHostActions = {};
	/** The tokens of agents built by a handover that failed. */
	private readonly refused = new WeakSet<object>();

	private readonly assertActive: () => void;
	constructor(assertActive: () => void) {
		this.assertActive = assertActive;
	}

	/** Whether the registry is still live (assertActive passes). */
	private active(): boolean {
		try {
			this.assertActive();
			return true;
		} catch {
			return false;
		}
	}

	attach(actions: ExtensionHostActions): void {
		this.actions = { ...this.actions, ...actions };
	}

	lookup<K extends keyof ExtensionHostActions>(key: K) {
		return this.actions[key];
	}

	capture() {
		const token = this.token;
		return () => {
			this.assertActive();
			// The registry is live (assertActive passed): another agent holds it, or is taking it over.
			if (token !== this.token) throw staleBindingError(this.refused.has(token) ? "refused" : undefined);
			if (this.switching) throw staleBindingError("switching");
		};
	}

	bind(actions: ExtensionHostActions, owner: Owner, onReplaced?: () => void) {
		this.assertActive();
		if (this.owner && !this.accepting)
			throw new TauError(
				"busy",
				"Registry already bound. Use handover() while idle or create an independent registry.",
			);
		this.accepting = false;
		if (this.owner) this.token = {};
		this.owner = owner;
		this.onReplaced = onReplaced;
		this.attach(actions);
		const token = this.token;
		const bindings = this;
		const check = this.capture();
		const hostAction = <K extends keyof ExtensionHostActions>(name: K) => {
			check();
			return this.lookup(name);
		};
		const writer: SessionWriter = {
			sendMessage: (...args) => hostAction("sendMessage")!(...args),
			// P121: says, instead of throwing, that this writer was handed over or is being handed over.
			trySendMessage: (...args) => {
				if (!this.active() || token !== this.token) return { status: "stale" };
				if (this.switching) return { status: "switching" };
				return this.lookup("trySendMessage")!(...args);
			},
			sendUserMessage: (...args) => hostAction("sendUserMessage")!(...args),
			appendEntry: (...args) => hostAction("appendEntry")!(...args),
			setSessionName: (...args) => hostAction("setSessionName")!(...args),
			setLabel: (...args) => hostAction("setLabel")!(...args),
			setModel: (...args) => hostAction("setModel")!(...args),
			setThinkingLevel: (...args) => hostAction("setThinkingLevel")!(...args),
			getAllTools: () => hostAction("getAllTools")!(),
			getActiveTools: () => hostAction("getActiveTools")!(),
			setActiveTools: (...args) => hostAction("setActiveTools")!(...args),
		};
		return {
			check,
			writer: Object.freeze(writer),
			hostAction,
			get current() {
				return bindings.token === token && !bindings.switching;
			},
		};
	}

	async handover<T extends Owner>(build: () => T): Promise<T> {
		this.assertActive();
		const old = this.owner;
		if (!old?.isIdle || this.switching) throw new TauError("busy", "Handover requires an idle binding");
		const { token, onReplaced } = this;
		let { actions } = this;
		this.switching = true;
		let next: T;
		try {
			await old.flush();
			this.assertActive();
			if (!old.isIdle) throw new TauError("busy", "Agent started during handover");
			// P124: with what the host attached while the log was flushed; a failed handover takes back the new agent's only.
			actions = this.actions;
			this.accepting = true;
			next = build();
			// P122: an async callback. Its agent, if it still builds one, finds the registry bound (busy).
			const later = next as unknown as PromiseLike<unknown> | undefined;
			if (typeof later?.then === "function") {
				later.then(undefined, () => {});
				throw new TauError(
					"invalid_options",
					"The handover callback must build the agent synchronously: await what it needs before calling handover()",
				);
			}
			if (this.owner !== next || next === old)
				throw new TauError("invalid_state", "Handover must build one agent on this registry");
		} catch (error) {
			this.owner = old;
			this.onReplaced = onReplaced;
			this.actions = actions;
			if (this.token !== token) this.refused.add(this.token);
			this.token = token;
			throw error;
		} finally {
			this.switching = false;
			this.accepting = false;
		}
		onReplaced?.();
		return next;
	}
}
