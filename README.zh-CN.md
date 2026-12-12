# tau

[English](README.md) · **简体中文**　|　[快速开始](docs/quickstart.zh-CN.md) · [内核导读](docs/kernel.md) · [架构参考](docs/architecture.md)

**tau 是一个运行时无关、可嵌入的编程 Agent 内核。** 纯 ECMAScript，零第三方运行时依赖。同一套执行循环可以运行在 Node.js、浏览器和裸 QuickJS 引擎中。

![tau 内核协调运行、事件、工具和会话，宿主接入模型、平台、工具和扩展](docs/images/kernel.zh-CN.svg)

## 内核负责什么

| 模块 | 职责 |
| --- | --- |
| [主循环](packages/kernel/src/agent.ts) | 串起多轮模型请求和工具调用，处理插话、追加任务与中止 |
| [扩展系统](packages/kernel/src/extensions.ts) | 在输入、请求、工具执行和轮次结束时派发事件 |
| [工具调度](packages/kernel/src/tool-batch.ts) | 逐个预检，按需并行执行，按调用顺序记录结果 |
| [会话与上下文](packages/kernel/src/projection.ts) | 从会话日志的当前分支重建模型可见的消息 |

例如，模型先请求读取 package.json，再请求读取 README.md。两个文件可以同时读。即使 README 先读完，下一轮模型仍会按原顺序看到两份结果。

![两次读取按顺序预检，并行执行，第二次读取先完成，结果仍按第一次、第二次的顺序写入](docs/images/tool-order.zh-CN.svg)

## 宿主可以选择什么

| 能力 | 可选实现 |
| --- | --- |
| [模型通道](packages/providers/) | OpenAI 兼容 Chat Completions、OpenAI Responses、Anthropic Messages、Gemini，或[自定义通道](packages/kernel/src/transport.ts) |
| [工具](packages/tools/) | 文件读写、搜索、Shell、[MCP 和语言服务器](docs/connectors.md) |
| [会话存储](packages/sessions/) | 内存会话、JSONL 文件、分支与恢复 |
| [运行策略](packages/assembly/) | [权限审批](docs/permissions.md)、[上下文压缩](packages/ext-compaction/)、[重试与备用模型](packages/ext-retry/) |
| [协作与记忆](docs/subagents.md) | 并行或后台子 Agent、[独立工作树](docs/worktrees.md)、[长期记忆](docs/memory.md) |

## 嵌入内核

宿主通过[平台接口](packages/kernel/src/platform.ts)提供网络、解码、随机数和可选的等待能力。可以[直接接入内核](docs/quickstart.zh-CN.md#嵌入内核)，也可以用[装配包](packages/assembly/)复用标准的扩展顺序和父子 Agent 配置。开放写文件或执行命令的工具前，宿主需显式配置权限策略。

| 运行环境 | 实现与示例 |
| --- | --- |
| [Node.js](packages/host-node/) | [终端 CLI](packages/cli/)、[常驻服务](docs/protocol.md)和[编辑器接入](docs/rpc.md) |
| [浏览器](examples/browser/) | 在浏览器本地存储中读写文件，无需 Shell |
| [QuickJS](scripts/smoke-quickjs.mjs) | 在裸引擎中运行完整对话，通过宿主网络接口[调用 MCP 服务](scripts/smoke-quickjs-mcp.mjs) |
| 移动端 | [微信小程序](packages/host-weapp/)与 [React Native](packages/host-rn/) 平台适配器 |

[开发指南](docs/development.md) · [设计决策](docs/decisions.md) · [路线图](docs/roadmap.md) · [更新日志](CHANGELOG.md) · [MIT 许可证](LICENSE)

tau 的架构与扩展接口借鉴了 [pi](https://github.com/earendil-works/pi)（MIT）。
