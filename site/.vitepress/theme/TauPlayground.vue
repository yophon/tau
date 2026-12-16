<script setup lang="ts">
// Loads the playground bundle in the browser only: it runs the kernel, which the static build has no
// reason to execute. scripts/site-playground.mjs builds it into public/playground-app/; the name
// "playground" is taken by this page, and a directory of the same name would shadow it on some hosts.
import { withBase } from "vitepress";
import { onBeforeUnmount, onMounted, ref } from "vue";

const props = defineProps<{ lang: "en" | "zh" }>();
const host = ref<HTMLElement>();
const state = ref<"loading" | "ready" | "failed">("loading");
const failure = ref("");
let unmount: (() => void) | undefined;

onMounted(async () => {
	try {
		const module = await import(/* @vite-ignore */ withBase("/playground-app/playground.js"));
		if (host.value) unmount = module.mount(host.value, { lang: props.lang });
		state.value = "ready";
	} catch (error) {
		failure.value = error instanceof Error ? error.message : String(error);
		state.value = "failed";
	}
});
onBeforeUnmount(() => unmount?.());
</script>

<template>
	<div class="tau-playground-host">
		<p v-if="state === 'loading'">{{ props.lang === "zh" ? "正在加载…" : "Loading…" }}</p>
		<p v-else-if="state === 'failed'">
			{{ props.lang === "zh" ? "实验台加载失败：" : "The playground failed to load: " }}{{ failure }}
		</p>
		<div ref="host"></div>
	</div>
</template>
