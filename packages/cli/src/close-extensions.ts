import type { ExtensionRegistry } from "@yophon/tau-kernel";

/** P107: deadlines are the host's. Disposal has a separate absolute upper bound. */
export async function closeExtensions(registry: ExtensionRegistry): Promise<void> {
	const timers: ReturnType<typeof setTimeout>[] = [];
	const deadline = (ms: number) => new Promise<void>((resolve) => timers.push(setTimeout(resolve, ms)));
	try {
		const report = await registry.close({ drainDeadline: deadline(5000), disposeDeadline: deadline(10000) });
		if (report.state === "degraded") {
			process.stderr.write(
				`Extension shutdown incomplete: ${report.errors.map((error) => error.message).join(", ")}\n`,
			);
		}
	} finally {
		for (const timer of timers) clearTimeout(timer);
	}
}
