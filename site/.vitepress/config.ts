// The tau documentation site. Content is site/.content, built from docs/ by scripts/site-prepare.mjs
// (run `npm run site:prepare` at the repository root first). English is at the root, Chinese at /zh/.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type DefaultTheme, defineConfig } from "vitepress";

const siteDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const content = join(siteDir, ".content");
const REPO = "https://github.com/yophon/tau";

type Lang = "en" | "zh";

const version: { commit: string; short: string; date: string } = existsSync(join(content, "version.json"))
	? JSON.parse(readFileSync(join(content, "version.json"), "utf8"))
	: { commit: "main", short: "unbuilt", date: "" };

/**
 * GitHub's heading id, the one the links in docs/ are written against (scripts/check-doc-links.mjs
 * checks them with the same rule): lower case, punctuation dropped, spaces to hyphens.
 */
function slugify(title: string): string {
	return title
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
		.replace(/ /g, "-");
}

/** The first heading of a page, as its sidebar title. */
function titleOf(lang: Lang, page: string): string {
	const file = join(content, lang, `${page}.md`);
	if (!existsSync(file)) return page;
	const heading = /^#\s+(.+?)\s*$/m.exec(readFileSync(file, "utf8"));
	return heading ? heading[1].replace(/`/g, "").replace(/&lt;/g, "<") : page;
}

const SECTIONS: { dir: string; en: string; zh: string; collapsed: boolean; pages: string[] }[] = [
	{ dir: "guide", en: "Guide", zh: "入门", collapsed: false, pages: ["what-is-tau", "quickstart", "entry-points"] },
	{
		dir: "embed",
		en: "Embedding",
		zh: "嵌入",
		collapsed: false,
		pages: [
			"index",
			"tools",
			"structured-output",
			"approvals",
			"sessions",
			"reliability",
			"control",
			"errors",
			"testing",
			"standard-assembly",
			"loop",
			"compose",
		],
	},
	{
		dir: "extensions",
		en: "Extensions",
		zh: "写扩展",
		collapsed: false,
		pages: [
			"index",
			"first-extension",
			"tools-and-commands",
			"events",
			"session-writes",
			"background-tasks",
			"services",
			"lifecycle",
			"handler-errors",
			"testing",
			"built-in",
		],
	},
	{
		dir: "platforms",
		en: "Platforms",
		zh: "平台",
		collapsed: true,
		pages: ["index", "support", "node", "browser", "react-native", "weapp", "quickjs"],
	},
	{
		dir: "cli",
		en: "CLI",
		zh: "CLI",
		collapsed: true,
		pages: [
			"index",
			"install",
			"settings",
			"permissions",
			"hooks",
			"connectors",
			"lsp",
			"skills",
			"subagents",
			"memory",
			"worktrees",
			"statusline",
			"audit",
			"automation",
			"daemon",
			"troubleshooting",
		],
	},
	{
		dir: "reference",
		en: "Reference",
		zh: "参考",
		collapsed: true,
		pages: ["index", "events", "errors", "packages", "protocols"],
	},
	{
		dir: "internals",
		en: "Internals",
		zh: "内部",
		collapsed: true,
		pages: ["index", "architecture", "kernel", "development", "baseline", "device-acceptance"],
	},
];

function link(lang: Lang, path: string): string {
	const clean = path.replace(/(^|\/)index$/, "$1");
	return `${lang === "zh" ? "/zh" : ""}/${clean}`;
}

function sidebar(lang: Lang): DefaultTheme.SidebarItem[] {
	return SECTIONS.map((section) => {
		const items: DefaultTheme.SidebarItem[] = section.pages.map((page) => ({
			text: titleOf(lang, `${section.dir}/${page}`),
			link: link(lang, `${section.dir}/${page}`),
		}));
		// The API reference is generated from the source, in English only.
		if (section.dir === "reference") {
			items.push({ text: lang === "zh" ? "API 参考（英文）" : "API reference", link: "/reference/api/" });
		}
		return { text: section[lang], collapsed: section.collapsed, items };
	});
}

/** The API reference has its own sidebar: one entry per package, its entry points below. */
function apiSidebar(): DefaultTheme.SidebarItem[] {
	const file = join(content, "api.json");
	const packages: { name: string; link: string; pages: string[] }[] = existsSync(file)
		? JSON.parse(readFileSync(file, "utf8"))
		: [];
	return [
		{ text: "Reference", link: "/reference/" },
		{
			text: "API reference",
			link: "/reference/api/",
			items: packages.map((pkg) => {
				const short = pkg.name.replace("@yophon/", "");
				if (pkg.pages.length === 0) return { text: short, link: pkg.link };
				return {
					text: short,
					link: pkg.link,
					collapsed: true,
					// The package's main entry first, then its subpaths.
					items: [...pkg.pages]
						.sort((x, y) => (x === "main" ? -1 : y === "main" ? 1 : x.localeCompare(y)))
						.map((page) => ({
							text: page === "main" ? pkg.name : `${pkg.name}/${page.replace("loop-tools", "loop/tools")}`,
							link: `${pkg.link}${page}`,
						})),
				};
			}),
		},
	];
}

function nav(lang: Lang): DefaultTheme.NavItem[] {
	const t = (en: string, zh: string) => (lang === "zh" ? zh : en);
	return [
		{ text: t("Guide", "入门"), link: link(lang, "guide/what-is-tau"), activeMatch: "/guide/" },
		{ text: t("Embedding", "嵌入"), link: link(lang, "embed/index"), activeMatch: "/embed/" },
		{ text: t("Extensions", "写扩展"), link: link(lang, "extensions/index"), activeMatch: "/extensions/" },
		{ text: "CLI", link: link(lang, "cli/index"), activeMatch: "/cli/" },
		{ text: t("Reference", "参考"), link: link(lang, "reference/index"), activeMatch: "/reference/" },
		{ text: t("Playground", "实验台"), link: link(lang, "playground") },
		{
			text: t(`dev · ${version.short}`, `开发版 · ${version.short}`),
			items: [
				{
					text: t(`Built from commit ${version.short}`, `构建自提交 ${version.short}`),
					link: `${REPO}/commit/${version.commit}`,
				},
				{ text: t("Changelog", "更新日志"), link: `${REPO}/blob/main/CHANGELOG.md` },
				{ text: t("Roadmap (Chinese)", "路线图"), link: `${REPO}/blob/main/docs/roadmap.md` },
			],
		},
	];
}

function theme(lang: Lang): DefaultTheme.Config {
	const t = (en: string, zh: string) => (lang === "zh" ? zh : en);
	return {
		nav: nav(lang),
		sidebar: lang === "zh" ? { "/zh/": sidebar(lang) } : { "/reference/api/": apiSidebar(), "/": sidebar(lang) },
		outline: { level: [2, 3], label: t("On this page", "本页目录") },
		editLink: {
			// VitePress serializes this function into the client bundle: it cannot use anything declared outside.
			pattern: ({ filePath }) =>
				`https://github.com/yophon/tau/edit/main/${/^(en|zh)\/(index|playground)\.md$/.test(filePath) ? "site/pages" : "docs"}/${filePath}`,
			text: t("Edit this page on GitHub", "在 GitHub 上编辑此页"),
		},
		docFooter: { prev: t("Previous", "上一页"), next: t("Next", "下一页") },
		footer: {
			message: t(
				`Development version, built from commit ${version.short} on ${version.date}. MIT licensed.`,
				`开发版，构建自提交 ${version.short}（${version.date}）。MIT 许可证。`,
			),
		},
		darkModeSwitchLabel: t("Appearance", "外观"),
		sidebarMenuLabel: t("Menu", "菜单"),
		returnToTopLabel: t("Return to top", "回到顶部"),
		langMenuLabel: t("Change language", "切换语言"),
	};
}

export default defineConfig({
	srcDir: ".content",
	base: "/tau/",
	title: "tau",
	cleanUrls: true,
	// The site shows the documentation of one commit; a page date would only repeat the build date.
	lastUpdated: false,
	rewrites: { "en/:rest*": ":rest*" },
	// The API reference links between modules of one package only; the rest is checked.
	ignoreDeadLinks: [/^https?:\/\/localhost/],
	markdown: {
		anchor: { slugify },
		toc: { slugify },
		theme: { light: "github-light", dark: "github-dark" },
	},
	head: [["meta", { name: "theme-color", content: "#1f6feb" }]],
	themeConfig: {
		socialLinks: [{ icon: "github", link: REPO }],
		search: {
			provider: "local",
			options: {
				locales: {
					zh: {
						translations: {
							button: { buttonText: "搜索", buttonAriaLabel: "搜索" },
							modal: {
								displayDetails: "显示详细列表",
								resetButtonTitle: "清除",
								backButtonTitle: "关闭",
								noResultsText: "没有找到结果",
								footer: { selectText: "选择", navigateText: "切换", closeText: "关闭" },
							},
						},
					},
				},
			},
		},
	},
	locales: {
		root: {
			label: "English",
			lang: "en",
			description: "tau: an agent kernel made to be embedded. Plain ECMAScript, zero runtime dependencies.",
			themeConfig: theme("en"),
		},
		zh: {
			label: "简体中文",
			lang: "zh-CN",
			link: "/zh/",
			description: "tau：用来嵌入的 Agent 内核。纯 ECMAScript，零运行时依赖。",
			themeConfig: theme("zh"),
		},
	},
});
