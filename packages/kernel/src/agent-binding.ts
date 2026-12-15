// P107: a registry may be handed over while idle. Retained actions belong to
// their original binding, including a plugin loaded before the first agent.
import { TauError } from "./errors.ts";
import { staleBindingError } from "./extension-scope.ts";
import type { ExtensionHostActions, SessionWriter } from "./extension-types.ts";

type Owner = { readonly isIdle: boolean; flush(): Promise<void> };

export class AgentBindings {
	private owner?: Owner;
	private token: object = {};
	private switching = false;
	private accepting = false;
	private actions: ExtensionHostActions = {};

	private readonly assertActive: () => void;
	constructor(assertActive: () => void) {
		this.assertActive = assertActive;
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
			if (token !== this.token || this.switching) throw staleBindingError();
		};
	}

	bind(actions: ExtensionHostActions, owner: Owner) {
		this.assertActive();
		if (this.owner && !this.accepting)
			throw new TauError(
				"busy",
				"Registry already bound. Use handover() while idle or create an independent registry.",
			);
		this.accepting = false;
		if (this.owner) this.token = {};
		this.owner = owner;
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
		const { token, actions } = this;
		this.switching = true;
		try {
			await old.flush();
			this.assertActive();
			if (!old.isIdle) throw new TauError("busy", "Agent started during handover");
			this.accepting = true;
			const next = build();
			if (this.owner !== next || next === old)
				throw new TauError("invalid_state", "Handover must build one agent on this registry");
			return next;
		} catch (error) {
			this.owner = old;
			this.actions = actions;
			this.token = token;
			throw error;
		} finally {
			this.switching = false;
			this.accepting = false;
		}
	}
}
