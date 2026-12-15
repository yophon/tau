// P111: no fetch, timers, AbortController or Node in the VM. P114: the public entries, which take
// no platform object at all (the tool scheduler asks for a timer only with a timeout).
import assert from "node:assert/strict";
import { build } from "esbuild";
import { getQuickJS } from "quickjs-emscripten";

const contents = `
import {runLoop} from "@yophon/tau-kernel/loop";
import {fixedTools} from "@yophon/tau-kernel/loop/tools";
import {emptyUsage} from "./packages/kernel/src/messages.ts";
async function test() {
	for (const name of ["fetch","setTimeout","AbortController","TextDecoder","crypto","process"])
		if (typeof globalThis[name] !== "undefined") throw Error("expected a bare VM, found " + name);
	let turns=0;
	const transport=async function*({messages}){
		const first=turns++===0;
		if(!first && messages.at(-1).role!=="toolResult") throw Error("missing result");
		const content=first?[{type:"toolCall",id:"1",name:"echo",arguments:{}}]:[{type:"text",text:"ok"}];
		yield {type:"response_end",message:{role:"assistant",api:"x",provider:"x",model:"m",content,usage:emptyUsage(),timestamp:0,stopReason:first?"toolUse":"stop"}};
	};
	const tools=fixedTools([{name:"echo",description:"echo",parameters:{type:"object",properties:{}},execute:async()=>({content:[{type:"text",text:"ok"}]})}]);
	const finals=[];
	const append=(message,info)=>{finals.push(info.final)};
	for await(const event of runLoop({model:"m",input:"hi",transport,tools,append})){
		if(event.type==="agent_end")globalThis.result=JSON.stringify([event.messages.map(m=>m.role==="toolResult"?m.content[0].text:m.role),finals]);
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
	assert.equal(raw, '[["system","user","assistant","ok","assistant"],[false,false,false,false,true]]');
	assert.ok(
		!/No platform I\/O|createUtf8Decoder|randomBytes/.test(bundle.outputFiles[0].text),
		"a platform placeholder is bundled",
	);
	console.log("P114 QuickJS: tool result committed, follow-up answered, only the answer final");
} finally {
	vm.dispose();
}
