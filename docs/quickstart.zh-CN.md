# 快速开始

[项目首页](../README.zh-CN.md) · [English](quickstart.md) · [内核导读](kernel.md)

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

要复用标准的扩展顺序和父子 Agent 配置，可以使用 [`createAssembly()`](../packages/assembly/src/index.ts)。[装配示例](../packages/assembly/test/assembly.test.ts) 包含精简和完整两种配置。开放写文件或执行命令的工具前，宿主需要显式配置[权限策略](permissions.md)。

## 宿主示例

| 示例 | 运行方式 |
| --- | --- |
| [终端 CLI](../packages/cli/) | `npm run tau` 使用自己的模型交互，`npm run tau -- --help` 查看参数 |
| [浏览器](../examples/browser/) | `npm run demo:browser` 启动带文件工具的网页示例 |
| [QuickJS 与 MCP](../scripts/smoke-quickjs-mcp.mjs) | `npm run smoke:quickjs:mcp` 通过宿主提供的网络接口调用 MCP 服务 |

CLI 默认使用 `supervised` 权限模式。更多用法见[模型与设置](settings.md)、[扩展与连接器](connectors.md)、[编辑器接入](rpc.md)和[常驻服务](protocol.md)。
