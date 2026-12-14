// P111: no fetch, timers, AbortController or Node in the VM.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { getQuickJS } from "quickjs-emscripten";

const contents = `
import {runLoop} from "./test-fixtures/p111/loop.ts";
import {fixedTools} from "./test-fixtures/p111/tools.ts";
import {emptyUsage} from "./packages/kernel/src/messages.ts";
async function test() {
	if (typeof fetch !== "undefined") throw Error("expected a bare VM");
	let turns=0;
	const transport=async function*({messages}){
		const first=turns++===0;
		if(!first && messages.at(-1).role!=="toolResult") throw Error("missing result");
		const content=first?[{type:"toolCall",id:"1",name:"echo",arguments:{}}]:[{type:"text",text:"ok"}];
		yield {type:"response_end",message:{role:"assistant",api:"x",provider:"x",model:"m",content,usage:emptyUsage(),timestamp:0,stopReason:first?"toolUse":"stop"}};
	};
	const tools=fixedTools([{name:"echo",description:"echo",parameters:{type:"object",properties:{}},execute:async()=>({content:[{type:"text",text:"ok"}]})}]);
	for await(const event of runLoop({model:"m",input:"hi",transport,tools})){
		if(event.type==="agent_end")globalThis.result=JSON.stringify(event.messages.map(m=>m.role==="toolResult"?m.content[0].text:m.role));
	}
}
test().catch(e=>globalThis.result=String(e));`;
const bundle = await build({
	stdin: { contents, resolveDir: process.cwd() },
	format: "iife",
	platform: "neutral",
	bundle: true,
	write: false,
});
const q = await getQuickJS();
const vm = q.newContext();
try {
	vm.unwrapResult(vm.evalCode(bundle.outputFiles[0].text)).dispose();
	let pumps = 0;
	while (vm.runtime.hasPendingJob()) {
		assert.ok(++pumps < 1000);
		const job = vm.runtime.executePendingJobs(50);
		if (job.error) {
			const error = vm.dump(job.error);
			job.error.dispose();
			throw Error(JSON.stringify(error));
		}
	}
	const out = vm.getProp(vm.global, "result");
	const raw = vm.dump(out);
	out.dispose();
	assert.equal(raw, '["system","user","assistant","ok","assistant"]');
	console.log("P111 QuickJS: tool result committed, follow-up answered");
} finally {
	vm.dispose();
}
