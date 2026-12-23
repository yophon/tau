# Phase 128：工具的影响只说一遍 规格书

> 状态：✅ 完成（2026-12-22；用户确认开工：「1、2、3可以搞，专注tau」）
> 对应 roadmap 阶段：Phase 128。取自 Backlog「工具效果声明」。

## 目标

一个工具会改什么、要不要先问、能不能和别的工具同时跑，由工具自己在一处说清，权限和并行都从这里得出。

现在分散在四处，彼此对不上：

| 在哪 | 管什么 | 问题 |
| --- | --- | --- |
| `Tool.risk` | 要不要先问 | `low` 混着两种意思：“只看不改”（`lsp`）和“会改，但不用问”（写记忆、停后台命令、退出 worktree） |
| `Tool.executionMode` | 能不能并行 | 单独一个字段 |
| 权限包里的 `READ_TOOLS`、`WRITE_TOOLS`、`BASH_TOOLS`、`ACCEPT_EDITS_TOOLS` | 内置工具的风险、要检查的路径和命令 | 按名字认。扩展注册一个叫 `read` 的工具，不管做什么都直接放行；自己写的改文件工具得不到受保护路径检查，accept-edits 也不认它 |
| 检查点、LSP、CLI 各自的“改文件的工具”名单 | 改前存快照、改后查诊断、“以后都允许” | 同一张名单抄了四份 |

## 设计

`Tool` 上只有一个字段 `effects`，取代 `risk` 和 `executionMode`（没有发布，不留兼容层）：

```ts
interface ToolEffects {
	/** 一次调用最多会改什么。不写按 "anything"。 */
	changes?: "nothing" | "agent" | "files" | "anything";
	/** changes: "files" 时，这次调用会改哪些文件。 */
	paths?: (args: Record<string, unknown>) => string[];
	/** 这次调用要跑的 shell 命令，权限用来认危险命令。 */
	command?: (args: Record<string, unknown>) => string | undefined;
	/** 审批要按别的等级算时才写。 */
	risk?: "low" | "medium" | "high";
	/** 不能和别的调用同时跑。 */
	exclusive?: boolean;
}
```

`changes` 四档：`nothing` 只看；`agent` 只动代理自己的东西（待办、记忆、提醒、子代理、加载工具）；`files` 改 `paths` 列出的文件；`anything` 其他一切。

### 怎么得出风险

| 声明 | 等级 |
| --- | --- |
| `nothing`、`agent` | low |
| `files` | medium；`paths` 碰到受保护路径是 high |
| `anything` 或没写 | medium；`command` 命中危险命令是 high |
| 写了 `risk` | 用它代替上面的基本等级；受保护路径和危险命令仍然升到 high |

accept-edits 和 ci 放行 `changes: "files"`、且所有路径都在工作目录内的调用。`files` 却没给 `paths`，等于不知道改哪里：照常问。给出空列表是说这次什么都不改（比如写坏的补丁），放行。

`paths`、`command` 是扩展的代码，可能抛错：抛错按 high 处理并说明原因，不放行。

### 谁能声明什么

扩展在进程内运行，本来就受信任，它的声明直接采用。MCP 服务器的注解是对方自己说的，只能收紧：`riskFromAnnotations` 打开时 `destructiveHint` 升到 high；`readOnlyHint` 仍然不采用。用户在 `mcp.json` 写的 `toolRisk` 是用户的决定，可以放宽，写进 `effects.risk`。

### 并行

`effects.exclusive` 取代 `executionMode: "sequential"`，规则不变：一批里有一个独占的，整批逐个执行；嵌套调用排队。并行不从 `changes` 推：`ask_user` 不改东西却必须独占，`write` 改文件却靠按文件排队就能并行。循环契约里的 `executionMode(name)` 改成 `isExclusive(name)`。

### 策略看到什么

`ToolPolicyCall.declaredRisk` 换成 `effects`。默认策略不再认工具名：没有带 `effects` 的调用一律 medium。权限规则（`Bash(git *)`、`Edit(src/**)`）仍然按名字写，那是用户的写法，不动。

`ToolInfo` 带上 `effects`，扩展能看到别的工具的声明。检查点、LSP 从 `effects.paths` 取文件，扩展自己写的改文件工具也会先存快照、后查诊断。

## 内置工具怎么写

实施时对每个工具列出“以前的等级 → 现在的等级”，除下面写明的以外必须一样。

有意改变的：

- 名字和内置工具相同、却没有声明的扩展工具，从自动放行变成要问。
- 可选的上下文工具（`context_inspect`、`context_recall`、`context_prune`、`context_compact`，和取回被截短结果的 `read_tool_result`，默认装配里都没有）以前漏写了等级，被当成 medium，每次都问。它们只动模型自己看到的上下文，会话记录一条不少，所以只看的写 `nothing`，`context_prune` 和 `context_compact` 写 `agent`，不再问。
- `web_fetch` 是 `nothing` 加 `risk: "medium"`：它不改东西，但网址能把数据带出去。等级没变，只是说清楚了原因。

## 范围内 / 范围外

- 范围内：上面这些，所有内置工具、示例、文档（中英）。
- 范围外：参数没收完就先执行只读工具；撤销；压缩按名字统计读写过的文件（它读的是历史消息，工具可能已经不在）；界面按工具名选显示方式。

## 验收清单

- [x] 全仓没有 `Tool.risk`、`executionMode`、`declaredRisk`，权限包里没有工具名单
- [x] 每个内置工具在 6 种权限模式下的结果和改前一致，有测试固定下来
- [x] 自己写的改文件工具：受保护路径要问、accept-edits 在工作目录内放行、检查点能退回
- [x] 冒名的 `read` 不再自动放行；`paths` 抛错不放行；MCP 的 `readOnlyHint` 不放宽
- [x] 轻量循环的体积不超过现有上限
- [x] `npm run check`、整套测试、冒烟全绿；CI 全绿

## 风险

- 权限是安全边界，改错会悄悄放行。先用改前的代码生成一张“工具 × 参数 × 模式”的结果表，改完逐格比较。

## 实施记录

2026-12-22 完成。

- **权限结果对照**：改前的代码先生成一张 366 格的表（工具 × 参数 × 模式），改后逐格比较，没有差别。命令行带的全部内置工具在 6 种模式下的结果固定在 `packages/cli/test/tool-effects.test.ts`，以后谁改了声明、让某个调用不问就放行，测试会报。
- **策略**：四张名单和“猜哪个参数是路径、哪个是命令”的键名表都删了，只看声明。`packages/permissions/test/effects.test.ts` 覆盖冒名的 `read`、自己写的改文件工具、`paths` 抛错或返回的不是文字、`risk` 压不掉 high。
- **检查点和语言服务器**：从声明取文件。扩展自己写的改文件工具也能退回，有测试。检查点改在 `before_tool_execution` 里记，看到的是最终参数；以前在 `tool_call` 里记，后面的扩展再改路径就会漏。两者共用 `tau-tools` 的 `changedFiles()`：自定义工具的 `paths` 抛错时当作不知道改了哪里，不影响这次调用。复查时发现的：原来的写法会让模型拿不到这次工具的输出。

### 和草稿不同的地方

- `tool_call`、`tool_result` 事件带上 `effects`。草稿只想让 `ToolInfo` 带，但扩展为了一次调用去查整张工具表很绕。
- 审计里，声明了 `effects` 的工具都有风险等级，以前只有内置的 8 个。没有声明的仍然不写，不猜。
- “以后都允许编辑”按这次请求的声明判断，不再按工具名。

### 验证

- `npm run check` 通过。整套测试 2640 条：2636 过，4 跳过，0 失败。
- 冒烟 quickjs（含 legacy、mcp）、weapp、browser（含 runtime）、web、site-playground、examples、pack、tui 全过。
- 故障模拟又跑 2000 个新种子（500000 起），无违反。

### 没做的

- 按名字认工具的地方还剩两处，都是有意的：用户写的权限规则（`Bash(…)`、`Edit(…)`），和压缩时从历史消息里统计读写过的文件。
- 联网、幂等、补偿没有做成声明，现在没有东西会读它们。
