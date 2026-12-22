// Debt #48: how often the TUI redraws while the agent works, and what a redraw may reuse.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { render } from "ink-testing-library";
import React from "react";
import { SPINNER_FRAMES } from "../src/tui/format.ts";
import { fromText } from "../src/tui/input/editor.ts";
import { type ApprovalPromptRequest, type Block, initialState, type ToolBlock } from "../src/tui/model.ts";
import { ActivityLine } from "../src/tui/render/bottom.ts";
import { blockLines, type LineOptions, liveBlockLines } from "../src/tui/render/lines.ts";
import { markdownTransformsChanged, setMarkdownTransforms } from "../src/tui/render/markdown.ts";
import { TuiStore } from "../src/tui/store.ts";

const OPTIONS: LineOptions = { width: 80, verbose: false, showReasoning: false, colors: false };

function newStore(): { store: TuiStore; drawn: string[] } {
	const created = new TuiStore(
		initialState({
			model: "m",
			mode: "default",
			contextTokens: 0,
			inputTokens: 0,
			outputTokens: 0,
			costUsd: 0,
			cwd: "/",
			items: [],
		}),
	);
	// What each redraw showed: the streamed text, then the input box.
	const drawn: string[] = [];
	created.subscribe(() => {
		const state = created.getState();
		const live = state.live[0];
		drawn.push(`${live?.kind === "assistant" ? live.text : ""}|${state.editor.text}`);
	});
	return { store: created, drawn };
}

describe("#48: redraws while the agent streams", () => {
	beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
	afterEach(() => mock.timers.reset());

	const delta = (target: TuiStore, text: string) =>
		target.dispatch({ type: "agent-event", event: { type: "text_delta", delta: text }, at: 0 });
	const type = (target: TuiStore, text: string) => target.dispatch({ type: "editor", editor: fromText(text) });

	it("draws what streams every 40 ms, all of it at once", () => {
		const { store: target, drawn } = newStore();
		delta(target, "a");
		mock.timers.tick(30);
		delta(target, "b");
		assert.deepEqual(drawn, []);
		mock.timers.tick(10);
		assert.deepEqual(drawn, ["ab|"]);
		mock.timers.tick(100);
		assert.equal(drawn.length, 1, "nothing new, nothing drawn");
	});

	it("draws a key within 16 ms, with the text that was waiting, and does not draw twice", () => {
		const { store: target, drawn } = newStore();
		delta(target, "a");
		type(target, "k");
		mock.timers.tick(15);
		assert.deepEqual(drawn, []);
		mock.timers.tick(1);
		assert.deepEqual(drawn, ["a|k"]);
		mock.timers.tick(100);
		assert.equal(drawn.length, 1);
	});

	it("streamed text does not hold back a key that is waiting", () => {
		const { store: target, drawn } = newStore();
		type(target, "k");
		delta(target, "a");
		mock.timers.tick(16);
		assert.deepEqual(drawn, ["a|k"]);
	});

	it("an approval opens within 16 ms", () => {
		const { store: target, drawn } = newStore();
		delta(target, "a");
		const request: ApprovalPromptRequest = { toolCallId: "1", toolName: "bash", args: {}, risk: "medium" };
		target.dispatch({ type: "approval-open", id: 1, request });
		mock.timers.tick(16);
		assert.equal(drawn.length, 1);
		assert.equal(target.getState().approval?.id, 1);
	});

	it("a frame with a key in it is committed and drawn at once; one with only streamed text is left to Ink", () => {
		const { store: target, drawn } = newStore();
		const calls: string[] = [];
		target.setCommit(() => calls.push(`commit ${drawn.length}`));
		target.setDraw(() => calls.push("draw"));
		delta(target, "a");
		mock.timers.tick(40);
		assert.deepEqual([drawn.length, calls], [1, []]);
		type(target, "k");
		delta(target, "b");
		mock.timers.tick(16);
		assert.deepEqual([drawn.length, calls], [2, ["commit 2", "draw"]]);
		delta(target, "c");
		mock.timers.tick(40);
		assert.deepEqual([drawn.length, calls.length], [3, 2], "the next streamed frame is not");
	});

	it("flush draws at once and leaves nothing waiting", () => {
		const { store: target, drawn } = newStore();
		let commits = 0;
		target.setCommit(() => commits++);
		delta(target, "a");
		target.flush();
		assert.deepEqual(drawn, ["a|"]);
		assert.equal(commits, 1);
		mock.timers.tick(100);
		assert.equal(drawn.length, 1);
		delta(target, "b");
		mock.timers.tick(40);
		assert.deepEqual(drawn, ["a|", "ab|"]);
	});
});

describe("#48: the spinner", () => {
	it("steps in the frames drawn anyway, and by itself only when there are none", async () => {
		mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
		const line = () =>
			React.createElement(ActivityLine, { activity: "Thinking", startedAt: undefined, tokens: 0, waiting: false });
		// Let React run its effects (they start the timer).
		const settle = async () => {
			for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
		};
		const ink = render(line());
		try {
			await settle();
			const step = () => SPINNER_FRAMES.indexOf((ink.lastFrame() ?? "").charAt(0));
			assert.equal(step(), 0);
			const steps: number[] = [];
			for (let i = 1; i <= 9; i++) {
				mock.timers.tick(39);
				await settle();
				const before = ink.frames.length;
				mock.timers.tick(1);
				await settle();
				assert.equal(ink.frames.length, before, "no frame of its own while others are drawn");
				ink.rerender(line());
				await settle();
				steps.push(step());
			}
			assert.deepEqual(steps, [0, 0, 1, 1, 1, 2, 2, 2, 3]);
			for (const expected of [4, 5]) {
				mock.timers.tick(120);
				await settle();
				assert.equal(step(), expected);
			}
		} finally {
			ink.unmount();
			mock.timers.reset();
		}
	});
});

const tool = (fields: Partial<ToolBlock>): ToolBlock => ({
	kind: "tool",
	id: "t",
	callId: "c",
	name: "bash",
	args: { command: "make" },
	status: "running",
	output: "",
	...fields,
});

describe("#48: rows kept for blocks still changing", () => {
	afterEach(() => setMarkdownTransforms(undefined));

	it("the same block at the same options is laid out once; a changed one, or other options, again", () => {
		const block = tool({ output: "1\n2\n3\n4\n5\n6\n7\n" });
		const first = liveBlockLines(block, OPTIONS, false);
		assert.deepEqual(first, blockLines(block, OPTIONS));
		assert.equal(liveBlockLines(block, { ...OPTIONS }, false), first, "same array: not laid out again");

		const grown = liveBlockLines({ ...block, output: `${block.output}8\n` }, OPTIONS, false);
		assert.equal(grown.at(-1), "    8");

		const others: Array<Partial<LineOptions>> = [
			{ width: 40 },
			{ verbose: true },
			{ showReasoning: true },
			{ colors: true },
		];
		for (const other of others) {
			const options = { ...OPTIONS, ...other };
			const rows = liveBlockLines(block, options, false);
			assert.notEqual(rows, first, JSON.stringify(other));
			assert.deepEqual(rows, blockLines(block, options), JSON.stringify(other));
		}
		assert.equal(liveBlockLines(block, { ...OPTIONS, verbose: true }, false).length, 9, "opened: all seven lines");
	});

	it("new markdown transformer output draws finished text again", () => {
		let output = "one";
		setMarkdownTransforms(() => output);
		const block: Block = { kind: "assistant", id: "a", text: "source", done: true };
		assert.deepEqual(liveBlockLines(block, OPTIONS, true), ["", "one"]);
		output = "two";
		markdownTransformsChanged();
		assert.deepEqual(liveBlockLines(block, OPTIONS, true), ["", "two"]);
	});

	it("with markdown transformers, streaming text is drawn from their latest output every time", () => {
		let output = "one";
		setMarkdownTransforms(() => output);
		const answer: Block = { kind: "assistant", id: "a", text: "source", done: false };
		const thinking: Block = { kind: "reasoning", id: "r", text: "source", done: false };
		const options = { ...OPTIONS, showReasoning: true };
		for (const block of [answer, thinking]) {
			output = "one";
			assert.deepEqual(liveBlockLines(block, options, true), ["", "one"]);
			// The block is the same object and no version was bumped: only the output is newer.
			output = "two";
			assert.deepEqual(liveBlockLines(block, options, true), ["", "two"]);
		}
	});
});

describe("#48: text drawn as it streams", () => {
	it("gives the same rows as drawing it whole, at every length and across width changes", () => {
		const text = [
			"Intro with `code` and **bold** words that wrap onto another row of the screen.",
			"- item one, long enough to wrap under its own indent when the terminal is narrow",
			"- item one, long enough to wrap under its own indent when the terminal is narrow",
			"```",
			"\tconst a = 1; // 中文 comment, long enough to wrap at the narrow width",
			"",
			"\tconst a = 1; // 中文 comment, long enough to wrap at the narrow width",
			"```",
			"> quoted",
		].join("\n");
		for (let end = 1; end <= text.length; end += 3) {
			const options = { ...OPTIONS, colors: true, width: end % 2 === 0 ? 80 : 32 };
			const block = { kind: "assistant" as const, id: "a", text: text.slice(0, end) };
			// A finished block takes the path without reuse; a fence without a language is not highlighted there either.
			const whole = blockLines({ ...block, done: true }, options);
			assert.deepEqual(blockLines({ ...block, done: false }, options), whole, `${end} characters`);
		}
	});

	it("only the last line of a command's output is taken for its exit code", () => {
		const rows = (output: string) => blockLines(tool({ output }), OPTIONS).slice(2);
		assert.deepEqual(rows("Exit code 3\nmore\nExit code 1\n"), ["  ⎿ Exit code 3", "    more"]);
		assert.deepEqual(rows("Exit code 1"), []);
		assert.deepEqual(rows("see Exit code 1"), ["  ⎿ see Exit code 1"]);
	});
});
