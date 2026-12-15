// The contract between build-watch (the provider) and the extensions that use it. Only the key and
// the type live here: no state, so importing this module never ties two registries together.
// #region contract
import { createServiceKey } from "@yophon/tau-kernel";

/** What build-watch offers to the other extensions of the same registry. */
export interface BuildWatchService {
	/** Builds still running. With a session id: only the builds that session started. */
	running(sessionId?: string): number;
}

/**
 * The provider and every consumer import this one object. Keys are compared by identity; the name
 * only appears in error messages.
 */
export const buildWatchKey = createServiceKey<BuildWatchService>("build-watch");
// #endregion
