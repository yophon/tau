// P92: hosts and extensions name the session through Agent.setSessionName. session_info_changed runs
// only after the entry is written and the projection refreshed, outside the writer (a listener may
// await a write). Extension write failures reject and reach the registry even without an await.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Agent } from "../src/agent.ts";
import { type ExtensionAPI, ExtensionRegistry } from "../src/extensions.ts";
import { InMemorySessionStore, SessionRecorder } from "../src/session.ts";
import { fakePlatform, seededRandomBytes } from "./helpers.ts";

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
before(() => process.on("unhandledRejection", onUnhandled));
after(() => process.off("unhandledRejection", onUnhandled));

async function fixture(setup: (api: ExtensionAPI) => void = () => undefined) {
	const store = new InMemorySessionStore({ id: "s", cwd: "/", timestamp: "2026-12-14T00:00:00Z" }, seededRandomBytes());
	let api!: ExtensionAPI;
	const extensions = await ExtensionRegistry.load([
		(extensionApi) => {
			api = extensionApi;
			setup(extensionApi);
		},
	]);
	const reported: string[] = [];
	extensions.setErrorSink(({ event, error }) => reported.push(`${event}: ${error.message}`));
	const agent = new Agent({
		model: { id: "m" },
		platform: fakePlatform([]),
		session: SessionRecorder.attach(store, null),
		extensions,
		transport: () => {
			throw new Error("unexpected request");
		},
	});
	await agent.flush();
	/** Make writes of session_info entries fail until restored. */
	const failNames = () => {
		const append = store.appendEntry.bind(store);
		store.appendEntry = async (entry) => {
			if (entry.type === "session_info") throw new Error("disk full");
			await append(entry);
		};
		return () => {
			store.appendEntry = append;
		};
	};
	return { store, agent, extensions, api: () => api, reported, failNames };
}

const names = async (store: InMemorySessionStore) =>
	(await store.getEntries()).flatMap((entry) => (entry.type === "session_info" ? [entry.name] : []));

test("host and extension renames notify once, after the name is committed and visible", async () => {
	const seen: string[] = [];
	const { store, agent, api } = await fixture((extensionApi) => {
		extensionApi.on("session_info_changed", (event, ctx) => {
			seen.push(`${event.name}|${extensionApi.getSessionName()}|${ctx.sessionManager?.getSessionName()}`);
		});
	});
	await agent.setSessionName("host");
	assert.deepEqual(seen, ["host|host|host"]);
	await api().setSessionName("ext");
	assert.deepEqual(seen, ["host|host|host", "ext|ext|ext"]);
	assert.deepEqual(await names(store), ["host", "ext"]);
	assert.equal((await store.getMetadata()).name, "ext");
});

test("a listener may await writes, a conditional rename included", async () => {
	const seen: (string | undefined)[] = [];
	const { store, agent } = await fixture((api) => {
		api.on("session_info_changed", async (event) => {
			seen.push(event.name);
			if (event.name && !event.name.startsWith("#")) await api.setSessionName(`#${event.name}`);
		});
	});
	await agent.setSessionName("draft");
	assert.deepEqual(seen, ["draft", "#draft"]);
	assert.deepEqual(await names(store), ["draft", "#draft"]);
	assert.equal(agent.sessionManager().getSessionName(), "#draft");
	await agent.appendMessage({ role: "user", content: "after", timestamp: 1 });
	assert.equal(agent.messages.length, 1);
});

test("a failed write rejects and emits no change notification", async () => {
	const seen: (string | undefined)[] = [];
	const { agent, api, failNames } = await fixture((extensionApi) => {
		extensionApi.on("session_info_changed", (event) => {
			seen.push(event.name);
		});
	});
	const restore = failNames();
	await assert.rejects(agent.setSessionName("host"), /disk full/);
	await assert.rejects(api().setSessionName("awaited"), /disk full/);
	await agent.flush(); // the awaiter had it: not again here
	restore();
	assert.deepEqual(seen, []);
	assert.equal(agent.sessionManager().getSessionName(), undefined);
});

test("an unawaited extension write failure is reported without poisoning flush", async () => {
	const { agent, api, failNames, reported } = await fixture();
	const restore = failNames();
	void api().setSessionName("forgotten");
	await agent.flush();
	restore();
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(reported, ["setSessionName: disk full"]);
	assert.deepEqual(unhandled, []);
});

test("a failing listener is reported and keeps the committed name", async () => {
	const { agent, api, reported } = await fixture((extensionApi) => {
		extensionApi.on("session_info_changed", () => {
			throw new Error("listener broke");
		});
	});
	await agent.setSessionName("kept");
	await api().setSessionName("kept too");
	await agent.flush();
	assert.deepEqual(reported, ["session_info_changed: listener broke", "session_info_changed: listener broke"]);
	assert.equal(agent.sessionManager().getSessionName(), "kept too");
});

test("without an error sink a failing listener still does not reject the rename", async () => {
	const { agent, api, extensions } = await fixture((extensionApi) => {
		extensionApi.on("session_info_changed", () => {
			throw new Error("listener broke");
		});
	});
	extensions.setErrorSink(undefined);
	const seen: string[] = [];
	api().on("session_info_changed", ({ name }) => {
		if (name) seen.push(name);
	});
	await agent.setSessionName("kept");
	assert.deepEqual(seen, ["kept"]);
	assert.equal(extensions.unhandledErrors[0]?.event, "session_info_changed");
	void api().setSessionName("fire and forget");
	await agent.flush();
	assert.equal(agent.sessionManager().getSessionName(), "fire and forget");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(unhandled, []);
});
