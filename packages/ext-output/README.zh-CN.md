# @yophon/tau-ext-output

一个扩展：给一个 JSON Schema，拿回一个符合它的值，而不是一段要自己解析的文字。

[English](README.md) · 简体中文

## 什么时候用它

程序要接着用模型的答案时：从文本里提取字段、分类、打分、生成一份配置。模型可以先用你给的工具，做完后通过一个名为 `final_output` 的工具交出答案。答案不合格时，这个包把具体问题告诉模型让它重答，默认最多两次；最后仍不合格就抛出 `StructuredOutputError`，没有通过校验的值不会返回给你。

它和 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 一起安装。模型服务只要支持工具调用就行。[`@yophon/tau-assembly`](../assembly/README.zh-CN.md) 不包含它，用标准组合时把 `extension` 和你自己的扩展放在一起。

## 适用环境

纯 ECMAScript，内核能运行的地方它都能运行。

运行时依赖：只有 `@yophon/tau-kernel`。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-output
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-ext-output
```

## 最小用法

模型是按脚本回答的，所以运行它不需要 API 密钥。

```ts
import { createStructuredOutput } from "@yophon/tau-ext-output";
import { Agent, defaultPlatform, ExtensionRegistry } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A scripted model: the first answer breaks the schema, the second one matches.
const answer = (value: number) => ({ toolCalls: [{ name: "final_output", arguments: { value } }] });
const transport = scriptedTransport([answer(-1), answer(36)]);

const output = createStructuredOutput();
const extensions = await ExtensionRegistry.load([output.extension], { strict: true });
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions });
const value = await output.request(agent, "How old is Ada?", { schema: { type: "integer", minimum: 0 } });
console.log(value);
```

它打印 `36`。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createStructuredOutput()` | 返回 `{ extension, request }`。`extension` 装进注册表一次，之后每次 `request(agent, input, options)` 各给各的格式 |
| `OutputRequest`、`OutputSpec` | `request()` 的选项：`schema`、`description`、`check`（格式表达不了的规则）、`retries`（默认 2）、`signal`、`onEvent` |
| `StructuredOutputError` | 次数用完时抛出，`code` 是 `"invalid_response"`，带 `problems` 和 `received` |
| `outputTool()` | 给轻量循环 `runLoop()` 用的普通工具，返回 `{ tool, result }` |
| `compileSchema()` | 单独的校验器：传入格式，返回一个列出问题的函数 |
| `OUTPUT_TOOL`、`OUTPUT_REMINDER` | 工具名 `"final_output"`，和提醒消息的 `customType` |

## 文档

- [结构化输出](../../docs/zh/embed/structured-output.md)
- [轻量循环](../../docs/zh/embed/loop.md)
- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [全部的包](../../docs/zh/reference/packages.md)
