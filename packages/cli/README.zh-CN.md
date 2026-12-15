# @yophon/tau-cli

tau 在终端里的编码 Agent，命令是 `tau`。你在项目目录里运行它，用自己的模型服务和密钥；模型通过读写文件、执行命令来完成项目里的任务。

[English](README.md) · 简体中文

## 什么时候用它

想要一个编码 Agent，又不想自己写宿主程序时用它。它有终端界面，有给脚本用的一次性模式，有给程序用的 JSON 和 RPC 模式，有给编辑器用的 Agent Client Protocol 模式，还有常驻服务，让终端、编辑器和手机接到同一个会话上。写文件和执行命令之前它会先问你，除非你选了别的权限档位。

CLI 也是 tau 最完整的一个宿主示例：它把内核、四种模型协议、编码工具、会话文件、审批和各个扩展包（MCP、技能、子代理、记忆、网页工具、语言服务器、检查点等）装配在一起。如果你要做的是把 Agent 嵌进自己的程序，请从 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 开始。

tau 不内置任何模型和密钥。用环境变量或命令行参数指定一个服务，或者在 `~/.tau/models.json` 里描述多个模型。

## 适用环境

Node.js 22.19 及以上版本。仓库的测试在 Ubuntu 和 Windows 上运行。`--worktree` 和 `/diff` 需要 git；Windows 上请安装 Git for Windows，因为 `bash` 工具用的是其中的 Git Bash，找不到时退回 `cmd.exe`。

运行时依赖：其余 tau 包里的 22 个，以及 `ink`、`react`、`ws`、`undici`、`highlight.js`、`string-width`、`qrcode-generator`。

## 安装

npm 上有 `@yophon/tau-cli@0.2.0`，它是用比这个仓库更早的代码构建的，本页描述的是仓库里的版本。在新版本发布之前，请从仓库的克隆运行。不需要构建：Node 直接运行 TypeScript 源码。

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts
npm run tau -- --version
```

`npm run tau` 总是在仓库自己的目录里工作。要在别的项目里工作，就在那个项目的目录里运行入口文件。可以给这条命令起一个名字，路径换成你的克隆所在的位置：

```bash
alias tau='node --disable-warning=ExperimentalWarning ~/code/tau/packages/cli/src/main.ts'
```

等 npm 上有了当前版本之后：

```bash
npm install @yophon/tau-cli --global
```

## 最小用法

指定一个 OpenAI 兼容的服务，然后在你的项目里启动 `tau`。其他协议（Anthropic Messages、OpenAI Responses、Gemini）用 `--provider` 选择。

```bash
export TAU_BASE_URL=https://api.example.com/v1
export TAU_API_KEY=sk-...
export TAU_MODEL=your-model

tau                                # the terminal interface
tau -p "Summarize README.md"       # one prompt: print the answer and exit
tau -c                             # continue this directory's most recent session
tau --mode json -p "Review this repository" > events.jsonl
```

`tau --help` 列出全部参数。

## 导出一览

这个包是一条命令，不是库。它的主要用法：

| 命令 | 作用 |
| --- | --- |
| `tau` | 在当前目录启动终端界面。`--repl` 改为启动按行输入的提示符 |
| `tau -p "<prompt>"` | 运行一次提问，打印回答后退出。`@file` 参数用来附上文件和图片 |
| `tau -c`、`tau -r`、`tau --session <session>` | 继续这个目录最近的会话、从列表里选一个，或者按文件、id、名字打开一个 |
| `tau --mode json`、`--mode rpc`、`--mode acp` | 给程序用：一次提问的 JSONL 事件流、由 JSONL 命令驱动的长期会话、给编辑器用的 Agent Client Protocol |
| `tau serve start`、`stop`、`restart`、`status` | 管理常驻服务，它为终端界面和编辑器持有会话 |
| `tau serve remote on`、`tau serve pair` | 让手机等设备通过网页客户端连上服务，以及配对一台设备 |
| `--permission-mode <mode>` | `read-only`、`supervised`（默认）、`ci`、`accept-edits`、`autonomous` 或 `bypass` |
| `-m <model>`、`--provider <name>`、`-b <url>`、`-k <key>` | 这次运行使用的模型、协议、服务地址和密钥 |
| `import type { CliExtension } from "@yophon/tau-cli"` | 只有类型：`CliExtension`、`CliExtensionAPI`、`CliInlineExtension`，供用到 CLI 界面的扩展使用 |

## 文档

- [安装与首次运行](../../docs/zh/cli/install.md)：配置模型、第一次对话、界面里的按键
- [权限](../../docs/zh/cli/permissions.md)和[设置](../../docs/zh/cli/settings.md)
- [连接外部服务](../../docs/zh/cli/connectors.md)：MCP 服务器与凭据
- [用程序驱动 tau](../../docs/zh/cli/automation.md)和[常驻服务](../../docs/zh/cli/daemon.md)
- [排错](../../docs/zh/cli/troubleshooting.md)
