// The site's playground in a headless Chromium: the five scenarios, each in both columns.
//   BROWSER_BIN=/path/to/chrome node scripts/smoke-site-playground.mjs [--screenshots <dir>]
//   node scripts/smoke-site-playground.mjs --serve [port]     only build and serve dev.html, no browser
// Builds the bundle into a temporary directory (scripts/site-playground.mjs --outdir), serves
// site/playground/dev.html with it, and drives the page over the DevTools protocol (Node's own
// WebSocket, no dependency). After the page has loaded the browser is put offline; the run fails if
// the page asks for anything but its own two files.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const args = process.argv.slice(2);
const flagValue = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const serveOnly = args.includes("--serve");
const shots = flagValue("--screenshots") && resolve(flagValue("--screenshots"));

const PAGE_PATH = "/playground/dev.html";
const BUNDLE_PATH = "/.content/public/playground-app/playground.js";

const temp = mkdtempSync(join(tmpdir(), "tau-site-playground-"));
const outdir = join(temp, "out");
let server;
let chrome;
let cdp;

try {
	// ── build and serve ──────────────────────────────────────────────────────────
	execFileSync(process.execPath, [join(root, "scripts", "site-playground.mjs"), "--outdir", outdir], {
		stdio: ["ignore", serveOnly ? "inherit" : "ignore", "inherit"],
	});
	const files = new Map([
		[PAGE_PATH, [join(root, "site", "playground", "dev.html"), "text/html; charset=utf-8"]],
		[BUNDLE_PATH, [join(outdir, "playground.js"), "text/javascript; charset=utf-8"]],
	]);
	/** Every path the server was asked for, in order. */
	const served = [];
	server = createServer((req, res) => {
		const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
		served.push(path);
		const file = files.get(path);
		if (!file) {
			res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
			res.end("Not found");
			return;
		}
		res.writeHead(200, { "content-type": file[1], "cache-control": "no-store" });
		res.end(readFileSync(file[0]));
	});
	const port = serveOnly ? Number.parseInt(flagValue("--serve") ?? "", 10) || 8766 : 0;
	await new Promise((done, fail) => {
		server.once("error", fail);
		server.listen(port, "127.0.0.1", done);
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	const pageUrl = `${origin}${PAGE_PATH}`;

	if (serveOnly) {
		console.log(`tau playground: ${pageUrl}  (Chinese: ${pageUrl}?lang=zh)`);
		console.log("Ctrl+C stops the server.");
		await new Promise((done) => process.once("SIGINT", done));
	} else {
		// ── the browser ────────────────────────────────────────────────────────────
		const browser = [
			process.env.BROWSER_BIN,
			"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
			"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
			"/usr/bin/google-chrome",
			"/usr/bin/chromium",
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
		].find((candidate) => candidate && existsSync(candidate));
		if (!browser) {
			throw new Error("No Chromium-compatible browser found. Set BROWSER_BIN to run the playground smoke.");
		}
		const profile = join(temp, "profile");
		chrome = spawn(browser, [
			"--headless=new",
			"--disable-gpu",
			"--no-first-run",
			"--no-default-browser-check",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			"about:blank",
		]);
		let debugPort;
		for (let i = 0; i < 400 && !debugPort; i++) {
			await sleep(50);
			const file = join(profile, "DevToolsActivePort");
			if (existsSync(file)) debugPort = readFileSync(file, "utf8").split("\n")[0]?.trim();
		}
		if (!debugPort) throw new Error("the browser did not open its DevTools port");
		const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
		const target = targets.find((candidate) => candidate.type === "page");
		cdp = new WebSocket(target.webSocketDebuggerUrl);
		await new Promise((done, fail) => {
			cdp.addEventListener("open", done, { once: true });
			cdp.addEventListener("error", () => fail(new Error("no DevTools connection")), { once: true });
		});

		let nextId = 0;
		const waiting = new Map();
		/** What the page asked the network for, and what went wrong in it. */
		const requested = [];
		const pageErrors = [];
		cdp.addEventListener("message", ({ data }) => {
			const message = JSON.parse(String(data));
			if (message.id && waiting.has(message.id)) {
				waiting.get(message.id)(message);
				waiting.delete(message.id);
			} else if (message.method === "Network.requestWillBeSent") {
				requested.push(message.params.request.url);
			} else if (message.method === "Network.webSocketCreated") {
				requested.push(message.params.url);
			} else if (message.method === "Runtime.exceptionThrown") {
				const details = message.params.exceptionDetails;
				pageErrors.push(details.exception?.description ?? details.text);
			} else if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
				pageErrors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(" "));
			}
		});
		const send = (method, params = {}) =>
			new Promise((done, fail) => {
				const id = ++nextId;
				waiting.set(id, (message) => (message.error ? fail(new Error(message.error.message)) : done(message.result)));
				cdp.send(JSON.stringify({ id, method, params }));
			});
		const evaluate = async (expression) => {
			const reply = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
			if (reply.exceptionDetails) {
				throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
			}
			return reply.result.value;
		};
		const waitFor = async (expression, what, ms = 20_000) => {
			const deadline = Date.now() + ms;
			for (;;) {
				if (await evaluate(expression).catch(() => false)) return;
				if (Date.now() > deadline) {
					const text = await evaluate("document.body.innerText").catch(() => "(no page)");
					throw new Error(`Timed out waiting for ${what}. Page:\n${text}`);
				}
				await sleep(40);
			}
		};
		const shot = async (name) => {
			if (!shots) return;
			mkdirSync(shots, { recursive: true });
			const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
			writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
		};
		const setOffline = (offline) =>
			send("Network.emulateNetworkConditions", {
				offline,
				latency: 0,
				downloadThroughput: -1,
				uploadThroughput: -1,
			});
		const setWidth = (width) =>
			send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });

		// ── reading and driving the page ───────────────────────────────────────────
		/** Load dev.html in `lang`, then cut the network: everything after this runs offline. */
		const open = async (lang) => {
			await setOffline(false);
			await send("Page.navigate", { url: lang === "zh" ? `${pageUrl}?lang=zh` : pageUrl });
			await waitFor(`!!document.querySelector(".tp-root [data-tp-action=run]")`, "the playground");
			await setOffline(true);
		};
		const click = async (selector) => {
			const result = await evaluate(
				`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return "missing"; if (node.disabled) return "disabled"; node.click(); return "ok"; })()`,
			);
			assert.equal(result, "ok", `click ${selector}`);
		};
		/** What both columns show: outcome, request count, answer, rows of the event list. */
		const read = () =>
			evaluate(`(() => {
				const column = (id) => {
					const root = document.querySelector('.tp-root [data-tp-column="' + id + '"]');
					const result = root.querySelector(".tp-result");
					return {
						outcome: result.dataset.tpOutcome,
						requests: Number(result.dataset.tpRequests ?? -1),
						result: result.textContent,
						answer: root.querySelector(".tp-answer").classList.contains("tp-answer-empty") ? "" : root.querySelector(".tp-answer").textContent,
						rows: [...root.querySelectorAll(".tp-event")].map((row) => ({
							type: row.dataset.tpEvent,
							source: row.dataset.tpSource,
							detail: row.querySelector(".tp-event-detail").textContent,
						})),
						asking: !!root.querySelector("[data-tp-action=allow]"),
					};
				};
				return { running: document.querySelector(".tp-root").dataset.tpRunning === "true", loop: column("loop"), agent: column("agent") };
			})()`);
		const rowCount = (column, type) =>
			`document.querySelectorAll('.tp-root [data-tp-column="${column}"] .tp-event[data-tp-event="${type}"]').length`;
		const start = async (scenario) => {
			await click(`.tp-root [data-tp-scenario="${scenario}"]`);
			await click(".tp-root [data-tp-action=run]");
		};
		const finished = async (what) => {
			await waitFor(`document.querySelector(".tp-root").dataset.tpRunning === "false"`, `${what} to finish`);
			return read();
		};
		/** The event types of a column in order, repeats of text_delta and tool_update folded into one. */
		const types = (column) =>
			column.rows
				.map((row) => row.type)
				.filter((type, index, all) => type !== all[index - 1] || !/_delta$|^tool_update$/.test(type));
		const details = (column, type) => column.rows.filter((row) => row.type === type).map((row) => row.detail);
		const report = [];
		const note = (name, state) => {
			report.push(
				`${name}: loop ${state.loop.outcome} (${state.loop.requests} requests), agent ${state.agent.outcome} (${state.agent.requests} requests)`,
			);
		};

		await send("Page.enable");
		await send("Runtime.enable");
		await send("Network.enable");
		await setWidth(1100);
		await open("en");

		// ── 1. plain answer ────────────────────────────────────────────────────────
		const idle = await read();
		assert.equal(idle.loop.outcome, "idle");
		assert.equal(idle.agent.outcome, "idle");
		await start("answer");
		let state = await finished("answer");
		note("answer", state);
		for (const column of [state.loop, state.agent]) {
			assert.equal(column.outcome, "answered");
			assert.equal(column.answer, "The capital of France is Paris.");
			assert.equal(column.requests, 1);
			assert.deepEqual(types(column), ["text_delta", "assistant_message", "agent_end", "agent_settled"]);
			assert.ok(details(column, "text_delta").length > 1, "the text arrives in several deltas");
			assert.deepEqual(details(column, "assistant_message"), ["stopReason: stop"]);
			assert.deepEqual(details(column, "agent_settled"), ["aborted: false"]);
		}
		// The scenario's summary says so: the same events in the same order.
		assert.deepEqual(state.loop.rows, state.agent.rows);
		await shot("1-answer");

		// ── 2. tool call ───────────────────────────────────────────────────────────
		await start("tool");
		state = await finished("tool");
		note("tool", state);
		for (const column of [state.loop, state.agent]) {
			assert.equal(column.outcome, "answered");
			assert.equal(column.answer, "A latte costs 3.80.");
			assert.equal(column.requests, 2);
			assert.deepEqual(types(column), [
				"assistant_message",
				"tool_start",
				"tool_result",
				"text_delta",
				"assistant_message",
				"agent_end",
				"agent_settled",
			]);
			assert.deepEqual(details(column, "tool_start"), ['get_price({"drink":"latte"})']);
			assert.deepEqual(details(column, "tool_result"), ["ok: 3.80"]);
			assert.deepEqual(details(column, "assistant_message"), ["stopReason: toolUse", "stopReason: stop"]);
		}
		assert.deepEqual(state.loop.rows, state.agent.rows);

		// ── 3. failure and retry ───────────────────────────────────────────────────
		await start("retry");
		state = await finished("retry");
		note("retry", state);
		assert.equal(state.loop.outcome, "failed");
		assert.match(state.loop.result, /HTTP 429: rate limit exceeded/);
		assert.equal(state.loop.requests, 1);
		assert.equal(state.loop.answer, "");
		assert.deepEqual(types(state.loop), ["assistant_message", "agent_end", "agent_settled"]);
		assert.deepEqual(details(state.loop, "assistant_message"), ["stopReason: error (HTTP 429: rate limit exceeded)"]);
		assert.equal(state.agent.outcome, "answered");
		assert.equal(state.agent.answer, "You have four notes.");
		assert.equal(state.agent.requests, 2);
		assert.deepEqual(types(state.agent), [
			"assistant_message",
			"auto_retry_start",
			"text_delta",
			"auto_retry_end",
			"assistant_message",
			"agent_end",
			"agent_settled",
		]);
		assert.deepEqual(details(state.agent, "assistant_message"), [
			"stopReason: error (HTTP 429: rate limit exceeded)",
			"stopReason: stop",
		]);
		assert.deepEqual(details(state.agent, "auto_retry_start"), [
			"attempt 1/3, delayMs: 600 (HTTP 429: rate limit exceeded)",
		]);
		assert.deepEqual(details(state.agent, "auto_retry_end"), ["success: true, attempt: 1"]);
		assert.ok(
			state.agent.rows.filter((row) => row.source === "callback").every((row) => /^auto_retry_/.test(row.type)),
		);
		await shot("3-retry");

		// ── 4. approval: allow, decline, cancel while the question is open ─────────
		const askAgent = async () => {
			await start("approval");
			await waitFor(`!!document.querySelector(".tp-root [data-tp-action=allow]")`, "the approval question");
			// The lightweight loop asks nobody: let it finish while the question stays open.
			await waitFor(
				`document.querySelector('.tp-root [data-tp-column="loop"] .tp-result').dataset.tpOutcome === "answered"`,
				"the loop column",
			);
			const open = await read();
			assert.equal(open.running, true);
			assert.equal(open.agent.outcome, "running");
			// tool_start comes before the question, and nothing ran yet.
			assert.deepEqual(types(open.agent), ["assistant_message", "tool_start", "ask"]);
			assert.deepEqual(details(open.agent, "ask"), ['delete_note({"id":"n2"}), high risk']);
			return open;
		};
		const loopDeleted = (column) => {
			assert.equal(column.outcome, "answered");
			assert.equal(column.answer, "Done, the dentist note is gone.");
			assert.equal(column.requests, 2);
			assert.deepEqual(details(column, "tool_result"), ["ok: Deleted n2. 1 note left."]);
			assert.equal(details(column, "ask").length, 0);
		};

		await askAgent();
		await shot("4-approval-open");
		await click(".tp-root [data-tp-action=allow]");
		state = await finished("approval (allow)");
		note("approval, allow", state);
		loopDeleted(state.loop);
		assert.equal(state.agent.outcome, "answered");
		assert.equal(state.agent.answer, "Done, the dentist note is gone.");
		assert.equal(state.agent.requests, 2);
		assert.equal(state.agent.asking, false);
		assert.deepEqual(details(state.agent, "ask"), ['delete_note({"id":"n2"}), high risk', "answered: true"]);
		assert.deepEqual(details(state.agent, "tool_result"), ["ok: Deleted n2. 1 note left."]);

		await askAgent();
		await click(".tp-root [data-tp-action=decline]");
		state = await finished("approval (decline)");
		note("approval, decline", state);
		loopDeleted(state.loop);
		const declined = "Denied by policy: approval declined (high-risk tool call in supervised mode)";
		assert.equal(state.agent.outcome, "answered");
		assert.equal(state.agent.answer, `I left the note alone. The tool call came back with: "${declined}"`);
		assert.equal(state.agent.requests, 2);
		assert.deepEqual(details(state.agent, "ask"), ['delete_note({"id":"n2"}), high risk', "answered: false"]);
		assert.deepEqual(details(state.agent, "tool_result"), [`error: ${declined}`]);

		await askAgent();
		await click(".tp-root [data-tp-action=cancel]");
		state = await finished("approval (cancel)");
		note("approval, cancel while asked", state);
		loopDeleted(state.loop);
		assert.equal(state.agent.outcome, "cancelled");
		assert.equal(state.agent.asking, false);
		assert.equal(state.agent.requests, 1);
		assert.deepEqual(details(state.agent, "ask"), [
			'delete_note({"id":"n2"}), high risk',
			"withdrawn: the run was cancelled",
		]);
		assert.deepEqual(details(state.agent, "tool_result"), [
			"error: Denied by policy: approval cancelled (high-risk tool call in supervised mode)",
		]);
		assert.deepEqual(details(state.agent, "agent_settled"), ["aborted: true"]);

		// ── 5. cancel while the tool runs ──────────────────────────────────────────
		await start("cancel");
		await waitFor(
			`${rowCount("loop", "tool_update")} >= 2 && ${rowCount("agent", "tool_update")} >= 2`,
			"tool progress",
		);
		await shot("5-cancel-running");
		await click(".tp-root [data-tp-action=cancel]");
		state = await finished("cancel");
		note("cancel", state);
		for (const column of [state.loop, state.agent]) {
			assert.equal(column.outcome, "cancelled");
			assert.equal(column.answer, "Let me crawl the site. ");
			assert.equal(column.requests, 1);
			assert.deepEqual(types(column), [
				"text_delta",
				"assistant_message",
				"tool_start",
				"tool_update",
				"tool_result",
				"agent_end",
				"agent_settled",
			]);
			assert.match(details(column, "tool_result")[0], /^error: Stopped at page [1-7] of 8\.$/);
			assert.deepEqual(details(column, "agent_settled"), ["aborted: true"]);
		}
		await shot("5-cancel-done");

		// The same scenario left alone runs to its end.
		await click(".tp-root [data-tp-action=run]");
		state = await finished("cancel (not cancelled)");
		note("cancel, left to finish", state);
		for (const column of [state.loop, state.agent]) {
			assert.equal(column.outcome, "answered");
			assert.equal(column.answer, "Let me crawl the site. The docs have 8 pages.");
			assert.equal(column.requests, 2);
			assert.deepEqual(details(column, "tool_result"), ["ok: 8 pages fetched."]);
		}

		// ── Reset, while a run is going on and after it ────────────────────────────
		await click(".tp-root [data-tp-action=run]");
		await waitFor(`${rowCount("agent", "tool_update")} >= 1`, "tool progress");
		await click(".tp-root [data-tp-action=reset]");
		state = await read();
		assert.equal(state.running, false);
		for (const column of [state.loop, state.agent]) {
			assert.equal(column.outcome, "idle");
			assert.equal(column.rows.length, 0);
			assert.equal(column.answer, "");
		}
		// The run that was left does not write into the columns later.
		await sleep(900);
		state = await read();
		assert.equal(state.loop.rows.length + state.agent.rows.length, 0);
		await start("answer");
		state = await finished("answer after a reset");
		assert.equal(state.agent.outcome, "answered");
		assert.equal(state.loop.outcome, "answered");

		// ── layout: no sideways scrolling, columns stack below 720 px ───────────────
		const layout = () =>
			evaluate(`(() => {
				const box = (id) => document.querySelector('.tp-root [data-tp-column="' + id + '"]').getBoundingClientRect();
				const page = document.documentElement;
				const inner = [...document.querySelectorAll(".tp-root *")].filter((node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX !== "visible");
				return { overflow: page.scrollWidth - page.clientWidth, inner: inner.map((node) => node.className), stacked: box("agent").top >= box("loop").bottom, sideBySide: box("agent").left >= box("loop").right };
			})()`);
		await click('.tp-root [data-tp-scenario="approval"]');
		for (const width of [1100, 720, 719, 360]) {
			await setWidth(width);
			await sleep(100);
			const measured = await layout();
			assert.ok(measured.overflow <= 0, `the page scrolls sideways at ${width} px`);
			assert.deepEqual(measured.inner, [], `something scrolls sideways at ${width} px`);
			assert.equal(measured.stacked, width < 720, `stacked at ${width} px`);
			assert.equal(measured.sideBySide, width >= 720, `side by side at ${width} px`);
			await shot(`6-layout-${width}`);
		}
		await setWidth(1100);

		// ── Chinese, then unmount ──────────────────────────────────────────────────
		await open("zh");
		assert.equal(await evaluate(`document.querySelector(".tp-root [data-tp-action=run]").textContent`), "运行");
		assert.equal(
			await evaluate(`document.querySelector('.tp-root [data-tp-scenario="retry"]').textContent`),
			"失败后重试",
		);
		await start("retry");
		state = await finished("retry (zh)");
		note("retry, Chinese page", state);
		assert.equal(state.loop.outcome, "failed");
		assert.match(state.loop.result, /失败：HTTP 429: rate limit exceeded/);
		assert.equal(state.agent.outcome, "answered");
		assert.match(state.agent.result, /已回答。/);
		await shot("7-zh");
		await evaluate("window.unmountPlayground()");
		assert.equal(await evaluate(`document.querySelectorAll(".tp-root, [class^=tp-]").length`), 0);

		// ── no network ─────────────────────────────────────────────────────────────
		// What the browser asked for, and what the local server saw: the page and its bundle, once per load.
		const own = new Set([pageUrl, `${pageUrl}?lang=zh`, `${origin}${BUNDLE_PATH}`]);
		const foreign = requested.filter((url) => !url.startsWith("data:") && !own.has(url));
		assert.deepEqual(foreign, [], "the page asked the network for something else");
		assert.deepEqual(served, [PAGE_PATH, BUNDLE_PATH, PAGE_PATH, BUNDLE_PATH]);
		assert.deepEqual(pageErrors, [], "errors in the page");

		console.log(report.join("\n"));
		console.log(
			`site playground smoke ok: 5 scenarios in both columns, offline; requests: ${served.length} (the page and its bundle, loaded twice)`,
		);
	}
} finally {
	if (cdp?.readyState === 1) {
		// Ask the browser to leave on its own first: killing the launcher can leave its children behind.
		cdp.send(JSON.stringify({ id: 1_000_000, method: "Browser.close" }));
		await new Promise((done) => {
			if (chrome.exitCode !== null) done();
			else {
				chrome.once("exit", done);
				setTimeout(done, 3_000);
			}
		});
	}
	if (chrome && chrome.exitCode === null) chrome.kill();
	if (server) {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	}
	await sleep(300);
	rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
