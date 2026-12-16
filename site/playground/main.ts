// The tau playground: one scenario, run twice side by side on the real kernel, in the browser.
// Plain TypeScript and DOM. scripts/site-playground.mjs bundles this file into one ES module; the
// site imports it and calls mount().
import type { RetryEvent } from "@yophon/tau-ext-retry";
import type { ApprovalHandler, ApprovalRequest } from "@yophon/tau-permissions";
import { SOURCES } from "./.generated/sources.ts";
import { type Lang, STRINGS, type Strings } from "./i18n.ts";
import css from "./playground.css";
import { agentRun, describe, type Follower, follow, loopRun, type Outcome, type Run } from "./run.ts";
import type { Host, Scenario } from "./scenario.ts";
import { answer } from "./scenarios/answer.ts";
import { approval } from "./scenarios/approval.ts";
import { cancel } from "./scenarios/cancel.ts";
import { retry } from "./scenarios/retry.ts";
import { tool } from "./scenarios/tool.ts";

const SCENARIOS: readonly Scenario[] = [answer, tool, retry, approval, cancel];

/** Milliseconds between two events of a column, so that their order can be read as they arrive. */
const PACE_MS = 70;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

/** Set `node` to `text`, with the words between backticks as code. */
function rich(node: HTMLElement, text: string): void {
	node.replaceChildren(...text.split("`").map((part, index) => (index % 2 === 1 ? el("code", "tp-code", part) : part)));
}

function button(className: string, label: string, action: string): HTMLButtonElement {
	const node = el("button", className, label);
	node.type = "button";
	node.dataset.tpAction = action;
	return node;
}

/** One of the two columns: a note, the answer, the events, the approval question, the result. */
class Column {
	readonly root: HTMLElement;
	private readonly note = el("div", "tp-note");
	private readonly answer = el("div", "tp-answer");
	private readonly events = el("ol", "tp-events");
	private readonly approval = el("div", "tp-approval");
	private readonly result = el("div", "tp-result");
	private readonly strings: Strings;

	constructor(id: "loop" | "agent", title: string, entry: string, strings: Strings) {
		this.strings = strings;
		this.root = el("section", "tp-column");
		this.root.dataset.tpColumn = id;
		const head = el("div", "tp-column-head");
		head.append(el("span", "tp-column-title", title), el("code", "tp-code", entry));
		this.events.setAttribute("aria-label", strings.events);
		this.result.setAttribute("role", "status");
		this.root.append(
			head,
			this.note,
			el("div", "tp-label", strings.answer),
			this.answer,
			el("div", "tp-label", strings.events),
			this.events,
			this.approval,
			this.result,
		);
		this.clear();
	}

	setNote(text: string): void {
		rich(this.note, text);
	}

	/** Back to the state before a run. */
	clear(): void {
		this.setAnswer("");
		this.events.replaceChildren(el("li", "tp-events-empty", this.strings.eventsEmpty));
		this.closeApproval();
		this.setResult("idle", this.strings.idle);
	}

	begin(): void {
		this.events.replaceChildren();
		this.setResult("running", this.strings.running);
	}

	setAnswer(text: string): void {
		this.answer.textContent = text === "" ? this.strings.answerEmpty : text;
		this.answer.classList.toggle("tp-answer-empty", text === "");
	}

	/** One row of the event list. A callback row did not come from the event stream. */
	addRow(source: "stream" | "callback", type: string, detail: string): void {
		const row = el("li", "tp-event");
		row.dataset.tpEvent = type;
		row.dataset.tpSource = source;
		row.append(el("span", "tp-event-type", type));
		if (source === "callback") {
			const tag = el("span", "tp-event-tag", this.strings.callback);
			tag.title = this.strings.callbackHint;
			row.append(tag);
		}
		row.append(el("span", "tp-event-detail", detail));
		this.events.append(row);
		this.events.scrollTop = this.events.scrollHeight;
	}

	/** Show the approval question. `answer` is called with the button pressed. */
	openApproval(request: ApprovalRequest, answer: (allowed: boolean) => void): void {
		const question = el("div", "tp-approval-question", this.strings.approvalQuestion);
		const call = el("code", "tp-code", `${request.toolName}(${JSON.stringify(request.args)})`);
		const risk = el("span", "tp-approval-risk", `${this.strings.approvalRisk}: ${request.risk}`);
		const allow = button("tp-button tp-button-primary", this.strings.allow, "allow");
		const decline = button("tp-button", this.strings.decline, "decline");
		allow.addEventListener("click", () => answer(true));
		decline.addEventListener("click", () => answer(false));
		const buttons = el("div", "tp-approval-buttons");
		buttons.append(allow, decline);
		this.approval.replaceChildren(question, call, risk, buttons);
		this.approval.classList.add("tp-approval-open");
		this.approval.scrollIntoView({ block: "nearest" });
	}

	closeApproval(): void {
		this.approval.replaceChildren();
		this.approval.classList.remove("tp-approval-open");
	}

	finish(outcome: Outcome, requests: number): void {
		const { strings } = this;
		const verdict =
			outcome.status === "answered"
				? strings.answered
				: outcome.status === "cancelled"
					? strings.cancelled
					: `${outcome.status === "failed" ? strings.failed : strings.threw}${outcome.error}`;
		const detail = [
			`stopReason: ${outcome.stopReason ?? "-"}`,
			`aborted: ${outcome.aborted}`,
			`${strings.requests}: ${requests}`,
		].join(" · ");
		this.setResult(outcome.status, verdict, detail);
		this.result.dataset.tpRequests = String(requests);
	}

	private setResult(status: string, verdict: string, detail?: string): void {
		this.result.dataset.tpOutcome = status;
		delete this.result.dataset.tpRequests;
		const line = el("div", "tp-result-verdict");
		line.append(el("span", "tp-result-label", this.strings.result), verdict);
		this.result.replaceChildren(line);
		if (detail !== undefined) this.result.append(el("div", "tp-result-detail", detail));
	}
}

/** One press of Run: the two runs, and whether the page still shows them. */
interface Session {
	/** False once Reset, a scenario change or unmount took the columns away from this session. */
	live: boolean;
	cancelled: boolean;
	runs: Run[];
}

/** Render the playground into `root`. Returns the function that removes it again. */
export function mount(root: HTMLElement, options: { lang: Lang }): () => void {
	const lang: Lang = options.lang === "zh" ? "zh" : "en";
	const strings = STRINGS[lang];
	let selected = SCENARIOS[0];
	let session: Session | undefined;

	const container = el("div", "tp-root");
	container.lang = lang === "zh" ? "zh-CN" : "en";
	container.append(el("style", "", css));

	// Toolbar: the scenarios, then Run, Cancel and Reset.
	const tabs = el("div", "tp-tabs");
	tabs.setAttribute("role", "group");
	tabs.setAttribute("aria-label", strings.scenarios);
	const tabButtons = SCENARIOS.map((scenario) => {
		const tab = el("button", "tp-tab", scenario.title[lang]);
		tab.type = "button";
		tab.dataset.tpScenario = scenario.id;
		tab.addEventListener("click", () => select(scenario));
		tabs.append(tab);
		return tab;
	});
	const runButton = button("tp-button tp-button-primary", strings.run, "run");
	const cancelButton = button("tp-button", strings.cancel, "cancel");
	const resetButton = button("tp-button", strings.reset, "reset");
	const actions = el("div", "tp-actions");
	actions.append(runButton, cancelButton, resetButton);
	const toolbar = el("div", "tp-toolbar");
	toolbar.append(tabs, actions);

	const summary = el("div", "tp-summary");
	const promptText = el("span", "tp-prompt-text");
	const prompt = el("div", "tp-prompt");
	prompt.append(el("span", "tp-label", strings.prompt), promptText);

	const loopColumn = new Column("loop", strings.loopTitle, "runLoop()", strings);
	const agentColumn = new Column("agent", strings.agentTitle, "new Agent()", strings);
	const columns = el("div", "tp-columns");
	columns.append(loopColumn.root, agentColumn.root);

	const sourcePath = el("code", "tp-code");
	const sourceHead = el("div", "tp-label", `${strings.source} `);
	sourceHead.append(sourcePath);
	const sourceCode = el("pre", "tp-source-code");
	const source = el("div", "tp-source");
	source.append(sourceHead, sourceCode);

	const offline = el("div", "tp-offline");
	rich(offline, strings.offline);

	container.append(toolbar, summary, prompt, columns, source, offline);
	root.append(container);

	function setRunning(running: boolean): void {
		runButton.disabled = running;
		cancelButton.disabled = !running;
		container.dataset.tpRunning = String(running);
	}

	/** Leave the current runs: cancel them and stop showing what they still produce. */
	function reset(): void {
		if (session) {
			session.live = false;
			cancelRuns(session);
			session = undefined;
		}
		loopColumn.clear();
		agentColumn.clear();
		setRunning(false);
	}

	function select(scenario: Scenario): void {
		reset();
		selected = scenario;
		for (const [index, tab] of tabButtons.entries()) {
			tab.setAttribute("aria-pressed", String(SCENARIOS[index] === scenario));
		}
		container.dataset.tpSelected = scenario.id;
		rich(summary, scenario.summary[lang]);
		promptText.textContent = scenario.prompt;
		loopColumn.setNote(scenario.notes.loop[lang]);
		agentColumn.setNote(scenario.notes.agent[lang]);
		sourcePath.textContent = `site/playground/scenarios/${scenario.id}.ts`;
		sourceCode.textContent = SOURCES[scenario.id] ?? "";
	}

	function cancelRuns(current: Session): void {
		current.cancelled = true;
		for (const run of current.runs) run.cancel();
	}

	/** Run one column to its end and show how it ended. */
	async function runColumn(current: Session, column: Column, make: () => Run | Promise<Run>): Promise<void> {
		let outcome: Outcome;
		let requests = 0;
		try {
			const run = await make();
			// Cancel was pressed before this run existed. An idle Agent ignores abort(), so it is
			// cancelled at its first event instead.
			let late = current.cancelled;
			current.runs.push(run);
			const follower: Follower = {
				onEvent(event) {
					if (late) {
						late = false;
						run.cancel();
					}
					if (current.live) column.addRow("stream", event.type, describe(event));
				},
				onText(text) {
					if (current.live) column.setAnswer(text);
				},
				// A session the page no longer shows drains without waiting.
				pace: () => (current.live ? PACE_MS : 0),
			};
			outcome = await follow(run, follower);
			requests = run.requests();
		} catch (error) {
			outcome = { status: "threw", error: error instanceof Error ? error.message : String(error), aborted: false };
		}
		if (current.live) column.finish(outcome, requests);
	}

	async function start(): Promise<void> {
		if (session) return;
		const current: Session = { live: true, cancelled: false, runs: [] };
		session = current;
		const scenario = selected;
		loopColumn.clear();
		agentColumn.clear();
		loopColumn.begin();
		agentColumn.begin();
		setRunning(true);

		// The approval question of the Agent column. The Promise is settled by the two buttons.
		const ask: ApprovalHandler = (request, signal) =>
			new Promise<boolean>((resolve) => {
				if (!current.live) {
					resolve(false);
					return;
				}
				const call = `${request.toolName}(${JSON.stringify(request.args)})`;
				agentColumn.addRow("callback", "ask", `${call}, ${request.risk} risk`);
				let settled = false;
				const settle = (allowed: boolean, detail: string): void => {
					if (settled) return;
					settled = true;
					if (current.live) {
						agentColumn.closeApproval();
						agentColumn.addRow("callback", "ask", detail);
					}
					resolve(allowed);
				};
				agentColumn.openApproval(request, (allowed) => settle(allowed, `answered: ${allowed}`));
				// The run was cancelled while the question was open. The call is already settled as
				// cancelled and the answer is ignored, so take the question back.
				signal?.addEventListener("abort", () => settle(false, "withdrawn: the run was cancelled"), { once: true });
			});
		const onRetryEvent = (event: RetryEvent): void => {
			if (!current.live) return;
			const detail =
				event.type === "auto_retry_start"
					? `attempt ${event.attempt}/${event.maxAttempts}, delayMs: ${event.delayMs} (${event.errorMessage})`
					: `success: ${event.success}, attempt: ${event.attempt}${event.finalError ? ` (${event.finalError})` : ""}`;
			agentColumn.addRow("callback", event.type, detail);
		};
		const host: Host = { ask, onRetryEvent };

		await Promise.all([
			runColumn(current, loopColumn, () => loopRun(scenario)),
			runColumn(current, agentColumn, () => agentRun(scenario, host)),
		]);
		if (session === current) {
			session = undefined;
			setRunning(false);
		}
	}

	runButton.addEventListener("click", () => void start());
	cancelButton.addEventListener("click", () => {
		if (session) cancelRuns(session);
	});
	resetButton.addEventListener("click", reset);
	select(selected);

	return () => {
		reset();
		container.remove();
	};
}
