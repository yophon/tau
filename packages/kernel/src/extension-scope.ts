/**
 * P93 (D93): what one extension setup owns. pi's loader shares one event bus between extensions and
 * leaves a failed factory's subscriptions in place; tau journals each setup's registrations (kernel,
 * host and bus) so a failed setup undoes exactly its own, never a neighbour's, and the api it handed
 * out — its bus and defined channels included — goes stale with it or with an invalidated registry.
 */
import { TauError, toError } from "./errors.ts";
import type { EventBus, EventChannel, EventName } from "./extension-events.ts";

const STALE_EXTENSION_MESSAGE =
	"This extension api/ctx is stale: its registry was replaced (reload, resume, fork, new session) or its setup failed. Do not keep using a captured api or ctx after that.";

export function staleExtensionError(): TauError {
	return new TauError("stale_extension", STALE_EXTENSION_MESSAGE);
}

/** pi EventBus over a plain map (the kernel has no Node event emitter); handler failures go to `report`. */
export function createEventBus(report: (channel: string, error: Error) => void): EventBus {
	const channels = new Map<string, Array<(data: unknown) => void>>();
	return {
		registryKey: Object.freeze({}),
		emit: (channel, data) => {
			for (const handler of [...(channels.get(channel) ?? [])]) {
				try {
					const result = handler(data) as unknown;
					if (result && typeof (result as Promise<unknown>).then === "function") {
						(result as Promise<unknown>).then(undefined, (error: unknown) => report(channel, toError(error)));
					}
				} catch (error) {
					report(channel, toError(error));
				}
			}
		},
		on: (channel, handler) => {
			// Each subscription is its own entry, so unsubscribing removes exactly this one.
			const registered = (data: unknown) => handler(data);
			const list = channels.get(channel) ?? [];
			list.push(registered);
			channels.set(channel, list);
			return () => {
				const index = list.indexOf(registered);
				if (index >= 0) list.splice(index, 1);
			};
		},
	};
}

/**
 * One extension setup. Live until the setup fails or the registry is invalidated; until it settles
 * it journals how to undo each registration, latest first on failure.
 */
export class SetupScope {
	private live = true;
	private journal: (() => void)[] | undefined = [];
	private readonly registryActive: () => boolean;

	constructor(registryActive: () => boolean) {
		this.registryActive = registryActive;
	}

	assertLive(): void {
		if (!this.live || !this.registryActive()) throw staleExtensionError();
	}

	/** How to undo one registration; dropped once the setup succeeded (later ones stay for good). */
	record(undo: () => void): void {
		this.journal?.push(undo);
	}

	/** The setup succeeded: its registrations stay for the registry's lifetime. */
	commit(): void {
		this.journal = undefined;
	}

	/** The setup failed: go stale first (nothing registers during the undo), then undo, latest first. */
	rollback(report: (error: Error) => void): void {
		this.live = false;
		const journal = this.journal ?? [];
		this.journal = undefined;
		for (const undo of journal.reverse()) {
			try {
				undo();
			} catch (error) {
				report(toError(error));
			}
		}
	}

	/** The extension's view of the registry's bus: stale with the scope; subscriptions roll back with the setup. */
	bus(bus: EventBus): EventBus {
		return {
			registryKey: bus.registryKey,
			emit: (channel, data) => {
				this.assertLive();
				bus.emit(channel, data);
			},
			on: (channel, handler) => {
				this.assertLive();
				const off = bus.on(channel, handler);
				this.record(off);
				return off;
			},
		};
	}

	/** The channel an extension defined: stale with the scope (a rolled-back owner no longer dispatches). */
	channel<K extends EventName>(channel: EventChannel<K>): EventChannel<K> {
		return {
			handlers: () => {
				this.assertLive();
				return channel.handlers();
			},
			guarded: async (run) => {
				this.assertLive();
				return channel.guarded(run);
			},
			notify: async (event, ctx) => {
				this.assertLive();
				return channel.notify(event, ctx);
			},
		};
	}
}
