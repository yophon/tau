// P115: the scenarios through the mini-program adapter (smoke:weapp bundles this with the rest of
// the mini-program stack and runs the bundle on a bare QuickJS). The model is a scripted wx.request
// in chunked mode: chunks arrive through onChunkReceived, one a microtask, a held transfer stays
// open until RequestTask.abort(), and an aborted one fails with wx's own "request:fail abort".
import { createWeappPlatform, type WeappApi } from "@yophon/tau-host-weapp";
import { runScenarios, type ScenarioSummary } from "./scenarios.ts";
import { bodyChunks, MemoryScripts, scenarioHost } from "./wire.ts";

interface WxStats {
	/** Transfers that were held open, and how many of them the adapter aborted. */
	held: number;
	aborted: number;
}

function scriptedWx(scripts: MemoryScripts, stats: WxStats): WeappApi {
	return {
		request(options) {
			const reply = scripts.take(options.url);
			let listener: ((res: { data: ArrayBuffer }) => void) | undefined;
			let closed = false;
			if (reply.hold) stats.held++;
			// After request() returned, as wx delivers: the adapter subscribes on the task it got back.
			let turn: Promise<void> = Promise.resolve();
			for (const chunk of bodyChunks(reply)) {
				turn = turn.then(() => {
					if (!closed) listener?.({ data: chunk.buffer as ArrayBuffer });
				});
			}
			turn.then(() => {
				if (closed || reply.hold) return;
				closed = true;
				options.success({ statusCode: 200 });
			});
			return {
				abort() {
					if (closed) return;
					closed = true;
					if (reply.hold) stats.aborted++;
					options.fail({ errMsg: "request:fail abort" });
				},
				onChunkReceived(next) {
					listener = next;
				},
			};
		},
	};
}

export async function runWeappScenarios(): Promise<{ summary: ScenarioSummary } & WxStats> {
	const scripts = new MemoryScripts();
	const stats: WxStats = { held: 0, aborted: 0 };
	const summary = await runScenarios(scenarioHost(createWeappPlatform(scriptedWx(scripts, stats)), scripts));
	return { summary, ...stats };
}
