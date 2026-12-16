// P121: the startup trust question remembers only "trust" (Claude Code), and a settings.json or
// trust.json that cannot be read is never rewritten.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { UiCapability } from "@yophon/tau-host-ext";
import { type ExtensionAPI, ExtensionRegistry } from "@yophon/tau-kernel";
import { isProjectTrusted, readTrustStore, saveProjectTrust } from "../src/project-trust.ts";
import { writeSectionKey, writeSettings, writeTuiMode } from "../src/settings.ts";
import { createStatusLineExtension } from "../src/statusline.ts";
import { type CliExtension, createUiHost } from "../src/ui-host.ts";

let home = "";
let savedHome: string | undefined;
beforeEach(() => {
	savedHome = process.env.HOME;
	home = mkdtempSync(join(tmpdir(), "tau-trust-writes-"));
	process.env.HOME = home;
});
afterEach(() => {
	if (savedHome === undefined) delete process.env.HOME;
	else process.env.HOME = savedHome;
});

const trustFile = () => join(home, ".tau", "trust.json");

/** A project directory with one gated resource. */
function project(): { cwd: string; present: string[] } {
	const cwd = mkdtempSync(join(tmpdir(), "tau-trust-project-"));
	mkdirSync(join(cwd, ".tau", "skills"), { recursive: true });
	return { cwd, present: [".tau/skills"] };
}

/** A UI whose confirm answers `answer` and counts the questions. */
function confirmUi(answer: boolean): { ui: UiCapability; asked: () => number } {
	let asked = 0;
	const ui = {
		confirm: async () => {
			asked++;
			return answer;
		},
	} as unknown as UiCapability;
	return { ui, asked: () => asked };
}

const noExtensions = {} as ExtensionRegistry;

/** Capture console.error while `body` runs. */
async function stderrOf(body: () => Promise<void>): Promise<string[]> {
	const lines: string[] = [];
	const original = console.error;
	console.error = (...args: unknown[]) => {
		lines.push(args.map(String).join(" "));
	};
	try {
		await body();
	} finally {
		console.error = original;
	}
	return lines;
}

describe("the startup trust question", () => {
	it("a no (or a client that cannot answer) is not written; it holds in this process, the next start asks again", async () => {
		const { cwd, present } = project();
		const { ui, asked } = confirmUi(false);
		assert.equal(await isProjectTrusted(noExtensions, cwd, ui, present), false);
		assert.equal(existsSync(trustFile()), false, "no trust.json written for a no");
		// Same process (/reload): the no stands without asking again.
		assert.equal(await isProjectTrusted(noExtensions, cwd, ui, present), false);
		assert.equal(asked(), 1);
		assert.equal(readTrustStore().trusted[cwd] !== undefined, true, "this process knows the no");
		// /trust from another process (a resident server's TUI) writes the file; that record takes over.
		mkdirSync(join(home, ".tau"), { recursive: true });
		writeFileSync(trustFile(), JSON.stringify({ trusted: { [cwd]: true } }));
		assert.equal(await isProjectTrusted(noExtensions, cwd, ui, present), true);
		assert.equal(asked(), 1);
	});

	it("a yes is written", async () => {
		const { cwd, present } = project();
		assert.equal(await isProjectTrusted(noExtensions, cwd, confirmUi(true).ui, present), true);
		const store = JSON.parse(readFileSync(trustFile(), "utf8"));
		assert.equal(store.trusted[cwd].trusted, true);
		assert.ok(store.trusted[cwd].digest);
	});

	it("/trust and a project_trust answer with remember still record a no", async () => {
		const { cwd } = project();
		await saveProjectTrust(cwd, false);
		assert.equal(JSON.parse(readFileSync(trustFile(), "utf8")).trusted[cwd].trusted, false);

		const other = project();
		const decides: CliExtension = (api) => {
			api.on("project_trust", () => ({ trusted: "no", remember: true }));
		};
		const registry = await ExtensionRegistry.load([decides], { host: createUiHost().points });
		assert.equal(await isProjectTrusted(registry, other.cwd, confirmUi(true).ui, other.present), false);
		const store = JSON.parse(readFileSync(trustFile(), "utf8"));
		assert.equal(store.trusted[other.cwd].trusted, false);
		assert.equal(store.trusted[cwd].trusted, false, "the earlier record is kept");
	});

	it("a trust.json that cannot be read is left alone: decisions hold in memory, with one warning", async () => {
		mkdirSync(join(home, ".tau"), { recursive: true });
		const broken = '{ "trusted": { "/elsewhere": true, }\n';
		writeFileSync(trustFile(), broken);
		const first = project();
		const second = project();
		const { ui, asked } = confirmUi(true);
		const warnings = await stderrOf(async () => {
			assert.equal(await isProjectTrusted(noExtensions, first.cwd, ui, first.present), true);
			assert.equal(await isProjectTrusted(noExtensions, first.cwd, ui, first.present), true, "held in memory");
			assert.equal(await isProjectTrusted(noExtensions, second.cwd, ui, second.present), true);
			await saveProjectTrust(second.cwd, false);
		});
		assert.equal(readFileSync(trustFile(), "utf8"), broken, "the file is unchanged");
		assert.equal(asked(), 2);
		assert.equal(await isProjectTrusted(noExtensions, second.cwd, ui, second.present), false, "/trust's no holds");
		const about = warnings.filter((line) => line.includes("trust.json"));
		assert.equal(about.length, 1, warnings.join("\n"));
		assert.match(about[0] ?? "", /could not be read \(.+\).*not saved/);
	});
});

describe("writing a settings file that cannot be read", () => {
	const settingsFile = () => join(home, ".tau", "settings.json");

	it("writeSettings, writeSectionKey and writeTuiMode throw, naming the file and the reason; the file is unchanged", () => {
		mkdirSync(join(home, ".tau"), { recursive: true });
		const broken = '{ "defaultModel": "x", "permissions": { "allow": ["Bash"] }, }';
		writeFileSync(settingsFile(), broken);
		for (const write of [
			() => writeSettings(settingsFile(), { defaultProvider: "p" }),
			() => writeSectionKey(settingsFile(), "tui", "showReasoning", true),
			() => writeTuiMode(settingsFile(), "inline"),
		]) {
			assert.throws(write, (error: Error) => {
				assert.ok(error.message.includes(settingsFile()), error.message);
				assert.match(error.message, /is not valid JSON \(.+\); fix it first/);
				return true;
			});
			assert.equal(readFileSync(settingsFile(), "utf8"), broken);
		}
		writeFileSync(settingsFile(), "[1, 2]");
		assert.throws(() => writeSettings(settingsFile(), { a: 1 }), /not a JSON object/);
		assert.equal(readFileSync(settingsFile(), "utf8"), "[1, 2]");
	});

	it("a missing or valid file is written as before", () => {
		writeSettings(settingsFile(), { defaultModel: "m" });
		writeSectionKey(settingsFile(), "tui", "mode", "inline");
		assert.deepEqual(JSON.parse(readFileSync(settingsFile(), "utf8")), { defaultModel: "m", tui: { mode: "inline" } });
	});

	it("/statusline off reports the broken file instead of throwing", async () => {
		mkdirSync(join(home, ".tau"), { recursive: true });
		writeFileSync(settingsFile(), "{ nope");
		let handler: ((args: string) => Promise<unknown>) | undefined;
		const api = {
			registerCommand: (_name: string, options: { handler: (args: string) => Promise<unknown> }) => {
				handler = options.handler;
			},
		} as unknown as ExtensionAPI;
		await createStatusLineExtension(home)(api);
		const result = await handler?.("off");
		assert.match(String(result), /status line was not removed: .*settings\.json is not valid JSON/);
		assert.equal(readFileSync(settingsFile(), "utf8"), "{ nope");
	});
});
