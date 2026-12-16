// The default VitePress theme plus the playground component.
import type { Theme } from "vitepress";
import DefaultTheme from "vitepress/theme";
import TauPlayground from "./TauPlayground.vue";
import "./custom.css";

export default {
	extends: DefaultTheme,
	enhanceApp({ app }) {
		app.component("TauPlayground", TauPlayground);
	},
} satisfies Theme;
