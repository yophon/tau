# 草案：给模型调用的改上下文工具

> 状态：草案，未立项（2026-12-09 起草，以 main `f8fa376` 的代码为准）。
> 起因：用户「压缩就是一种修改上下文的工具」「两种都要，先按扩展的方式拆出去」——P67 的压缩器是第一种（宿主决定何时、怎么压）；本草案是第二种：**模型自己决定**总结、删掉或改写哪些上下文。用户：「3 那个工具开fork想下应该怎么做」。
> 立项时按 development.md 改写成 `phase-<N>-*.md`，下文「待用户确认」逐条拍板后再动码。

## 目标

模型在跑任务的过程中，能看到自己的上下文占了多少、哪几条最大，并且能把用过的大段工具输出换成一句摘要、把无关的往返整段拿掉、需要时再把原文找回来。改动全部落成会话日志里的追加条目（可审、可回退、`/tree` 能回到改之前），提示缓存的损失可控。宿主装上一个扩展包就有这个能力，不装就和现在一样；内核只为它开一个很小的机制口子。

## 参照（可选）

| 来源 | 读后结论 |
|---|---|
| FreeHand（本地 `../FreeHand`，`src/freehand/prompt.md`、`src/freehand/runtime/agent.py`、README「What stays in context」一行） | 上下文就是一份 `transcript.json`，模型用 bash 随意改；文件变了就采纳，API 拒收就退回上一份被接受的版本（`agent.py` 的 `rejects_transcript_edit`、`transcript.last_good.json`）。自动压缩缺省关，模型自己管。README 明说只在前沿模型上划算，弱模型还是传统 harness 好。**借鉴**：每轮一行计量让模型知道该不该清；自动压缩让位给模型。**不照搬**：整份文件重写——tau 有只追加的日志和 `context_edit`，用不着让模型手写消息 JSON。 |
| tau-freehand（`../tau-freehand/docs/design.md` §4、§5，`packages/core/src/transcript.ts`） | 在 tau 上复刻 FreeHand：经 `context` 钩子把整份 transcript 交出去，tau 的会话只当原始记录；要自己补齐工具调用配对（多余结果删、缺的补"没有结果"），要挡掉 tau 的压缩（P67 后不装压缩器即可）。**结论**：`context` 钩子能做，但改动不落日志、resume 后要靠它自己的文件；内核层面"改上下文"缺一个让扩展写 `context_edit` 的口子。 |
| lizhian/pi-context-freehand（GitHub README，2026-12-09 更新，3★，测过 pi 1.7.0） | **最接近的先例**。一个只给模型的工具 `context_freehand`：`inspect`（按时间列出可改条目，带 8 位 id、字数，30 条一页，提示最大的几条）、`shorten`（用模型写的文字替换某条，前缀注明可 recall 原文；保留 assistant 的 toolCall 块和签名的 thinking）、`drop`（省略某条，连带必须一起走的：assistant 工具轮带走紧随的 toolResult，user 带走整段往返；碰到当前轮、或会让对话以 assistant 开头/出现两个相邻同角色时拒绝）、`handoff`（本轮唯一调用，写一条 compaction 摘要）、`recall`（按 2,000 字一页读回任何条目原文，含已删、已压的）。**编辑在 tool 里只校验、给回执，到 `turn_end` 才以 `context_edit` / `compaction` 草稿落盘**；批量被中止就不落。每轮把计量行用 `context_edit` 挂到该轮最后一个 toolResult 上（不多插 user 消息、前缀稳定）。阈值自动压缩缺省关，溢出恢复和手动 `/compact` 保留。已知缺陷：改过的上下文被服务端拒收时不自动退回，靠 `/tree`。 |
| xiyanzhou/pi-freehand（GitHub README，7★） | pi 上的 FreeHand 模式：`transcript.jsonl`（只追加、可编辑）、`/freehand revert` 退回上一份被接受的版本、`autoCompaction: off\|overflow\|on`。印证"自动压缩分三档、缺省关阈值"。 |
| pi v1.7.0（`../pi`，`packages/coding-agent/docs/extensions.md` turn_end 一节、`src/core/extensions/types.ts:1000–1050`） | pi 的可操作边界（`turn_end`、`agent_before_settle`）允许扩展返回 `custom`、`custom_message`、**`context_edit`、`compaction`** 四种草稿，整份提议先校验再按序追加。上面两个 pi 扩展都靠这一点。**tau 的同名边界只收前两种**（`packages/kernel/src/extension-events.ts:109–120`，`agent.ts` 的 `commitBoundaryDrafts` 对其余类型报 `Unsupported boundary draft type`）。 |
| Anthropic API context editing（[docs](https://platform.claude.com/docs/en/build-with-claude/context-editing)、[公告](https://www.anthropic.com/news/context-management)） | `clear_tool_uses_20250919`：服务端在输入超过阈值（`trigger`）时清掉旧工具结果，保留最近 `keep` 个，至少清 `clear_at_least`；另有 `clear_thinking_20251015`。这是**宿主/服务端自动**清，不是模型决定，属于第一种（压缩器那一侧）。同时发布的 memory 工具让模型把要留的东西写到上下文外。公告称二者合用比基线好 39%、只用 context editing 好 29%（Anthropic 自测）。**借鉴**：清的首选对象是旧工具结果；清掉的东西要有地方找回（tau 的日志本身就是）。 |
| Claude Code、Codex | 没查到让模型主动改自己上下文的内置工具，不写。 |

## 接口草案

### 内核（唯一的机制改动）

`BoundaryDraft` 增加 `context_edit`（`packages/kernel/src/extension-events.ts:112`）：

```ts
export type BoundaryDraft =
	| { type: "custom"; customType: string; data?: JsonValue }
	| { type: "custom_message"; customType: string; content: string | (TextContent | ImageContent)[]; display?: boolean; details?: JsonValue }
	// 新增（pi ContextEditEntryDraft）：null = 从此不进上下文；有值 = 只换内容
	| { type: "context_edit"; targetId: string; replacement: { content: ContextEditableContent } | null };
```

`commitBoundaryDrafts`（`agent.ts` 约 1670）对 `context_edit` 草稿：
1. **结构校验**（机制层，任何扩展都受保护）：目标在当前分支的路径上；目标是 `message`（role 为 user / assistant / toolResult）或 `custom_message` 条目，不是 system、compaction、branch_summary；`replacement.content` 的形状和目标角色相符。
2. **配对校验**：把这一批草稿套到投影上预演一遍，若出现"有 toolResult 但前面没有对应 toolCall"的孤儿结果就整批拒收。理由：`transform.ts:64` 只给孤儿**调用**补合成结果，孤儿**结果**原样发出，各家接口都会 400。
3. 通过的按序 `session.appendContextEdit()` 后 `refresh()`（和 `turn-recovery.ts:50` 写失败尝试的省略同一条路），不通过的整批经 `reportError(event, …)` 报给扩展，不落盘。

不新增事件、不新增扩展 API：工具执行时 `ExtensionToolContext.sessionManager`（`extension-types.ts:262`，只读）已经能 `getBranch()`、`getEntry(id)`、`buildSessionProjection()`；`TurnEndEvent` 已带 `messageEntryId`、`toolResultEntryIds`、`outcome`。

`compaction` 草稿（pi 也允许）**本草案不加**，见「待用户确认」第 1 条。

### 新包 `@yophon/tau-ext-context`（纯 ES，进纯度门禁）

```ts
export interface ContextToolOptions {
	/** 每轮工具轮结束时把计量行挂到最后一个 toolResult 上（FreeHand 的 meter）。缺省 true。 */
	meter?: boolean;
	/** shorten 替换文字的上限（字符），缺省 20_000（pi-context-freehand）。 */
	maxReplacementChars?: number;
	/** recall 每页字符数，缺省 2_000。 */
	recallPageChars?: number;
}
/** 注册 `context` 工具（model-only）和 turn_end 处理器。 */
export function createContextToolExtension(options?: ContextToolOptions): Extension;
```

模型看到一个工具 `context`，参数 `{ action, id?, ids?, text?, offset?, archived? }`：

| action | 做什么 | 落成什么 |
|---|---|---|
| `inspect` | 列出当前上下文里可改的条目（时间序，`#序号 8位id 角色 字数 首行`，30 条一页，末尾提示最大的几条和当前用量）；`archived: true` 列出已被省略或压缩掉、但还能 recall 的 | 只读 |
| `shorten` | 把 `id` 的内容换成 `text`，前缀 `[shortened <id>; context recall <id> for the original]`；assistant 保留 toolCall 块、签名的 thinking 块原位不动，只换文字 | `context_edit`（有值） |
| `drop` | 把 `ids` 从上下文拿掉，按单元走：assistant 工具轮连带它的全部 toolResult；单独的 toolResult 只换成一行占位（`[dropped tool output of <name>; recall <id>]`）而不省略，保证配对；`custom` 可单独省略；**user 消息不允许 drop**（只能 shorten） | `context_edit`（null 或占位） |
| `recall` | 按页读回任何条目的原文（日志里永远在），第一页带回原图 | 只读 |
| `restore` | 撤销对 `id` 的改动：追加一条 `context_edit`，内容取日志里的原文（"最新的编辑生效"，投影规则见 `projection.ts:300–320`） | `context_edit`（原文） |

执行时只做校验并返回回执（"将把 #3 c3d4e5f6 从 42,800 字换成 380 字"），改动暂存在扩展里；`turn_end` 时若 `outcome === "completed"` 才作为草稿交给内核，中止或出错就丢弃（同 pi-context-freehand）。工具声明 `executionMode: "sequential"`（`tools.ts:128`），同一批多次调用按序暂存、一起提交。

## 数据/格式

不新增条目类型。落盘的只有 pi v3 格式里本来就有的 `context_edit`（`session.ts:64–69`），旧会话、gopan 服务器上存的条目、pi 的会话文件都不受影响；不装这个包的宿主读到这些条目时照常按投影规则生效。原文永远留在日志里，`recall` / `restore` / `/tree` 都靠它。

## 设计要点（逐条回答）

1. **操作**：第一版做 `inspect`、`shorten`、`drop`、`recall`、`restore`。不做：`pin`（不让压缩器动某条，要压缩器配合，压缩器现在没有这个接口）、`handoff`（模型自己写整段摘要替换前文，要 `compaction` 草稿，和压缩器重叠，见待确认 1）、改 system 提示、插入新消息。
2. **怎么指认**：不给每条消息加编号或 token 数——那样每次请求的每条消息都变长，而且编号一变前缀就全变，提示缓存全废。只在 `inspect` 的输出里给 8 位 id（tau 的条目 id 本来就是 8 位随机十六进制，`session.ts:178–190`，可直接用）和 `#序号`，加上每轮一行计量告诉模型总量。代价：模型要先 `inspect` 一次（多一轮），`inspect` 的输出本身也占上下文（模型可以随后 drop 它）。
3. **落在哪**：现有的 `context_edit` 条目和投影规则够用，内核只需让 `turn_end` / `agent_before_settle` 收 `context_edit` 草稿并做结构与配对校验（约几十行）。工具放**新包** `@yophon/tau-ext-context`，不放进 `ext-compaction`：后者是经 `AgentOptions.compactor` 注入的宿主策略，前者是经扩展注册表装的模型工具，机制不同、使用方也不同（FreeHand 式宿主只要工具不要压缩器）。
4. **安全边界**：不能动 system 消息、compaction / branch 摘要、当前轮的 assistant 和它的 toolResult、最近一条 user 消息（当前请求）；drop 按"工具轮 + 结果"成组走，user 只许 shorten——这样不会出现孤儿结果、开头是 assistant、两个相邻同角色（严格的接口会拒收，pi-context-freehand 的教训）。误改的恢复：`restore`、`recall`；整体回退用 `/tree` 回到改之前的条目（日志只追加，分支天然存在）。
5. **和压缩器的关系**：投影先按最新的 compaction 选出条目，再套 `context_edit`（`projection.ts:300–320`）；压缩器准备时用的就是投影（`ext-compaction/src/compaction.ts:530`），所以**模型的编辑不会被冲掉，而是以改过的样子进摘要**；被压进摘要的条目，其编辑也随之退出上下文，`recall` 仍能读原文。先后：编辑在 `turn_end` 落盘，压缩器的阈值检查在下一轮开始前，用的是编辑后的用量——模型清够了就不会触发压缩。装了本工具时建议宿主用 `createCompactor({ settings: { enabled: false } })`：关掉阈值压缩、保留溢出恢复和 `/compact`（`shouldCompact` 只看 `enabled`，`ext-compaction/src/compaction.ts:74–77`，不用新增任何开关）。
6. **成本**：改某一条会让它之后的缓存失效（同 pi-context-freehand 的说明）。减损：同一轮的编辑一起提交（一次失效）；工具描述里写明"挑大的、旧的改，攒着一起改"；计量行挂在本轮最后一个 toolResult 上（只动尾部，不插新消息）；`inspect` 不放进每轮。不做自动"每次只改尾部"之类的限制——那会让最有价值的清理（早期的大段输出）做不了。
7. **宿主怎么看到**：第一版靠工具本身——每次调用在 TUI、网页客户端里是一行工具调用，回执写清改了哪几条、省了多少；用量显示在下一次请求后自然变小。不加审批：只改本会话的上下文、可恢复，风险登记为 low；要管的用户可以用权限包的规则（`context` 工具名）设成 ask。CLI 的 `--export` / 会话树里 `context_edit` 条目怎么画，立项时再看是否要补。
8. **第一版最小范围与验收**：见下。

## 范围内

- 内核：`BoundaryDraft` 收 `context_edit`；`commitBoundaryDrafts` 的结构校验、配对预演、按序追加；对应单元测试（目标不在分支上、目标是 system、形状不符、会产生孤儿结果、混在 custom 草稿之间的顺序）。
- 新包 `@yophon/tau-ext-context`：`context` 工具五个动作、`turn_end` 提交、计量行；纯 ES，QuickJS 冒烟加一段。
- CLI：一个开关装上它（缺省关，见待确认 4），开的时候压缩器换成 `enabled: false`。
- 文档：architecture（扩展包、可操作边界的草稿类型）、扩展文档里 `turn_end` 草稿的说明、decisions 新增一条。

## 范围外（明确不做，防蔓延）

- `handoff` / `compaction` 草稿、`pin`、插入新消息、改 system 提示。
- 服务端拒收改过的上下文后自动退回（FreeHand 有、pi-context-freehand 没有）；第一版靠 `restore` 和 `/tree`。
- 子代理装这个工具；把 tau-freehand 改成用它（tau-freehand 的"上下文就是文件"是另一种范式）。
- 给每条消息加编号或 token 标注。
- TUI 专门的"上下文编辑"视图。

## 验收清单

- [ ] 内核单元测试：上面五类校验各一例；`turn_end` 中止时草稿不落盘；编辑后下一次请求体不含被省略的条目、被替换条目是新内容；resume 后投影一致。
- [ ] 新包单元测试：`inspect` 分页和最大条目提示；`shorten` 保留 toolCall 与签名 thinking；`drop` 成组（工具轮带结果）、拒绝当前轮和 user；`restore` 回到原文；`recall` 读回已省略条目及原图。
- [ ] 压缩器关阈值时：长会话不触发阈值压缩；人为制造溢出仍能压缩重跑；模型 shorten 过的条目以 shorten 后的文字进摘要。
- [ ] `smoke:quickjs`、`smoke:quickjs:legacy` 跑一段装了本扩展的会话。
- [ ] e2e（mock 模型）：读一个大文件 → 模型 `inspect` → `shorten` 那条 → 下一次请求体变小、会话 JSONL 里有 `context_edit`；`/tree` 回到编辑前，上下文复原。
- [ ] 真模型（每阶段收尾用的 DeepSeek）跑一个会产生大段输出的小任务，看它会不会主动清、清完任务是否照样完成。
- [ ] DoD 通用项（见 development.md）。

## 风险与开放问题

- **模型能力**：FreeHand README 明说弱模型上不划算；DeepSeek 这类模型会不会乱删、删完答不上来，要真模型试。缓解：缺省关、user 只能 shorten、随时 recall。
- **Anthropic 的 thinking 签名**：改了前面的条目后，某些 Claude 配置会拒收回放（pi-context-freehand README 的已知限制）。tau 的 Anthropic 扩展是否同样，立项时用 `smoke:dialects` 或真端点验证；拒收时第一版只能 `/tree`。
- **计量行的放法**：挂在 toolResult 上依赖 `context_edit` 能改当前轮的结果（内核校验要允许，工具层的"不碰当前轮"规则不适用于扩展自己的计量）。纯文字回复的轮次没有 toolResult，那一轮不挂（同 tau-freehand §5）。
- **配对预演的位置**：放内核（推荐，任何扩展都受保护）还是让 `transform.ts` 在发出前删掉孤儿结果（FreeHand、tau-freehand 的做法，但会改变现有会话的发送内容、可能掩盖别的 bug）。

## 待用户确认

1. **第一版要不要 `handoff`**（模型自己写一段摘要替换前面全部内容，落成 `compaction` 条目，内核再收 `compaction` 草稿）？推荐**不要**：`shorten` + `drop` 已能清掉大头，`handoff` 和压缩器功能重叠，还要处理 system 检查点和 `firstKeptEntryId: null`（tau 的 compaction 条目现在要求非空）。等第一版用一段时间看模型是不是总想要它。
2. **每轮计量行**要不要做进第一版？推荐**要**：FreeHand 的核心之一，没有它模型不知道什么时候该清。
3. **装了工具就关阈值压缩**（保留溢出恢复和 `/compact`）？推荐**是**，和 FreeHand、两个 pi 扩展一致。
4. **CLI 缺省开还是关**？推荐**缺省关**、用一个开关（如 `--context-tool` 或设置项）打开：FreeHand 自己说只在前沿模型上划算。
5. **内核改动**：`turn_end` / `agent_before_settle` 收 `context_edit` 草稿，并在内核做结构和配对校验？推荐**是**；替代方案是 `transform.ts` 发出前删孤儿结果（见风险最后一条）。
6. **包名** `@yophon/tau-ext-context`，和 `ext-compaction` 分开？推荐**是**。
7. **不加审批**（风险 low，要管的走权限包规则）？推荐**是**。
8. **服务端拒收后自动退回**放第二版？推荐**是**。
