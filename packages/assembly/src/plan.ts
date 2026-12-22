// P96: explicit dependencies (DSH Cordis inject), stable setup order (pi) and a candidate
// registry (OpenCode's grouped activation). Hosts decide which code is trusted before planning.
// P108: an entry also names the services it consumes by provider and shared key (DSH's contract
// keys), checked against who published them, and what it needs of the loop driver. Both are settled
// before the entry's setup runs; a declaration does not replace running the combination.
// P113: what a driver supports and what an entry needs of one are the kernel's LoopCapabilities
// (@yophon/tau-kernel/compose) — the type a loop factory declares — not a copy of it here.
import {
	type Extension,
	ExtensionRegistry,
	type HostExtensionPoints,
	type InlineExtension,
	type NoHostApi,
	TauError,
} from "@yophon/tau-kernel";
import type { LoopCapabilities } from "@yophon/tau-kernel/compose";

/** A service an entry consumes (P108). */
export interface PlanNeed {
	/** The id of the entry that provides it, itself or through an api.plugin child. */
	readonly provider: string;
	/** The key object the provider and its consumers share (createServiceKey). */
	readonly key: { readonly name: string };
}

export interface PlanEntry<H extends object = NoHostApi> {
	readonly id: string;
	readonly extension: Extension<H> | InlineExtension<H>;
	/** Hard dependencies. A failed dependency also prevents this entry from starting. */
	readonly requires?: readonly string[];
	/**
	 * Services consumed (P108). Each provider is a hard dependency as in `requires` (set up first, not
	 * unloaded before this entry) and must really provide the key when this entry's setup starts. A
	 * service looked up only when it is used is not listed: it degrades when absent.
	 */
	readonly needs?: readonly PlanNeed[];
	/**
	 * What this entry needs of the loop driver (P108), checked against the capabilities the host declares
	 * (a loop factory's `capabilities`). Only declared members count, on both sides: a member this entry
	 * leaves out requires nothing, and one the host leaves out — or a host that declares nothing at all —
	 * refuses nothing, so the entry loads.
	 */
	readonly driver?: LoopCapabilities;
	/** Ordering only. A missing target can belong to an omitted optional group. */
	readonly before?: readonly string[];
	readonly after?: readonly string[];
	/** A failure may be reported and skipped without discarding the whole candidate. */
	readonly optional?: boolean;
}

export interface ExtensionPlan<H extends object = NoHostApi> {
	readonly entries: readonly PlanEntry<H>[];
	readonly warnings: readonly string[];
}

/** What an entry wants of the driver that `driver` declares it lacks, if anything (an undeclared member lacks nothing). */
function lacking(wanted: LoopCapabilities | undefined, driver: LoopCapabilities | undefined): string | undefined {
	if (!wanted || !driver) return undefined;
	const events = driver.events && new Set(driver.events);
	const lacks = (wanted.events ?? [])
		.filter((event) => events?.has(event) === false)
		.map((event) => `event "${event}"`);
	if (wanted.steering && driver.steering === false) lacks.push("steering input");
	if (wanted.followUp && driver.followUp === false) lacks.push("follow-up input");
	if (wanted.tools && driver.tools === false) lacks.push("tools");
	return lacks.length ? `the driver lacks ${lacks.join(", ")}` : undefined;
}

/**
 * Validate every edge before calling factories. Use declaration order to break ties. `driver` (P108):
 * an entry that needs what it lacks is unavailable, as a missing one is. A plan that cannot be
 * carried out throws TauError("invalid_extension"), as loading it does.
 */
export function planExtensions<H extends object = NoHostApi>(
	input: readonly PlanEntry<H>[],
	driver?: LoopCapabilities,
): ExtensionPlan<H> {
	const nodes = new Map<string, PlanEntry<H>>();
	const warnings: string[] = [];
	for (const entry of input) {
		if (!entry.id.trim()) throw new TauError("invalid_extension", "Empty extension id");
		if (nodes.has(entry.id)) throw new TauError("invalid_extension", `Duplicate extension id: ${entry.id}`);
		const inline = typeof entry.extension === "function" ? undefined : entry.extension.requires;
		const providers = (entry.needs ?? []).map((need) => {
			if (typeof need.provider !== "string" || !need.provider.trim() || typeof need.key !== "object" || !need.key)
				throw new TauError(
					"invalid_extension",
					`${entry.id}: a need names its provider's id and the shared service key`,
				);
			return need.provider;
		});
		// A need's provider is a hard dependency too: ordered, propagated and pinned like a named one.
		const requires = [...new Set([...(inline ?? []), ...(entry.requires ?? []), ...providers])];
		nodes.set(entry.id, inline?.length || providers.length ? { ...entry, requires } : entry);
	}
	const edges = new Map<string, Set<string>>();
	for (const id of nodes.keys()) edges.set(id, new Set());
	// Propagate missing required dependencies through optional groups. Keep diagnostic paths.
	const missing = new Map<string, string>();
	for (const [id, entry] of nodes) {
		const lacks = lacking(entry.driver, driver);
		if (lacks !== undefined) missing.set(id, `${id} (${lacks})`);
	}
	const unsupported = new Set(missing.keys());
	/** A cycle's path; an edge that is a need also names its key. */
	const cycle = (ids: string[]): string => {
		const notes = ids.flatMap((id, i) =>
			(nodes.get(id)?.needs ?? [])
				.filter((need) => need.provider === ids[i + 1])
				.map((need) => `${id} needs "${need.key.name}" from ${need.provider}`),
		);
		return ids.join(" -> ") + (notes.length ? ` (${notes.join(", ")})` : "");
	};
	const path: string[] = [];
	const visited = new Set<string>();
	function dependencies(id: string): void {
		if (visited.has(id) || unsupported.has(id)) return;
		if (path.includes(id))
			throw new TauError("invalid_extension", `Dependency cycle: ${cycle([...path.slice(path.indexOf(id)), id])}`);
		path.push(id);
		for (const dep of nodes.get(id)?.requires ?? []) {
			if (nodes.has(dep)) dependencies(dep);
			const reason = missing.get(dep) ?? (!nodes.has(dep) ? dep : undefined);
			if (reason !== undefined) {
				missing.set(id, `${id} -> ${reason}`);
				break;
			}
			edges.get(id)?.add(dep);
		}
		path.pop();
		visited.add(id);
	}
	for (const id of nodes.keys()) dependencies(id);
	for (const [id, entry] of nodes) {
		const reason = missing.get(id);
		if (reason !== undefined) {
			if (!entry.optional)
				throw new TauError(
					"invalid_extension",
					`${unsupported.has(id) ? "Unsupported" : "Missing"} required extension: ${reason}`,
				);
			warnings.push(`Skipping optional extension: ${reason}`);
			edges.delete(id);
		}
	}
	for (const [id, entry] of nodes) {
		if (!edges.has(id)) continue;
		for (const dir of ["before", "after"] as const) {
			for (const target of entry[dir] ?? []) {
				if (!edges.has(target)) {
					// One that was skipped has its own warning already.
					if (!nodes.has(target)) warnings.push(`${id}: ignored ${dir} constraint on absent ${target}`);
					continue;
				}
				const [later, earlier] = dir === "before" ? [target, id] : [id, target];
				edges.get(later)?.add(earlier);
			}
		}
	}
	const entries: PlanEntry<H>[] = [];
	while (edges.size) {
		const ready = Array.from(edges.keys()).find((id) => edges.get(id)?.size === 0);
		if (ready === undefined) {
			let id = edges.keys().next().value as string;
			const chain: string[] = [];
			while (!chain.includes(id)) {
				chain.push(id);
				id = edges.get(id)?.values().next().value as string;
			}
			throw new TauError(
				"invalid_extension",
				`Ordering cycle: ${[...chain.slice(chain.indexOf(id)), id].join(" -> ")}`,
			);
		}
		const entry = nodes.get(ready);
		if (entry) entries.push(entry);
		edges.delete(ready);
		for (const deps of edges.values()) deps.delete(ready);
	}
	return { entries, warnings };
}

/**
 * Prepare in a private registry. Do not expose the candidate to an Agent before this resolves.
 * `driver` (P108): what the loop driver of the agents this registry is for supports.
 */
export async function loadPlan<H extends object = NoHostApi>(
	entries: readonly PlanEntry<H>[],
	host?: HostExtensionPoints<H>,
	driver?: LoopCapabilities,
): Promise<ExtensionRegistry<H>> {
	const plan = planExtensions(entries, driver);
	const registry = host ? await ExtensionRegistry.load<H>([], { host }) : new ExtensionRegistry<H>();
	return installPlan(registry, plan, driver);
}

/** Only for an unpublished registry, including a host waiting for a project trust decision. */
async function installPlan<H extends object>(
	registry: ExtensionRegistry<H>,
	plan: ExtensionPlan<H>,
	driver: LoopCapabilities | undefined,
): Promise<ExtensionRegistry<H>> {
	const failed = new Set<string>();
	const blocked = (entry: PlanEntry<H>): string | undefined => {
		const unavailable = entry.requires?.find((id) => failed.has(id));
		if (unavailable !== undefined) return `${entry.id} requires failed extension ${unavailable}`;
		// Its providers are published by now: the registry says who really provides each key.
		const need = entry.needs?.find((item) => !registry.hasProvider(item.key, item.provider));
		return need && `${entry.id} needs service "${need.key.name}" from ${need.provider}, which does not provide it`;
	};
	registry.warnings.push(...plan.warnings);
	try {
		for (const entry of plan.entries) {
			const reason = blocked(entry);
			if (reason !== undefined) {
				const error = new TauError("invalid_extension", reason);
				if (!entry.optional) throw error;
				failed.add(entry.id);
				registry.loadErrors.push({ extension: entry.id, error });
				continue;
			}
			const factory = typeof entry.extension === "function" ? entry.extension : entry.extension.factory;
			const known = driver?.tools === false ? new Set(registry.tools.keys()) : undefined;
			const report = await registry.add([
				{ name: entry.id, factory, ...(entry.requires ? { requires: entry.requires } : {}) },
			]);
			const failure = report.errors.find((item) => item.extension === entry.id);
			if (!failure) {
				const tools = known ? [...registry.tools.keys()].filter((name) => !known.has(name)) : [];
				if (tools.length)
					registry.warnings.push(`${entry.id} registered tools the driver does not run: ${tools.join(", ")}`);
				continue;
			}
			if (!entry.optional)
				throw new TauError(
					"invalid_extension",
					`Required extension ${entry.id} failed: ${failure.error.message}`,
					failure.error,
				);
			failed.add(entry.id);
		}
		return registry;
	} catch (error) {
		await registry.dispose();
		throw error;
	}
}
