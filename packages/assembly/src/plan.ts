// P96: explicit dependencies (DSH Cordis inject), stable setup order (pi) and a candidate
// registry (OpenCode's grouped activation). Hosts decide which code is trusted before planning.
import {
	type Extension,
	ExtensionRegistry,
	type HostExtensionPoints,
	type InlineExtension,
	type NoHostApi,
} from "@yophon/tau-kernel";

export interface PlanEntry<H extends object = NoHostApi> {
	readonly id: string;
	readonly extension: Extension<H> | InlineExtension<H>;
	/** Hard dependencies. A failed dependency also prevents this entry from starting. */
	readonly requires?: readonly string[];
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

/** Validate every edge before calling factories. Use declaration order to break ties. */
export function planExtensions<H extends object = NoHostApi>(input: readonly PlanEntry<H>[]): ExtensionPlan<H> {
	const nodes = new Map<string, PlanEntry<H>>();
	const warnings: string[] = [];
	for (const entry of input) {
		if (!entry.id.trim()) throw new Error("Empty extension id");
		if (nodes.has(entry.id)) throw new Error(`Duplicate extension id: ${entry.id}`);
		const inline = typeof entry.extension === "function" ? undefined : entry.extension.requires;
		nodes.set(
			entry.id,
			inline?.length ? { ...entry, requires: [...new Set([...inline, ...(entry.requires ?? [])])] } : entry,
		);
	}
	const edges = new Map<string, Set<string>>();
	for (const id of nodes.keys()) edges.set(id, new Set());
	// Propagate missing required dependencies through optional groups. Keep diagnostic paths.
	const missing = new Map<string, string>();
	const path: string[] = [];
	const visited = new Set<string>();
	function dependencies(id: string): void {
		if (visited.has(id)) return;
		if (path.includes(id)) throw new Error(`Dependency cycle: ${[...path, id].join(" -> ")}`);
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
			if (!entry.optional) throw new Error(`Missing required extension: ${reason}`);
			warnings.push(`Skipping optional extension: ${reason}`);
			edges.delete(id);
		}
	}
	for (const [id, entry] of nodes) {
		if (!edges.has(id)) continue;
		for (const dir of ["before", "after"] as const) {
			for (const target of entry[dir] ?? []) {
				if (!edges.has(target)) {
					warnings.push(`${id}: ignored ${dir} constraint on absent ${target}`);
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
			throw new Error(`Ordering cycle: ${[...chain.slice(chain.indexOf(id)), id].join(" -> ")}`);
		}
		const entry = nodes.get(ready);
		if (entry) entries.push(entry);
		edges.delete(ready);
		for (const deps of edges.values()) deps.delete(ready);
	}
	return { entries, warnings };
}

/** Prepare in a private registry. Do not expose the candidate to an Agent before this resolves. */
export async function loadPlan<H extends object = NoHostApi>(
	entries: readonly PlanEntry<H>[],
	host?: HostExtensionPoints<H>,
): Promise<ExtensionRegistry<H>> {
	const plan = planExtensions(entries);
	const registry = host ? await ExtensionRegistry.load<H>([], { host }) : new ExtensionRegistry<H>();
	return installPlan(registry, plan);
}

/** Only for an unpublished registry, including a host waiting for a project trust decision. */
async function installPlan<H extends object>(
	registry: ExtensionRegistry<H>,
	plan: ExtensionPlan<H>,
): Promise<ExtensionRegistry<H>> {
	const failed = new Set<string>();
	registry.warnings.push(...plan.warnings);
	try {
		for (const entry of plan.entries) {
			const unavailable = entry.requires?.find((id) => failed.has(id));
			if (unavailable !== undefined) {
				const error = new Error(`${entry.id} requires failed extension ${unavailable}`);
				if (!entry.optional) throw error;
				failed.add(entry.id);
				registry.loadErrors.push({ extension: entry.id, error });
				continue;
			}
			const factory = typeof entry.extension === "function" ? entry.extension : entry.extension.factory;
			const report = await registry.add([
				{ name: entry.id, factory, ...(entry.requires ? { requires: entry.requires } : {}) },
			]);
			const failure = report.errors.find((item) => item.extension === entry.id);
			if (!failure) continue;
			if (!entry.optional)
				throw new Error(`Required extension ${entry.id} failed: ${failure.error.message}`, {
					cause: failure.error,
				});
			failed.add(entry.id);
		}
		return registry;
	} catch (error) {
		await registry.dispose();
		throw error;
	}
}
