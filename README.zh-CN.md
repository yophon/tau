# tau

[![CI](https://github.com/yophon/tau/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/yophon/tau/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.19-417e38)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-4263a3)](LICENSE)

[English](README.md) · **简体中文**　|　[快速开始](#快速开始) · [嵌入内核](#嵌入内核) · [内核导读](docs/kernel.md) · [更新日志](CHANGELOG.md)

**tau 是一款终端编程助手，也提供可嵌入应用的 TypeScript 内核。** 用自己的模型服务读代码、修改文件、运行测试，或者把同一套执行循环接到浏览器、编辑器和自定义工具里。

| 想做什么 | 从这里开始 |
| --- | --- |
| 在仓库里工作 | 用 `/diff` 查看改动，`/rewind` 恢复检查点，或在[独立工作树](docs/worktrees.md)里试验 |
| 接续一次会话 | 用 `-c` 继续上次对话，`/tree` 切换分支，也能从[其他终端或手机](#常驻服务)接入 |
| 给工具加能力 | 接入 [MCP 和语言服务器](docs/connectors.md)，编写[扩展](examples/extensions/guard.ts)，或把任务交给[子 Agent](docs/subagents.md) |
| 构建自己的客户端 | 使用 [JSON、RPC、ACP](docs/rpc.md) 或 [tau 会话协议](docs/protocol.md) |

## 快速开始

需要 **Node.js 22.19 或更高版本**、npm 和 Git。从源码运行无需预先构建，查看帮助也不需要密钥。

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
npm run tau -- --help
```

选择一个支持 Chat Completions 的模型。以下示例使用 OpenAI，也可以换成兼容服务的地址和模型 ID。先通过终端环境或密钥管理器设置 `TAU_API_KEY`，再运行一次只读任务。

```bash
export TAU_BASE_URL=https://api.openai.com/v1
export TAU_MODEL=gpt-4.1-mini
npm run tau -- --permission-mode read-only -p "读一下 package.json，告诉我怎么运行测试"
```

<details>
<summary>在 Windows PowerShell 中运行</summary>

```powershell
$env:TAU_BASE_URL = "https://api.openai.com/v1"
$env:TAU_MODEL = "gpt-4.1-mini"
npm run tau -- --permission-mode read-only -p "读一下 package.json，告诉我怎么运行测试"
```

</details>

运行 `npm run tau` 进入交互界面。输入 `/help` 查看命令，按 `?` 查看快捷键。CLI 默认使用 `supervised`，写文件和执行命令通常需要确认。无交互时，需要确认的操作会被拒绝。详见[权限模式与规则](docs/permissions.md)。

如果单次命令输出回答后没有退出，可以在 `-p` 前加上 `--no-session --no-mcp --no-extensions` 重试。这只会在本次运行中关闭会话保存、MCP 服务和用户或项目扩展。逐项恢复即可排查是哪一项影响了退出。

下文用 `tau` 表示 CLI。在源码目录里，`tau -c` 对应 `npm run tau -- -c`。管道或编辑器需要干净的标准输出时，可直接使用 `node packages/cli/src/main.ts`。

### 模型

<details>
<summary>保存模型、切换协议和设置备用模型</summary>

在 `~/.tau/models.json` 中保存常用配置。下面的 `$TAU_API_KEY` 引用环境变量，实际密钥留在文件外。

```json
{
  "providers": {
    "work": {
      "baseUrl": "https://api.openai.com/v1",
      "api": "openai-completions",
      "apiKey": "$TAU_API_KEY",
      "models": [{ "id": "gpt-4.1-mini" }]
    }
  }
}
```

用 `tau --list-models` 检查配置，`tau -m work/gpt-4.1-mini` 启动，或在会话内用 `/model` 切换。常驻服务启动时读取配置，更改后用 `tau serve restart` 重新加载。

| 服务协议 | `--provider` | `models.json` 的 `api` |
| --- | --- | --- |
| OpenAI 兼容 Chat Completions | `openai` | `openai-completions` |
| OpenAI Responses | `openai-responses` | `openai-responses` |
| Anthropic Messages | `anthropic` | `anthropic-messages` |
| Gemini | `google` | `google-generative-ai` |

设置 `contextWindow` 可启用自动压缩和上下文用量显示。`--fallback-model 供应商/模型` 可以重复指定。当模型一直未能回答且重试耗尽时，tau 可以切换到备用模型。更多选项见[设置参考](docs/settings.md)和[凭据管理](docs/connectors.md)。

</details>

## 嵌入内核

`@yophon/tau-kernel` 只依赖 ECMAScript 和宿主提供的 `Platform`，没有第三方运行时依赖。下面的例子沿用快速开始的环境变量，在仓库根目录保存为 `ask.ts`，用 `node ask.ts` 运行。它只向模型提问，没有开放本地文件或命令执行权限。

```ts
import { Agent, defaultPlatform } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

const { TAU_BASE_URL: baseUrl, TAU_API_KEY: apiKey, TAU_MODEL: model } = process.env;
if (!baseUrl || !model) throw new Error("Set TAU_BASE_URL and TAU_MODEL");

const platform = defaultPlatform();
const transport = createOpenAICompatTransport({ baseUrl, apiKey, model }, platform);
const agent = new Agent({ platform, model: { id: model }, transport });

for await (const event of agent.prompt("What does git diff --stat show?")) {
  if (event.type === "text_delta") process.stdout.write(event.delta);
  if (event.type === "assistant_message" && event.message.stopReason === "error") {
    throw new Error(event.message.errorMessage ?? "Model request failed");
  }
}
```

要复用 CLI 的压缩、重试、模型事件和父子 Agent 配置，可以使用 [`createAssembly()`](packages/assembly/src/index.ts)。[装配测试](packages/assembly/test/assembly.test.ts) 展示了精简和完整配置。[浏览器示例](examples/browser/src/app.ts) 展示了如何给 Agent 提供文件工具。

> [!IMPORTANT]
> 内核和默认装配都不会自动套用 CLI 的审批策略。接入写文件或执行命令的工具前，请显式配置 [`tau-permissions`](packages/permissions/src/) 和审批交互。

[内核导读](docs/kernel.md) 以同时读取两个文件为例，解释请求、工具执行、会话分支和取消的顺序。[架构参考](docs/architecture.md) 列出各包的职责和源码位置。

## 常驻服务

运行 `tau serve start` 后，不同终端可以连接同一个会话。关闭终端后，服务会继续处理正在执行的任务。用 `tau -c` 接续对话，`/resume` 选择会话，`tau serve status` 查看服务状态，`tau serve stop` 关闭服务。TUI 默认会按需启动服务，`--no-daemon` 让它在当前进程中独立运行。

<details>
<summary>从手机浏览器连接</summary>

远程访问默认关闭。在可信网络中运行 `tau serve remote on`，再运行 `tau serve pair`。扫描二维码，或在手机浏览器中输入地址和一次性配对码。用 `tau serve devices` 查看已配对设备，`tau serve revoke <名称>` 撤销访问。

局域网默认使用明文 HTTP。需要加密时，可用 `tau serve remote on --listen ws://127.0.0.1:7700` 只监听本机，再通过 HTTPS 隧道访问。详见[会话协议](docs/protocol.md)。

</details>

## 脚本与编辑器

| 命令 | 用途 |
| --- | --- |
| `tau --mode json -p "审查本次改动"` | 输出 JSONL 事件流 |
| `tau --mode rpc` | 从标准输入接收 JSONL 命令 |
| `tau --mode acp` | 接入 Zed 等支持 ACP 的编辑器 |
| `tau serve` | 通过 tau 协议管理多个客户端和会话 |

## 文档

| 主题 | 参考 |
| --- | --- |
| 日常使用 | [设置](docs/settings.md) · [权限](docs/permissions.md) · [状态栏](docs/statusline.md) · [长期记忆](docs/memory.md) · [审计](docs/audit.md) |
| 扩展与协作 | [钩子](docs/hooks.md) · [连接器](docs/connectors.md) · [子 Agent](docs/subagents.md) · [工作树](docs/worktrees.md) |
| 开发 | [内核导读](docs/kernel.md) · [架构](docs/architecture.md) · [开发指南](docs/development.md) · [设备验收](docs/device-acceptance.md) |
| 项目记录 | [路线图](docs/roadmap.md) · [规格](docs/specs/) · [决策](docs/decisions.md) · [复盘](docs/retrospectives/) · [归档](archive/README.md) |

本地开发用 `npm run check` 检查格式、类型和包边界，用 `npm test` 跑全套测试。`npm run smoke:quickjs` 验证内核在独立 JS 引擎中的执行，`npm run demo:browser` 启动浏览器示例。

## 许可证

[MIT](LICENSE)。tau 的架构和扩展接口借鉴了 [pi](https://github.com/earendil-works/pi)（MIT）。
