/**
 * The TUI state container: dispatch runs the pure reducer synchronously (so
 * the controller always reads the latest state), while listeners — the Ink
 * tree — are notified at most once per frame. A burst of streamed deltas or a
 * fast paste becomes one render instead of hundreds. What the agent streams
 * waits a longer frame than what you do (#48): keys, approvals and the rest
 * keep the short one, and take along whatever was waiting.
 */
import { reduce, type UiAction, type UiState } from "./model.ts";

const FRAME_MS = 16;

/**
 * Between frames of streamed output. A redraw takes 3-15 ms and most of a turn's work is redraws.
 * Longer than Ink's own throttle (34 ms): shorter, and in full screen Ink skips every second frame.
 */
const STREAM_FRAME_MS = 40;

/** What arrives while the agent works; `relayout` comes from markdown transformers (elsewhere flush() follows it). */
const STREAMED: ReadonlySet<UiAction["type"]> = new Set(["agent-event", "tool-rendered", "relayout"]);

export class TuiStore {
	private state: UiState;
	private readonly listeners = new Set<() => void>();
	private scheduled: { timer: ReturnType<typeof setTimeout>; at: number } | undefined;
	/** Commits what the listeners scheduled (set by the app; see flush). */
	private commit: (() => void) | undefined;
	/** Draws a committed frame now (set by the full-screen app; see setDraw). */
	private draw: (() => void) | undefined;
	/** The waiting frame shows something you did. */
	private urgent = false;

	constructor(initial: UiState) {
		this.state = initial;
	}

	/**
	 * React 19 commits a store change in a microtask (P62: React 18's legacy root did it at once).
	 * Where a frame must be drawn now — a redraw inside one synchronized write, a resize repaint,
	 * the last frame before unmounting — flush() calls this after the listeners.
	 */
	setCommit(commit: () => void): void {
		this.commit = commit;
	}

	/**
	 * Full screen: Ink holds a frame back for up to 34 ms after the one before, so while text streams
	 * a key would wait behind it. A frame that shows what you did is committed and drawn at once.
	 */
	setDraw(draw: () => void): void {
		this.draw = draw;
	}

	getState = (): UiState => this.state;

	dispatch = (action: UiAction): void => {
		const next = reduce(this.state, action);
		if (next === this.state) return;
		this.state = next;
		const streamed = STREAMED.has(action.type);
		if (!streamed) this.urgent = true;
		this.schedule(streamed ? STREAM_FRAME_MS : FRAME_MS);
	};

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	/** Notify now and commit (tests, redraws, and before unmounting so the last frame is drawn). */
	flush(): void {
		if (this.scheduled !== undefined) {
			clearTimeout(this.scheduled.timer);
			this.scheduled = undefined;
		}
		this.urgent = false;
		for (const listener of this.listeners) listener();
		this.commit?.();
	}

	/** Notify within `ms`: a frame already due by then does, a later one is brought forward. */
	private schedule(ms: number): void {
		const at = performance.now() + ms;
		if (this.scheduled !== undefined) {
			if (this.scheduled.at <= at) return;
			clearTimeout(this.scheduled.timer);
		}
		const timer = setTimeout(() => {
			this.scheduled = undefined;
			const urgent = this.urgent;
			this.urgent = false;
			for (const listener of this.listeners) listener();
			if (!urgent || !this.draw) return;
			this.commit?.();
			this.draw();
		}, ms);
		this.scheduled = { timer, at };
	}
}
