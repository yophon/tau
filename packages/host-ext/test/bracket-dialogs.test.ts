// P78b (debt #43): with a ui_prompt_* subscriber, the ctx.ui extensions get keeps every member of
// the host's ui — form bracketed like the other dialogs, HostUi's addAutocompleteProvider and any
// other member as they are — each called with the host's ui as `this`; members it lacks stay absent.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, type Extension, ExtensionRegistry } from "@yophon/tau-kernel";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform } from "../../kernel/test/helpers.ts";
import {
	type AutocompleteProviderFactory,
	createUiHost,
	type HostUi,
	hostUiContext,
	type UiCapability,
	type UiForm,
	type UiHost,
	type UiHostApi,
} from "../src/index.ts";
import { bracketDialogs, type UiPromptBracket } from "../src/ui.ts";

/** Records the brackets around each dialog, as decorateUi's ui_prompt_start/end would. */
function recorder(seen: string[]): UiPromptBracket {
	return async (kind, title, run) => {
		seen.push(`start ${kind} ${title}`);
		try {
			return await run();
		} finally {
			seen.push(`end ${kind} ${title}`);
		}
	};
}

const form: UiForm = {
	title: 'MCP server "docs"',
	message: "Who are you?",
	fields: [{ name: "name", title: "Name", required: true, type: "string" }],
};

describe("P78b: bracketDialogs", () => {
	it("brackets every dialog — form as input with its title — and passes arguments and results through", async () => {
		const seen: string[] = [];
		const calls: unknown[][] = [];
		const signal = new AbortController().signal;
		const ui: HostUi & { expectSignIn(): void } = {
			confirm: async (...args) => {
				calls.push(["confirm", ...args]);
				return true;
			},
			input: async (...args) => {
				calls.push(["input", ...args]);
				return "typed";
			},
			select: async (...args) => {
				calls.push(["select", args[0], args[1], args[2]?.timeout]);
				return "b";
			},
			notify: (...args) => {
				calls.push(["notify", ...args]);
			},
			editor: async (...args) => {
				calls.push(["editor", ...args]);
				return "edited";
			},
			selectMany: async (...args) => {
				calls.push(["selectMany", ...args]);
				return ["a", "b"];
			},
			form: async (asked, options) => {
				calls.push(["form", asked, options?.signal === signal]);
				if (asked.title === "broken") throw new Error("the form failed");
				return { action: "submit", values: { name: "tau" } };
			},
			addAutocompleteProvider: (factory) => {
				calls.push(["addAutocompleteProvider", typeof factory]);
			},
			expectSignIn: () => {
				calls.push(["expectSignIn"]);
			},
		};
		const wrapped = bracketDialogs(ui, recorder(seen));
		assert.notEqual(wrapped, ui);
		assert.deepEqual(Object.keys(wrapped).sort(), Object.keys(ui).sort(), "every member, none added");

		assert.equal(await wrapped.confirm("Sure?", "really"), true);
		assert.equal(await wrapped.input("Name?", "placeholder"), "typed");
		assert.equal(await wrapped.select("Pick", ["a", "b"], { timeout: 50 }), "b");
		wrapped.notify("hello", "warning");
		assert.equal(await wrapped.editor?.("Edit", "prefill"), "edited");
		assert.deepEqual(await wrapped.selectMany?.("Several", ["a", "b"]), ["a", "b"]);
		assert.deepEqual(await wrapped.form?.(form, { signal }), { action: "submit", values: { name: "tau" } });
		wrapped.addAutocompleteProvider?.((current) => current);
		wrapped.expectSignIn();

		assert.deepEqual(seen, [
			"start confirm Sure?",
			"end confirm Sure?",
			"start input Name?",
			"end input Name?",
			"start select Pick",
			"end select Pick",
			"start editor Edit",
			"end editor Edit",
			"start select Several",
			"end select Several",
			'start input MCP server "docs"',
			'end input MCP server "docs"',
		]);
		assert.deepEqual(calls, [
			["confirm", "Sure?", "really"],
			["input", "Name?", "placeholder"],
			["select", "Pick", ["a", "b"], 50],
			["notify", "hello", "warning"],
			["editor", "Edit", "prefill"],
			["selectMany", "Several", ["a", "b"]],
			["form", form, true],
			["addAutocompleteProvider", "function"],
			["expectSignIn"],
		]);

		// A dialog that fails still ends its bracket, and the error reaches the extension.
		seen.length = 0;
		await assert.rejects(wrapped.form?.({ ...form, title: "broken" }) ?? Promise.resolve(), /the form failed/);
		assert.deepEqual(seen, ["start input broken", "end input broken"]);
	});

	it("calls every member with the host's ui as `this` (a class with private state); what the ui lacks stays absent", async () => {
		const seen: string[] = [];
		class TerminalUi implements UiCapability {
			mode = "inline";
			readonly #log: string[] = [];
			receivers: unknown[] = [];
			get log(): readonly string[] {
				return this.#log;
			}
			async confirm(title: string): Promise<boolean> {
				this.receivers.push(this);
				this.#log.push(`confirm ${title}`);
				return true;
			}
			async input(title: string): Promise<string | undefined> {
				this.#log.push(`input ${title}`);
				return "typed";
			}
			async select(title: string, options: string[]): Promise<string | undefined> {
				this.#log.push(`select ${title}`);
				return options[0];
			}
			notify(message: string): void {
				this.receivers.push(this);
				this.#log.push(`notify ${message}`);
			}
			addAutocompleteProvider(_factory: AutocompleteProviderFactory): void {
				this.receivers.push(this);
				this.#log.push("completion added");
			}
		}
		const ui = new TerminalUi();
		const wrapped = bracketDialogs(ui, recorder(seen));

		assert.equal(await wrapped.confirm("Sure?"), true);
		assert.equal(await wrapped.input("Name?"), "typed");
		assert.equal(await wrapped.select("Pick", ["a", "b"]), "a");
		wrapped.notify("hello");
		wrapped.addAutocompleteProvider((current) => current);
		assert.deepEqual(ui.log, ["confirm Sure?", "input Name?", "select Pick", "notify hello", "completion added"]);
		assert.deepEqual(wrapped.log, ui.log, "an accessor on the prototype reads the host's state");
		assert.equal(ui.receivers.length, 3);
		assert.ok(
			ui.receivers.every((receiver) => receiver === ui),
			"`this` is the host's ui, not the wrapper",
		);
		assert.deepEqual(seen, [
			"start confirm Sure?",
			"end confirm Sure?",
			"start input Name?",
			"end input Name?",
			"start select Pick",
			"end select Pick",
		]);

		// Members the ui lacks stay absent: `"form" in ui` still tells whether the host has a form dialog.
		for (const missing of ["form", "editor", "selectMany"]) {
			assert.equal(missing in wrapped, false, `${missing} is not there`);
		}
		assert.deepEqual(Object.keys(wrapped).sort(), [
			"addAutocompleteProvider",
			"confirm",
			"input",
			"log",
			"mode",
			"notify",
			"receivers",
			"select",
		]);

		// Data members are the host's: read and written through.
		wrapped.mode = "fullscreen";
		assert.equal(ui.mode, "fullscreen");
		ui.mode = "inline";
		assert.equal(wrapped.mode, "inline");
	});
});

describe("P78b: hostUiContext with a ui_prompt_* subscriber", () => {
	async function loadWithUi(
		extensions: Extension<UiHostApi>[],
	): Promise<ExtensionRegistry<UiHostApi> & { ui: UiHost }> {
		const host = createUiHost();
		const registry = await ExtensionRegistry.load<UiHostApi>(extensions, { host: host.points });
		return Object.assign(registry, { ui: host });
	}

	it("an extension's form is bracketed and its input completion reaches the host; a ui without form has none", async () => {
		const seen: string[] = [];
		const providers: AutocompleteProviderFactory[] = [];
		const host: HostUi = {
			confirm: async () => true,
			input: async () => undefined,
			select: async () => undefined,
			notify: () => undefined,
			form: async (asked) => {
				seen.push(`form shown ${asked.fields.length}`);
				return { action: "submit", values: { name: "tau" } };
			},
			addAutocompleteProvider: (factory) => {
				providers.push(factory);
			},
		};
		const registry = await loadWithUi([
			(api) => {
				api.on("ui_prompt_start", (event) => {
					seen.push(`start ${event.kind} ${event.title}`);
				});
				api.on("ui_prompt_end", (event) => {
					seen.push(`end ${event.kind} ${event.title}`);
				});
				api.registerCommand("ask", {
					description: "ask",
					handler: async (_args, ctx) => {
						const ui = ctx.ui as HostUi | undefined;
						ui?.addAutocompleteProvider?.((current) => current);
						const answer = await ui?.form?.(form);
						return `${"form" in (ui ?? {})} ${answer?.action === "submit" ? answer.values.name : "none"}`;
					},
				});
			},
		]);
		const build = (ui: UiCapability) =>
			new Agent(
				withCompat({
					config: { baseUrl: "https://fake.test/v1", model: "m" },
					platform: fakePlatform([]),
					extensions: registry,
					hostContext: hostUiContext(ui, registry.ui),
				}),
			);
		const ask = registry.ui.commands.get("ask");
		assert.equal(await ask?.handler("", build(host).extensionContext()), "true tau");
		assert.deepEqual(seen, ['start input MCP server "docs"', "form shown 1", 'end input MCP server "docs"']);
		assert.equal(providers.length, 1, "the extension's completion reached the host");

		const plain: UiCapability = { confirm: host.confirm, input: host.input, select: host.select, notify: host.notify };
		assert.equal(
			await ask?.handler("", (await registry.handover(() => build(plain))).extensionContext()),
			"false none",
		);
	});
});
