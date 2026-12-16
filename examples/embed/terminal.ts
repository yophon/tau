// The assistant's screen and keyboard. Two implementations: the real terminal, and a scripted one
// that "types" prepared keys so the demo in main.ts runs unattended and prints the same every time.
import { createInterface } from "node:readline";
import type { TauAbortSignal } from "@yophon/tau-kernel";

export interface Terminal {
	/** Print text as it comes, without ending the line: streamed model output. */
	write(text: string): void;
	/** Print a notice on a line of its own, ending the line streamed text left open. */
	line(text: string): void;
	/** Move to the start of a line unless already there. */
	freshLine(): void;
	/**
	 * Show `prompt` and wait for a line. Resolves undefined when the input ends, or when `signal`
	 * fires first: the question is withdrawn and the next line typed belongs to the next reader.
	 */
	readLine(prompt: string, signal?: TauAbortSignal): Promise<string | undefined>;
	/** Call `handler` each time the user presses Ctrl+C. */
	onInterrupt(handler: () => void): void;
	close(): void;
}

/** Resolves when `signal` fires; `stop()` removes the listener when the wait is over. */
function untilAborted(signal: TauAbortSignal | undefined): { fired: Promise<"aborted">; stop(): void } {
	let listener = (): void => {};
	const fired = new Promise<"aborted">((resolve) => {
		listener = () => resolve("aborted");
		if (signal?.aborted) listener();
		else signal?.addEventListener("abort", listener, { once: true });
	});
	return { fired, stop: () => signal?.removeEventListener("abort", listener) };
}

const toStdout = (text: string): void => {
	process.stdout.write(text);
};

/** Writes to `sink` and remembers whether the cursor is in the middle of a line. */
function createOutput(sink: (text: string) => void) {
	let midLine = false;
	const write = (text: string): void => {
		if (text === "") return;
		sink(text);
		midLine = !text.endsWith("\n");
	};
	const freshLine = (): void => {
		if (midLine) write("\n");
	};
	return {
		write,
		freshLine,
		line: (text: string): void => {
			freshLine();
			write(`${text}\n`);
		},
		/** The user pressed Enter: the cursor is at the start of a line again. */
		entered: (): void => {
			midLine = false;
		},
	};
}

// #region node-terminal
export function nodeTerminal(): Terminal {
	const output = createOutput(toStdout);
	const input = createInterface({ input: process.stdin });
	const lines = input[Symbol.asyncIterator]();
	// A read that a cancelled question left behind. The next question takes it over, so the line the
	// user types next is not swallowed by the withdrawn one.
	let reading: Promise<IteratorResult<string>> | undefined;
	return {
		write: output.write,
		line: output.line,
		freshLine: output.freshLine,
		async readLine(prompt, signal) {
			output.write(prompt);
			reading ??= lines.next();
			// The kernel's signal has the shape of an AbortSignal but need not be one, so listen to
			// it directly instead of handing it to an API that wants a real AbortSignal.
			const abort = untilAborted(signal);
			const result = await Promise.race([reading, abort.fired]);
			abort.stop();
			if (result === "aborted") return undefined;
			reading = undefined;
			output.entered();
			return result.done ? undefined : result.value;
		},
		// #region sigint
		// Ctrl+C reaches the process as SIGINT because this readline interface has no `output` and so
		// is not in terminal mode. With `output: process.stdout` on a terminal, readline reads the keys
		// itself: Ctrl+C then fires the interface's own "SIGINT" event (listen with input.on("SIGINT")),
		// and without a listener there readline closes the input.
		onInterrupt: (handler) => {
			process.on("SIGINT", handler);
		},
		// #endregion
		close: () => input.close(),
	};
}
// #endregion

/** A key of the scripted keyboard: a line typed and entered, or Ctrl+C. */
export const CTRL_C = Symbol("Ctrl+C");
export type Key = string | typeof CTRL_C;

export interface ScriptedTerminal extends Terminal {
	/** Queue the keys the "user" presses at the next prompts. */
	type(...keys: Key[]): void;
	pressCtrlC(): void;
}

/**
 * A terminal whose user is a script: each prompt takes the next queued key. Everything shown goes
 * to `sink`: stdout for the demo, a string a test asserts on.
 */
export function scriptedTerminal(sink: (text: string) => void = toStdout): ScriptedTerminal {
	const keys: Key[] = [];
	const handlers: (() => void)[] = [];
	const { write, line, freshLine } = createOutput(sink);
	const pressCtrlC = (): void => {
		write("^C\n");
		for (const handler of handlers) handler();
	};
	return {
		write,
		line,
		freshLine,
		type: (...more) => {
			keys.push(...more);
		},
		pressCtrlC,
		async readLine(prompt, signal) {
			write(prompt);
			const key = keys.shift();
			if (key === undefined) return undefined;
			if (key !== CTRL_C) {
				write(`${key}\n`);
				return key;
			}
			// Ctrl+C at a prompt: the host's handler cancels the run, and the question waits for its
			// signal exactly as the real terminal's does.
			const abort = untilAborted(signal);
			pressCtrlC();
			await abort.fired;
			abort.stop();
			return undefined;
		},
		onInterrupt: (handler) => {
			handlers.push(handler);
		},
		close: () => {},
	};
}
