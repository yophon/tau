import type { FileSystem, Platform } from "@yophon/tau-kernel";
import { JsonlSessionRepo, type JsonlSessionRepo as JsonlSessionRepoType, sessionDirSlug } from "@yophon/tau-sessions";

export interface BrowserSessionRepoOptions {
	fs: FileSystem;
	platform: Platform;
	rootDir?: string;
	cwd?: string;
}

export function createBrowserSessionRepo(options: BrowserSessionRepoOptions): JsonlSessionRepoType {
	const cwd = options.cwd ?? options.fs.cwd;
	const rootDir = options.rootDir ?? "/.tau/sessions";
	return new JsonlSessionRepo(options.fs, options.platform, `${rootDir}/${sessionDirSlug(cwd)}`, cwd);
}
