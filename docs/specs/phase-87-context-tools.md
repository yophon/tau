# Phase 87：模型可调用的上下文工具

> ✅ 实现完成（2026-12-12） · D87

## 目标

模型自己管理上下文：查看当前分支上的工具输出及其占用（`context_inspect`），剪掉用完的旧输出（`context_prune`），把一组结果换成自己写的摘要（`context_compact`），需要时按界取回原文（`context_recall`，压缩之后也行）。全部建在现有的追加式 `context_edit` 上：原始条目不变，编辑随会话持久化、重开仍在、只作用于当前分支。独立的可选扩展 `createContextTools()`，放在 `@yophon/tau-ext-compaction`，默认不注册，不改内核，不加依赖。

## 参照

| 来源 | 结论 |
|---|---|
| pi `context_edit`（session-manager.ts、session-format.md） | 拿：追加式编辑，`replacement` 只换内容不换角色与元数据，按分支生效，最新胜出。tau P74 已有同一机制，本阶段只加模型可调用的工具 |
| pi compaction.md「Never cut at tool results」 | 拿：调用与结果成对。只替换内容、从不省略结果，`toolCallId` 与 toolCall 原样保留 |
| Claude API context editing（clear_tool_uses）、OpenCode dynamic context pruning | 拿：占位文本告诉模型被剪了、怎么取回；摘要由模型提供，不另发请求。不自动清理；对应关系存在会话日志里，不存进程内状态 |

## 接口

```ts
// packages/ext-compaction/src/context-tools.ts
// 三个数值选项须为 Number.isSafeInteger 且 ≥ 1，否则 RangeError；recallableTools 不是字符串数组则 TypeError
export interface ContextToolsOptions {
	maxRecallChars?: number;   // 一次 recall 最多返回的字符数，默认 8000，调用方的 maxChars 只能更小
	maxSummaryChars?: number;  // compact 摘要上限，默认 4000
	maxTargets?: number;       // 一次 prune/compact 的目标上限，默认 50
	recallableTools?: readonly string[]; // 宿主声明：这些工具未经本扩展处理的输出也可取回。默认空
}
export interface ContextTools { extension: Extension }
export function createContextTools(options?: ContextToolsOptions): ContextTools;
export const CONTEXT_EDIT_MARKER: string; // "[tau:context "，只是给人和模型看的前缀，不是归属判据
```

- `context_inspect {}`：当前分支上最近 50 条工具结果的 id、工具名、字符数、估算 token、状态（`visible` / `pruned` / `compacted` / `redacted` / `out_of_context`），外加整体用量。
- `context_prune { ids }`：每个目标换成 `[tau:context pruned] …` 占位，说明如何取回。
- `context_compact { ids, summary }`：第一个目标换成 `[tau:context compacted] <summary>`，其余指向第一个。
- `context_recall { id, offset?, maxChars? }`：返回原始工具结果文本（图片记为 `[image]`）的一段，截断时给出下一段 offset，不改上下文。offset 须为不超过全文长度的非负整数，maxChars 须为正整数，否则报错。长度按 UTF-16 码元计（同 `String#length` 与 inspect 的字符数）。分页不切开代理对：offset 落在对中间时从对开头起；截断点落在对中间时退到对前，若这一页只剩这一对则整对返回，比 maxChars 多 1 个码元。

## 归属：结构化出处记录

不新增条目类型，不留进程内状态。本扩展写的每条 `context_edit` 的 `replacement` 带 `tauContextTools: { kind: "pruned" | "compacted", targetId }`。一条编辑算本扩展的，当且仅当它在当前分支上、记录的 `targetId` 等于编辑自身的目标、`kind` 合法，且 `content` 是该 kind 的单个占位文本块。只匹配文本前缀不算：以 `CONTEXT_EDIT_MARKER` 开头的宿主脱敏（字符串或文本块）没有记录，按外来编辑处理；记录指向别的目标同样按外来处理。内核原样存 `replacement`，投影只读 `content`，记录不进模型上下文。重开或切换分支后从日志重新推出。

## 安全与宿主信任

- 只看当前分支：兄弟分支的 id 报「不在当前分支」，不泄露内容。
- 只碰工具结果：用户消息、助手消息与推理、系统提示、custom 消息、`details`、`nestedCalls` 都不可选、不可取回。
- 目标在分支上有任何外来编辑（宿主或其他扩展的删改、脱敏，含模仿占位的），prune、compact、recall 都拒绝，`recallableTools` 也不放行；外来编辑落在本扩展的编辑之后也一样。
- recall 只限本扩展处理过的条目，或 `recallableTools` 声明可信的工具的未编辑输出。普通压缩挤出上下文的条目也只在这两种情况下能取回。
- 注册本扩展即表示宿主信任模型重读它见过的工具输出；写入后才脱敏的宿主须用 `context_edit`，或不注册本扩展。
- 先校验全部目标，任一无效就整批报错、一条不写。

## 范围外

- 自动剪枝或阈值触发；原位恢复（recall 不写编辑）；剪助手或用户消息。
- CLI 与装配包的注册和界面；跨分支或跨会话检索。

## 验收

- [x] 真 Agent + 假通道：inspect → prune → recall，下一次请求里目标是占位，`toolCallId` 与 toolCall 成对
- [x] compact 用模型的摘要替换多个结果，原始条目在日志中不变
- [x] 重开（新 Agent 接同一 store）后编辑仍生效，recall 仍取回原文
- [x] 普通压缩挤出被剪条目后 recall 仍可取回，inspect 标为 `out_of_context`
- [x] 兄弟分支的 id 被拒，不泄露内容
- [x] 无效目标整批拒绝且不写；未管理且未声明可信的输出拒绝 recall；`recallableTools` 放行；无 agent 上下文报错
- [x] 以 `CONTEXT_EDIT_MARKER` 开头的宿主脱敏（字符串与文本块）、记录指向别的目标的编辑：prune、compact、recall 都拒绝，inspect 标 `redacted` 且不泄露原文；外来编辑覆盖本扩展的编辑后 recall 拒绝；日志里本扩展的每条编辑带指向自身目标的记录
- [x] 非法数值选项抛 RangeError，非法 `recallableTools` 抛 TypeError；非法 offset、maxChars 与越界 offset 报错；含 emoji 的输出分页不切开代理对
- [x] 默认不注册（压缩扩展不带这四个工具）
- [x] `npm run check` 通过。Windows 上按 `npm test` 的完整清单运行，并发上限 4。共 1773 项，1769 项通过、4 项跳过、0 项失败，包含真实 CLI 连接模拟服务的端到端测试。

## 风险与限制

- 同一批里并发的 prune/compact 校验读写入前的视图；编辑按写队列串行落地、最新胜出，原文不丢。
- 占位仍占少量 token，剪很短的输出不划算，由模型按 inspect 的字符数判断。
- recall 的结果本身进入上下文，靠 `maxRecallChars` 封顶，模型可再剪。
- 出处记录防误判，不防同进程内的恶意代码：照抄 `tauContextTools` 记录的编辑会被当成本扩展的，扩展与宿主同属受信代码。
- 记录依赖内核原样保存 `replacement` 的额外字段（未写入内核契约）。若内核将来规范化掉它，所有编辑按外来处理，recall 一律拒绝，失败方向安全。
- 分页只保证不切开代理对，不保证不切开字素簇（组合符、ZWJ 序列），不引入 `Intl.Segmenter`。

## 实施记录

- `context-tools.ts` 与 barrel 导出 `createContextTools`、`CONTEXT_EDIT_MARKER`、`ContextTools`、`ContextToolsOptions`。只用现有 API：`ctx.sessionManager`（`getBranch`、`buildContextEntries`）、`ctx.appendContextEdit`、本包的 `contextUsage`、内核的 `estimateTokens`。工具执行时写编辑，Agent 的写队列保证它在下一次请求前落地。
- 每次调用从日志重新扫描当前分支，工厂里没有可变状态，同一实例给多个 Agent 用不会串。
- 状态判定：`redacted` 优先于 `out_of_context`，再看本扩展最近一次编辑的种类，否则 `visible`。prune 跳过已是 `pruned` 的目标；compact 可覆盖 pruned 的目标。
- 出处记录写在 `context_edit` 自身上而不是伴随的 custom 条目：同一条目原子落地，没有「编辑已写、伴随条目还在队列里」的窗口。`ownKind` 把读到的记录当不可信数据逐项判断。
- 聚焦测试：`node --test --test-concurrency=1 packages/ext-compaction/test/context-tools.test.ts` 4/4 通过（真 `Agent` + `InMemorySessionStore` + 脚本化通道，每步检查模型实际收到的请求）。与 P85a、P86、P88 合跑结果见 P88 实施记录。
