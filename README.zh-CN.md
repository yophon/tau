# tau

[English](README.md) · **简体中文** · [内核导读](docs/kernel.md) · [架构参考](docs/architecture.md) · [更新日志](CHANGELOG.md)

**tau 是一个运行时无关、可嵌入的编程 Agent 内核。** 内核使用纯 ECMAScript，零第三方运行时依赖。宿主决定接入哪个模型、开放哪些工具，以及如何保存会话。

同一个 Agent 循环可以在 Node.js、浏览器和裸 QuickJS 引擎中运行。微信小程序和 React Native 可以通过 `Platform` 适配器接入。

## 内核结构

| 模块 | 职责 |
| --- | --- |
| [Agent 主循环](packages/kernel/src/agent.ts) | 串起模型请求和工具调用，处理插话、后续消息和中止 |
| [扩展系统](packages/kernel/src/extensions.ts) | 在输入、请求、工具执行和轮次结束时调用扩展 |
| [工具调度](packages/kernel/src/tool-batch.ts) | 逐个预检，按需并行执行，按调用顺序记录结果 |
| [会话与上下文](packages/kernel/src/projection.ts) | 从会话日志的当前分支重建模型可见的消息 |
| [平台与能力接口](packages/kernel/src/platform.ts) | 由宿主提供网络、文件系统和 Shell 等能力 |
| [基础设施](packages/kernel/src/index.ts) | 提供错误类型、UTF-8 解码、流解析和 Token 估算 |

例如，你让 Agent 对照 `package.json` 和 `README.md` 检查启动命令。模型在第一轮请求读取两个文件。即使 README 先读完，内核也会按调用顺序记录结果。第二轮，模型看到两份内容，给出结论。

[内核导读](docs/kernel.md) 用时序图展开这个例子，也解释了中途插话、切换分支和取消请求时会发生什么。

## 哪些能力可以替换

- **模型**通过 [`ChatTransport`](packages/kernel/src/transport.ts) 接入。自带的 [tau-providers](packages/providers/) 支持 OpenAI 兼容 Chat Completions、OpenAI Responses、Anthropic Messages 和 Gemini，也可以自己实现通道。
- **运行环境**通过 [`Platform`](packages/kernel/src/platform.ts) 提供网络、解码、随机数和可选的等待能力。[微信小程序](packages/host-weapp/)和 [React Native](packages/host-rn/) 各有适配器。
- **工具**按宿主能力注册。[浏览器示例](examples/browser/src/app.ts) 可以读写浏览器里的文件，无需提供 Shell。
- **策略**由扩展实现。[权限审批](packages/permissions/)、[上下文压缩](packages/ext-compaction/)、[重试与备用模型](packages/ext-retry/)和[子 Agent](packages/ext-subagents/) 都可以单独选用。

## 快速开始

在本地用 Node.js 22.19 或更高版本运行示例。以下命令会在裸 QuickJS 引擎里跑完一次包含工具调用的两轮对话，无需 API 密钥。

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
npm run smoke:quickjs
```

## 嵌入内核

直接用 `new Agent()` 控制模型和工具。下面的例子使用你自己的 OpenAI 兼容服务。在仓库根目录设置 `TAU_BASE_URL`、`TAU_MODEL` 和 `TAU_API_KEY`，用 `node ask.ts` 运行。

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

要复用标准的扩展顺序和父子 Agent 配置，可以使用 [`createAssembly()`](packages/assembly/src/index.ts)。[装配示例](packages/assembly/test/assembly.test.ts) 包含精简和完整两种配置。开放写文件或执行命令的工具前，宿主需要显式配置[权限策略](docs/permissions.md)。

## 宿主示例

| 示例 | 运行方式 |
| --- | --- |
| [终端 CLI](packages/cli/) | `npm run tau` 使用自己的模型交互，`npm run tau -- --help` 查看参数 |
| [浏览器](examples/browser/) | `npm run demo:browser` 启动带文件工具的网页示例 |
| [QuickJS 与 MCP](scripts/smoke-quickjs-mcp.mjs) | `npm run smoke:quickjs:mcp` 通过宿主提供的网络接口调用 MCP 服务 |

CLI 默认使用 `supervised` 权限模式。更多用法见[模型与设置](docs/settings.md)、[扩展与连接器](docs/connectors.md)、[编辑器接入](docs/rpc.md)和[常驻服务](docs/protocol.md)。

## 开发

`npm run check:purity` 检查内核是否直接依赖宿主 API。完整检查用 `npm run check`，全套测试用 `npm test`。

[开发指南](docs/development.md) · [设计决策](docs/decisions.md) · [路线图](docs/roadmap.md) · [MIT 许可证](LICENSE)

tau 的架构与扩展接口借鉴了 [pi](https://github.com/earendil-works/pi)（MIT）。
