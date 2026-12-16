import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * Stable sha256 digest of a directory's source files (P15 trust integrity):
 * sorted relative paths and file bytes, skipping dotfiles (editor/OS noise
 * like .DS_Store) and node_modules (dependency churn is not a trust change —
 * the loaded extension source is). Returns undefined when the directory does
 * not exist, so "no extensions dir" and "empty extensions dir" stay distinct.
 *
 * Symbolic links are followed the way the extension loader follows them (P121):
 * a link counts as its relative path plus its target's bytes, wherever the
 * target lives; a link to a directory is walked, except one that leads back
 * into a directory being walked (a cycle), which counts by path alone; a
 * dangling link counts by path with its content recorded as missing.
 */
export async function digestDirectory(dir: string): Promise<string | undefined> {
	try {
		await readdir(dir);
	} catch {
		return undefined;
	}
	const files: { path: string; content: "read" | "missing" | "cycle" }[] = [];
	const walk = async (current: string, prefix: string, ancestors: Set<string>): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			const path = join(current, entry.name);
			if (entry.isSymbolicLink()) {
				let target: Awaited<ReturnType<typeof stat>>;
				try {
					target = await stat(path);
				} catch {
					files.push({ path: relative, content: "missing" });
					continue;
				}
				if (target.isFile()) files.push({ path: relative, content: "read" });
				else if (target.isDirectory()) {
					const real = await realpath(path).catch(() => path);
					if (ancestors.has(real)) files.push({ path: relative, content: "cycle" });
					else await walk(path, relative, new Set([...ancestors, real]));
				}
			} else if (entry.isDirectory()) {
				const real = await realpath(path).catch(() => path);
				await walk(path, relative, new Set([...ancestors, real]));
			} else if (entry.isFile()) files.push({ path: relative, content: "read" });
		}
	};
	await walk(dir, "", new Set([await realpath(dir).catch(() => dir)]));
	files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const hash = createHash("sha256");
	for (const file of files) {
		hash.update(file.path);
		hash.update("\0");
		if (file.content === "missing") hash.update("<missing>");
		else if (file.content === "cycle") hash.update("<cycle>");
		else {
			try {
				hash.update(await readFile(join(dir, file.path)));
			} catch {
				hash.update("<unreadable>");
			}
		}
		hash.update("\0");
	}
	return hash.digest("hex");
}
