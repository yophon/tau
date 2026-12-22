# @yophon/tau-ext-resources

一个扩展：从目录里加载技能（`SKILL.md` 文件）和提示词模板，并告诉模型有哪些技能可用。

[English](README.md) · 简体中文

## 什么时候用它

想让使用你的 Agent 的人用 Markdown 文件而不是代码来扩展它时用它。技能是针对某一类任务的一组说明，带有名字和描述。这个扩展把每个技能的名字、描述和文件位置列进系统提示词，任务对得上时由模型自己去读那个文件，所以 Agent 还需要一个能读文件的工具，例如 [`@yophon/tau-tools`](../tools/README.zh-CN.md) 的 `read`。提示词模板是一个 Markdown 文件，它会成为一个斜杠命令；模板的文字填入命令的参数之后，作为用户消息发出去。

文件格式沿用 pi 的技能和提示词模板。命令行工具 `tau` 已经内置这个扩展。自己做宿主、又想让同样的文件在那里生效时，才需要自己安装它。

## 适用环境

纯 ECMAScript，内核能运行的地方它都能运行。它通过 `ctx.capabilities.fs` 读文件，也就是宿主建 `Agent` 时传入的 `capabilities.fs`；没有文件系统时什么也加载不到。斜杠命令（`/skills`、`/skill:<名字>`、每个模板一个命令）只在支持命令的宿主里登记，见 [`@yophon/tau-host-ext`](../host-ext/README.zh-CN.md)。

运行时依赖：`@yophon/tau-kernel` 和 `@yophon/tau-host-ext`。

## 安装

npm 上有 `@yophon/tau-ext-resources@0.2.0`，它是用比这个仓库更早的代码构建的，本页描述的是仓库里的版本。在新版本发布之前，请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-resources
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等 npm 上有了当前版本之后：

```bash
npm install @yophon/tau-ext-resources
```

## 最小用法

先准备一个技能，在运行程序的目录下存成 `skills/release-notes/SKILL.md`：

```md
---
name: release-notes
description: Write release notes from the commits since the last tag.
---

List the commits since the last tag and group them by kind.
```

然后是加载它的 Agent。文件系统来自 `@yophon/tau-host-node`；模型是按脚本回答的，所以不需要 API 密钥。

```ts
import { createResourcesExtension } from "@yophon/tau-ext-resources";
import { NodeFileSystem } from "@yophon/tau-host-node";
import { Agent, defaultPlatform, ExtensionRegistry, getCurrentSystemPrompt } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// Load the skills under ./skills only; without includeDefaults the conventional directories load too.
const resources = createResourcesExtension({ skillPaths: ["skills"], includeDefaults: false });
const extensions = await ExtensionRegistry.load([resources], { strict: true });
const transport = scriptedTransport(["Hello."]);
const capabilities = { fs: new NodeFileSystem(process.cwd()) }; // the extension reads files through this
const model = { id: "scripted" };
const agent = new Agent({ platform: defaultPlatform(), model, transport, extensions, capabilities });

for await (const _ of agent.prompt("Hi"));
console.log(getCurrentSystemPrompt(transport.requests[0].messages)); // what the model was told about skills
```

它打印出加进系统提示词的那一段：一小段说明，加上一个 `<available_skills>` 列表，里面是 `release-notes` 的名字、描述和绝对路径。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createResourcesExtension()` | 扩展本身。同一个注册表里装两份时，第二份什么也不做 |
| `ResourcesExtensionOptions` | `skillPaths` 和 `promptPaths`（显式给出的文件或目录，总会加载）、`includeDefaults`（设为 `false` 不读约定目录）、`defaultSkillPaths` 和 `defaultPromptPaths`（宿主自己的约定目录）、`configuredSkillPaths`、`configuredPromptPaths`、`noSkills` 和 `noPrompts`（设为 `true` 或返回 `true` 的函数时只加载显式给出的路径）、`skillCommands` |
| `loadSkills()`、`loadPromptTemplates()` | 不装扩展，直接从一个 `FileSystem` 读取技能和模板；返回读到的条目和警告 |
| `Skill`、`PromptTemplate`、`ResourceDiagnostic` | 加载到的条目，以及某个文件无法使用时的警告 |
| `formatSkillsForSystemPrompt()` | 把一组技能写成系统提示词里的一段 |
| `formatSkillInvocation()`、`formatPromptTemplateInvocation()` | `/skill:<名字>` 和模板命令发出的用户消息 |
| `ResourcesDiscoverEvent`、`runResourcesDiscover()` | 这个扩展定义的 `resources_discover` 事件：其他扩展订阅它，来贡献自己的技能目录和模板目录 |

## 文档

- [CLI 的技能与指令文件](../../docs/zh/cli/skills.md)：文件格式、约定目录、项目信任
- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [事件一览](../../docs/zh/extensions/events.md)：扩展怎样订阅另一个扩展定义的事件
- [全部的包](../../docs/zh/reference/packages.md)
