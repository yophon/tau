// The compaction events (P74, D74: defined by this package with P71's defineEvent; they were kernel
// events from P40 to P73, same names and fields). session_before_compact may cancel a compaction or
// supply its result; session_compact and session_compact_failed report how it went. The CLI's
// PreCompact and PostCompact hooks subscribe to them by name, as before.
import type {
	CompactionResult,
	EventBus,
	EventChannel,
	Extension,
	ExtensionAPI,
	ExtensionContext,
	TauAbortSignal,
} from "@yophon/tau-kernel";

import { createServiceKey } from "@yophon/tau-kernel";

declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		session_before_compact: { event: SessionBeforeCompactEvent; result: SessionBeforeCompactResult };
		session_compact: { event: SessionCompactEvent; result: undefined };
		session_compact_failed: { event: SessionCompactFailedEvent; result: undefined };
	}
}

/** What started a compaction; "overflow" = the context overflowed and the turn is retried after it (P40d, pi). */
export type CompactionReason = "manual" | "threshold" | "overflow";

/**
 * Fired before compaction runs, once the policy found something to compact; may cancel it
 * or take it over entirely (a result skips the policy's summary).
 */
export interface SessionBeforeCompactEvent {
	type: "session_before_compact";
	/** The policy's own preparation, as it is. For pi's policy (createCompactor) it is a CompactionPreparation. */
	preparation: unknown;
	customInstructions?: string;
	reason: CompactionReason;
	/** True when the failed turn is retried after this compaction (overflow recovery, pi). */
	willRetry: boolean;
	/** Aborts with the compaction (pi: required). Long-running handlers should observe it. */
	signal: TauAbortSignal;
}

export type SessionBeforeCompactResult = { cancel?: boolean; result?: CompactionResult } | undefined;

/** Fired after compaction completed. */
export interface SessionCompactEvent {
	type: "session_compact";
	result: CompactionResult;
	fromExtension: boolean;
	reason: CompactionReason;
	/** True when the failed turn is retried after this compaction (overflow recovery, pi). */
	willRetry: boolean;
}

/**
 * Fired after a compaction failed or was aborted (pi 0.84.3 shape). One the loop started on its own
 * (threshold, a queued request) leaves the turn to go on uncompacted (D14). willRetry: an overflow
 * recovery's turn would have been retried.
 */
export interface SessionCompactFailedEvent {
	type: "session_compact_failed";
	reason: CompactionReason;
	/** Error text when it failed for a non-abort reason. */
	errorMessage?: string;
	/** True when the compaction was aborted or cancelled by a session_before_compact handler. */
	aborted: boolean;
	willRetry: boolean;
	/** True when the failing compaction content came from a session_before_compact handler. */
	fromExtension: boolean;
}

/** The three channels, as one registry defines them (the first definer owns them, P71). */
export interface CompactionChannels {
	beforeCompact?: EventChannel<"session_before_compact">;
	compact?: EventChannel<"session_compact">;
	compactFailed?: EventChannel<"session_compact_failed">;
}

/** The channels defined in each registry, by its event bus. */
const CHANNELS = createServiceKey<CompactionChannels>("compaction.channels");

/** Define the three compaction events in this registry (createCompaction's extension does it itself). */
export function defineCompactionEvents(api: ExtensionAPI): CompactionChannels {
	const known = api.service(CHANNELS);
	if (known) return known;
	const beforeCompact = api.defineEvent("session_before_compact");
	const compact = api.defineEvent("session_compact");
	const compactFailed = api.defineEvent("session_compact_failed");
	const channels: CompactionChannels = {
		...(beforeCompact ? { beforeCompact } : {}),
		...(compact ? { compact } : {}),
		...(compactFailed ? { compactFailed } : {}),
	};
	api.provide(CHANNELS, channels);
	return channels;
}

/** An extension that only defines the three events (createCompaction's extension does it itself). */
export function compactionEvents(): Extension {
	return (api) => {
		defineCompactionEvents(api);
	};
}

/** The compaction events the registry of this event bus defined, if any. */
export function compactionChannels(events: EventBus): CompactionChannels | undefined {
	return events.service(CHANNELS);
}

/**
 * session_before_compact (was the kernel registry's runSessionBeforeCompact): handlers in order;
 * a cancel or a result short-circuits. A throwing handler fails the compaction (not guarded).
 */
export async function runSessionBeforeCompact(
	channel: EventChannel<"session_before_compact"> | undefined,
	event: Omit<SessionBeforeCompactEvent, "type">,
	ctx: ExtensionContext,
): Promise<NonNullable<SessionBeforeCompactResult>> {
	for (const handler of channel?.handlers() ?? []) {
		const result = await handler({ type: "session_before_compact", ...event }, ctx);
		if (result?.cancel || result?.result) return result;
	}
	return {};
}

/** session_compact: every handler, a notification (one failing does not stop the rest with an error sink). */
export async function notifySessionCompact(
	channel: EventChannel<"session_compact"> | undefined,
	event: Omit<SessionCompactEvent, "type">,
	ctx: ExtensionContext,
): Promise<void> {
	await channel?.notify({ type: "session_compact", ...event }, ctx);
}

/** session_compact_failed: every handler, a notification. */
export async function notifySessionCompactFailed(
	channel: EventChannel<"session_compact_failed"> | undefined,
	event: Omit<SessionCompactFailedEvent, "type">,
	ctx: ExtensionContext,
): Promise<void> {
	await channel?.notify({ type: "session_compact_failed", ...event }, ctx);
}
