# @yophon/tau-permissions

tau 的审批步骤：一个扩展，在每次工具调用之前决定它是直接执行、被拒绝，还是要先由用户确认。

[English](README.md) · 简体中文

## 什么时候用它

[`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 里没有权限这个概念。不装这个包的 Agent 会执行模型发出的每一次工具调用。只要模型够得着会改动东西的工具（写文件、执行命令、删除你应用里的一条记录），就应该装上它。

这个包有三部分。`createToolPermissions()` 是那个拦下调用并发问的扩展。`createDefaultPolicy()` 是它通常依据的策略：给每次调用评出低、中、高三档风险，再结合 `supervised`、`read-only` 这样的档位得出结论。权限规则（`allow`、`ask`、`deny` 三个列表，写法和 Claude Code 的设置一致）针对具体的工具、命令和路径细调策略。

[`@yophon/tau-assembly`](../assembly/README.zh-CN.md) 默认就装了审批步骤。只有自己组装扩展，或者需要用到这里的类型时，才直接使用这个包。

## 适用环境

纯 ECMAScript，内核能跑的地方它都能跑。向用户发问是宿主的事：你传入一个 `ask` 函数；没有传时，如果宿主有界面，审批步骤会改用 `ctx.ui.confirm`。两者都没有时，需要确认的调用会被拒绝，不会悄悄执行。

运行时依赖：`@yophon/tau-kernel`、`@yophon/tau-tools`、`@yophon/tau-host-ext`。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/permissions
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-permissions
```

## 最小用法

一个只有“删除便签”这一个工具的 Agent，配上一个总是回答“不同意”的审批步骤。模型是按脚本回答的，不需要 API 密钥。

```ts
import { Agent, defaultPlatform, ExtensionRegistry, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createDefaultPolicy, createToolPermissions } from "@yophon/tau-permissions";

// The tool does not declare what it does (`effects`), so it counts as medium; the default mode, supervised, asks before medium and high calls.
const parameters = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
const execute: Tool["execute"] = async (args) => textResult(`Deleted note ${args.id}`);
const tools: Tool[] = [{ name: "delete_note", description: "Delete a note.", parameters, execute }];
// `ask` is your approval UI: resolve true to let the call run. This one declines every call.
const permissions = createToolPermissions({ policy: createDefaultPolicy(), ask: async () => false });
const extensions = await ExtensionRegistry.load([permissions], { strict: true });
const transport = scriptedTransport([{ toolCalls: [{ name: "delete_note", arguments: { id: "7" } }] }, "Kept."]);
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, tools, extensions });
for await (const event of agent.prompt("Delete note 7")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
```

它打印 `Denied by policy: approval declined (medium-risk tool call in supervised mode)`：工具没有执行，模型收到的调用结果就是这段文字。`ask` 的第一个参数是这次请求（`toolName`、`args`、`risk`、`reason`），第二个参数是一个信号，提问还挂着时运行被取消，它就会触发。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createToolPermissions()` | 审批步骤，是一个扩展。选项有 `policy`、`ask`、`allowVotesFrom`、`marks`。加载时放在你自己的扩展之后 |
| `createDefaultPolicy()` | 默认策略。选项包括 `mode`、`rules`、`protectedPaths`、`dangerousPatterns`。返回的策略带有 `mode()` 和 `setMode()` |
| `PermissionMode` | `"read-only"`、`"supervised"`（默认）、`"ci"`、`"accept-edits"`、`"autonomous"`、`"bypass"`，从最严到最宽 |
| `ApprovalHandler`、`ApprovalRequest` | `ask` 的类型，以及它收到的请求的类型 |
| `ToolPolicy`、`PolicyDecision`、`RiskLevel` | 策略的接口，用来写自己的策略：`assess(call)` 返回风险等级，以及 `allow`、`ask` 或 `deny` |
| `ALLOW_ALL_POLICY` | 放行所有调用的策略 |
| `parsePermissionRule()`、`matchPermissionRules()`、`mergePermissionRules()` | 权限规则：解析一条规则、找出决定某次调用的那条规则、合并多个来源的规则列表 |
| `parseShellCommand()`、`parsePowerShellCommand()` | 把一行命令拆成一条条简单命令；规则判断 `bash` 和 `powershell` 调用时就是这样拆的 |
| `createPermissionVoter()`、`votePermission()` | 给想参与决定的其他扩展用：投票要求对某次调用发问；宿主指定的投票者还可以投票放行 |
| `childPolicy()`、`stricterMode()` | 子代理运行时采用的策略和档位：不会比父 Agent 的更宽 |

## 文档

- [审批：策略、档位、`ask`，以及没人可问时怎么办](../../docs/zh/embed/approvals.md)
- [自定义工具和影响声明](../../docs/zh/embed/tools.md#影响声明)
- [CLI 里的权限规则](../../docs/zh/cli/permissions.md)
- [内置扩展和加载顺序](../../docs/zh/extensions/built-in.md)
