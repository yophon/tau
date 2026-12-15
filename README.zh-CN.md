# tau

[English](README.md) · **简体中文**　|　[快速开始](docs/quickstart.zh-CN.md) · [内核导读](docs/kernel.md) · [架构参考](docs/architecture.md)

**tau 是一个为嵌入而设计的编程 Agent 内核。** 纯 ECMAScript，零运行时依赖，同一套主循环可以跑在 Node.js、浏览器、移动应用和裸 QuickJS 引擎里。

内核负责主循环、工具调度、事件派发和会话日志。宿主选择模型、提供工具，决定 Agent 可以访问哪些资源。

![tau 内核协调运行、事件、工具和会话，宿主接入模型、平台、工具和扩展](docs/images/kernel.zh-CN.svg)

## 宿主要提供什么

除了语言自带的内置对象，内核需要的一切都经由四个接口进入。

| 接口 | 内核需要什么 | 现成实现 |
| --- | --- | --- |
| [平台](packages/kernel/src/platform.ts) | 网络请求、UTF-8 解码、随机字节，以及可选的等待 | 带标准 Web 全局对象的环境（如 Node.js、浏览器）有默认实现，另有[微信小程序](packages/host-weapp/)和 [React Native](packages/host-rn/) 适配器 |
| [模型通道](packages/kernel/src/transport.ts) | 接收请求，流式返回文本、推理和工具调用事件 | [协议包](packages/providers/)支持 OpenAI 兼容 Chat Completions、OpenAI Responses、Anthropic Messages 和 Gemini，密钥由你自备 |
| [能力](packages/kernel/src/capabilities.ts) | 文件系统、Shell、图片处理，每一项都可以不给 | [Node.js](packages/host-node/) 与[浏览器存储](packages/host-browser/)两套实现，[编码工具](packages/tools/)按宿主提供的能力注册 |
| [会话存储](packages/kernel/src/session.ts) | 一个能追加日志条目的地方，默认在内存里 | [JSONL 文件](packages/sessions/)，支持分支、分叉和恢复 |

CI 用[纯度检查](scripts/check-kernel-purity.mjs)检测内核对宿主 API 的直接依赖，还会在没有全局 fetch、定时器和 TextDecoder 的 [QuickJS 引擎](scripts/smoke-quickjs.mjs)里跑完一次带工具调用的两轮对话。

## 顺序可以预期

假设模型在一次回复里先要读 package.json，再要读 README.md。内核逐个预检这两次调用，审批提示不会抢在一起弹出。随后两次读取并行执行。即使 README.md 先读完，它的结果也要排在后面，下一次请求里模型看到的仍是它提出时的顺序。

![两次读取按顺序预检，并行执行，第二次读取先完成，结果仍按第一次、第二次的顺序写入](docs/images/tool-order.zh-CN.svg)

内核从会话日志的当前分支重建上下文。回到之前的节点继续对话会产生新分支，原分支仍然保留。压缩只追加摘要，原始条目也还在。

当模型响应流出错或中止时，内核会把失败记录为助手消息。后续任务可以从日志中查到发生了什么。

## 行为按需启用

内核不重试请求，不压缩上下文，也没有权限的概念。这些都交给扩展。扩展是一个普通函数，可以注册工具，也可以订阅内核事件，例如收到输入、请求发出之前、工具执行之前和一轮结束。内核自己不加载任何代码，扩展以值的形式传入，所以在小程序这类禁止动态执行代码的宿主里同样可用。

| 需求 | 扩展 |
| --- | --- |
| 审批 | [权限](docs/permissions.md)：档位加规则。需要确认却无人可问时，一律拒绝 |
| 长会话 | [上下文压缩](packages/ext-compaction/)：摘要较早的内容，请求超出窗口后自动恢复 |
| 服务不稳定 | [重试](packages/ext-retry/)：退避等待，可切换备用模型 |
| 任务分派 | [子 Agent](docs/subagents.md)：并行或后台运行，可放进[独立工作树](docs/worktrees.md) |
| 外部工具与记忆 | [MCP 和语言服务器](docs/connectors.md)、[长期记忆](docs/memory.md) |

## 嵌入内核

内核包有三种入口。已经有消息存储、只想跑一次问答或一段工具循环的宿主，用[轻量循环](docs/kernel.md#如何选择接入方式)，它不带会话日志和扩展。要让内核管理会话，可以[直接构造 Agent](docs/quickstart.zh-CN.md#嵌入内核)：传入平台、模型和通道，只加需要的工具和扩展，再以异步流的方式消费事件。要替换循环、会话日志或工具执行器，用[自选部件](docs/kernel.md#如何选择接入方式)的入口。

在默认 Agent 之上，[装配包](packages/assembly/)提供标准组合：按终端 CLI 的顺序接好压缩、审批和重试，以及你配置的子 Agent。它默认带审批，需要确认而没有人可问时拒绝。直接构造的 Agent 没有审批，开放写文件或执行命令之前要自己装[权限扩展](docs/permissions.md)。

| 宿主 | 展示了什么 |
| --- | --- |
| [终端 CLI](packages/cli/) | Node.js 上的完整宿主，带终端界面、[常驻服务](docs/protocol.md)和[编辑器接入](docs/rpc.md) |
| [浏览器示例](examples/browser/) | 在浏览器存储里读写文件，没有 Shell |
| [QuickJS](scripts/smoke-quickjs.mjs) | 在裸引擎里跑完整对话，并经宿主的网络桥[调用 MCP 服务](scripts/smoke-quickjs-mcp.mjs) |

[快速开始](docs/quickstart.zh-CN.md)先在本地跑通 QuickJS 对话，不需要 API 密钥，再说明各个宿主怎么启动。

[开发指南](docs/development.md) · [设计决策](docs/decisions.md) · [路线图](docs/roadmap.md) · [更新日志](CHANGELOG.md) · [MIT 许可证](LICENSE)

tau 的架构与扩展接口借鉴了 [pi](https://github.com/earendil-works/pi)（MIT）。
