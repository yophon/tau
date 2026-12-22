# Phase 122：照直觉写就对——接口清理 规格书

> 状态：✅ 已完成（2026-12-22）。2026-12-16 草拟，2026-12-21 用户确认（「p122按推荐来吧，开干」）：标“要确认”的五处都按推荐做。
> 对应 roadmap 阶段：Phase 122（技术债 #47、#67–#71、#75）

## 目标

P119 写文档、P120 复测、P121 实施时，查出一批“能编译、能跑、不报错，行为却和作者以为的不一样”的接口。文档现在如实写着这些坑和绕法。本阶段在发布之前把它们改掉：要么改成照直觉写就对，要么改成写错时当场报一个说得清的错。改完删掉文档里相应的提醒。

用户 2026-12-16：「发布不急，彻底改明白后再考虑发布和同步 gopan」。所以本阶段可以改公开接口的形状，不留兼容层（D115 起的规矩：没发布不留兼容层）。gopan 当天稍后同步到了 P121（gopan 提交 `2aa969c`），本阶段改了它用到的接口时，要再同步一次。

## 原则

1. **一次提问有一套固定的结局。** 宿主和扩展各用一种写法就能覆盖所有结局，不用按少见路径分情况。
2. **写错就早报。** 构造或加载时能发现的错误不留到第一次提问；报错文字说清是哪里错、该怎么改。
3. **同一件事只有一种形状。** 同类的参数、返回值、报错文字规则一致。
4. **不改的要有理由。** 照 pi 或 Claude Code 有意这样做的、改了得不偿失的，写明理由，文档照写。

## 一、一次提问的结局（#47、#67）

| # | 现状 | 改法 |
|---|---|---|
| 1 | `input` 处理器返回 `handled` 时，宿主只收到 `agent_end`，没有 `agent_settled`；扩展的 `agent_start`、`agent_end`、`agent_settled` 处理器都不运行 | 接管了输入的提问也发 `agent_settled`（`aborted: false`）。不变量：**`prompt()` 的迭代只要没有抛错，最后一个事件一定是 `agent_settled`，而且只有一个**。扩展这边，被接管的提问不算一次运行，不发 `agent_start`、`agent_end`，但发 `agent_settled`，扩展靠它做“每次提问一次”的收尾 |
| 2 | 模型通道在返回流之前同步抛错时，`prompt()` 直接抛出，没有 `agent_end`、`agent_settled`，用户消息已写入会话，重试扩展也看不到（#47） | **要确认 ①**。真实的通道（providers 包里的四种）只在读流时失败，网络错误、HTTP 错误都已经是出错的回复；同步抛错只来自写错的通道或 `scriptedTransport` 剧本用完（D115 有意让它响亮）。所以**保留“同步抛错从 `prompt()` 抛出”**，但抛出之前把运行收好：给扩展发 `agent_end`、`agent_settled`（带上这个错误），宿主那边照旧由迭代抛出。用户消息保留在会话里（它确实发出过），文档写明 |
| 3 | 读事件的循环提前退出（`break`）时，正在流出的半截回复不进对话，扩展收不到 `turn_end`、`agent_end`；`abort()` 则把它留成 `aborted` 回复 | 提前退出等同于 `abort()`：半截回复记成 `aborted`，扩展照常收到 `turn_end`、`agent_end`、`agent_settled`。宿主已经不读事件了，宿主那边不再发 |
| 4 | 回复流出了完整的工具调用后被取消，这条带工具调用的 `aborted` 回复留在对话里，没有对应的工具结果。内置通道转换格式时会丢掉 `error`、`aborted` 回复，自写通道和 `scriptedTransport` 会看到悬空的调用 | **要确认 ②**。把“不发给模型”的规则从各个通道挪进内核：内核组请求时就去掉 `error`、`aborted` 回复，所有通道看到的都一样。providers 包里四处过滤删掉。`scriptedTransport` 的“和真实通道的差别”一节随之删掉 |
| 5 | 失败的一轮可以借边界处理器追加一条自定义消息，绕过“上下文最后一条是失败回复时不重跑”的检查，把失败回复带进下一次请求 | 第 4 条做完后失败回复不会被发出，这个检查就只剩“防止原样重发同一个请求”的意义。检查改成看这一轮的请求内容和上一次是否完全相同，追加了消息就是不同的请求，允许重跑 |
| 6 | 一个扩展的 `input` 处理器抛错：宿主 `steer()` 遇到时只是那次调用被拒绝；另一个扩展运行中 `sendUserMessage()` 遇到时，异常留到稍后从 `prompt()` 抛出 | 排队输入（`steer()`、`followUp()`、扩展的 `sendUserMessage()`）的 `input` 处理器抛错，一律只拒绝那次排队，交给错误接收器，**不影响正在进行的提问**。只有 `prompt()` 自己的输入被处理器抛错时才从 `prompt()` 抛出 |
| 7 | `finishTurn` 的注释说“这一轮出错或被取消时忽略”，实际照样调用、只是忽略返回值；宿主的 `finishTurn` 返回结束时，扩展 `turn_end` 的 `continue: true` 被悄悄丢掉（#75） | 注释改成实际行为。宿主说结束就结束（宿主是最后的决定者），但被丢掉的 `continue` 报给错误接收器（`turn_end`，说明是宿主的 `finishTurn` 结束了这一轮），条目照常写入 |
| 8 | 不理会取消信号的通道：回复记成 `stop`，`agent_settled.aborted` 却是 `true` | **不改**。这两者说的是不同的事：回复确实完整地结束了，运行确实因为取消没有继续。文档写明 `aborted` 的含义是“运行因为取消而停下”，不是“最后一条回复被截断” |
| 9 | `agent.prompt()` 只调用不迭代，什么都不发生 | **不改**。这是异步生成器的语义，改成别的形状（返回对象再调 `.events()` 之类）代价大于收益。文档已写明 |

## 二、队列与续接（#68）

| # | 现状 | 改法 |
|---|---|---|
| 10 | 空闲时 `steer()`、`followUp()` 只把消息排进队列，不报错也不启动，下一次 `prompt()` 时才悄悄进入对话 | **要确认 ③**。空闲时调用以 `TauError("not_running")` 拒绝（新错误码），文字说明要开始一次提问用 `prompt()`。扩展的 `sendMessage` 不受影响（空闲时它本来就直接写入） |
| 11 | 取消后队列保留，下一次 `prompt()` 时悄悄进入对话 | **不改**。这是有意的契约（pi 同样），宿主用 `clearQueue()` 决定怎么处理，P121 起还能只取出用户的消息。第 10 条做完后，“空闲时排进去的”这一来源没有了，剩下的只有“运行中排的、运行被取消”这一种，文档讲清即可 |
| 12 | `clearSteeringQueue()`、`clearFollowUpQueue()` 不返回清掉的内容 | 返回清掉的消息数组，和 `clearQueue()` 一致 |
| 13 | `resume()` 不检查对话末尾，在空对话或已经回答完的对话上调用会发一次没有新内容的请求 | 和 `runLoop` 一致：最后一条非系统消息是正常结束的助手回复、且没有待配对的工具调用时，以 `TauError("invalid_state", "Nothing to resume …")` 拒绝；空对话同样拒绝 |
| 14 | `maxTurnsPerPrompt` 数的是轮次不是请求数，是构造选项 | **不改**。名字里已经是 turns；被扩展重跑的轮次不计数是有意的（重试不该吃掉轮次预算）。文档已写明 |
| 15 | 一次提问的用户消息和插话、后续消息在会话里没有区别，宿主要自己记条目 id 才能可靠地撤销（#75） | **要确认 ④**。`UserMessage` 加可选字段 `origin?: "prompt" \| "steer" \| "followUp" \| "extension"`，由内核在写入时填上，存进日志。通道转换格式时不发这个字段。`sessions.md` 的“撤销上一次提问”改成按 `origin === "prompt"` 找 |

## 三、会话存储（#69）

| # | 现状 | 改法 |
|---|---|---|
| 16 | 新会话在第一条消息之前起名，`JsonlSessionRepo` 还没建文件，进程退出名字就丢了 | 任何条目（包括 `session_info`）都会建文件。一条条目都没有的会话仍然不留文件（照 pi，避免空会话） |
| 17 | 自定义 `SessionStore` 必须自己从 `session_info` 条目维护元数据里的 `name`，否则 `setSessionName()` 成功但读不回来 | 会话名由内核从最新的 `session_info` 条目算出，不再依赖存储的元数据。`SessionStore` 的接口注释写明每个方法的调用时机（写入后读 `getEntries()`、`getMetadata()`，请求前读 `getPathToRoot()`）和“返回的条目对象应保持同一身份”的原因 |
| 18 | 没有 `session` 时把 `restoreSession()` 的消息当 `initialMessages` 传进去，下一次运行会再记一条系统消息 | `initialMessages` 开头的系统消息被忽略（内核每次自己生成）。文档写明 |
| 19 | 轻量循环补未配对的工具结果要手写六个字段的 `ToolResultMessage`；`inspectHistory` 不说上次是否结束 | `@yophon/tau-kernel/loop` 导出 `toolResultMessage(call, content, { isError? })`；`inspectHistory` 的结果加 `ended: boolean`（最后一条非系统消息是正常结束的回复、且没有待配对的调用） |
| 20 | `SessionMetadata.messageCount` 把系统消息和所有分支都算进去 | **不改**，类型注释写明它数的是什么 |

## 四、写错就早报（#70、#75）

| # | 现状 | 改法 |
|---|---|---|
| 21 | `InMemorySessionStore` 构造时不校验参数，错误到第一次装入会话才以 `TypeError` 出现 | 构造时校验，缺 `metadata` 或 `randomBytes` 抛 `invalid_options` |
| 22 | `hostContext` 成员重名到第一次 `prompt()` 才报 | 构造 `Agent` 时报 |
| 23 | `handover` 的回调返回了 Promise 时，报错 `Handover must build one agent on this registry` 不提原因；回调里先 `await` 再 `new Agent` 时构造抛 `busy`，成了未处理的拒绝 | 检测到回调返回 Promise 时报错直接说“回调必须同步构造 Agent，先 `await` 准备好再交接”，并且不留未处理的拒绝 |
| 24 | `registry.close()` 的期限参数不合法时，先把注册表置为失效再同步抛错，清理函数没跑 | 先校验参数再动注册表 |
| 25 | `runLoop` 不校验 `tools`：传别的函数得到 `TypeError: this.ports.tools.clearPending is not a function`，传 `null` 悄悄变成无工具 | 不是 `fixedTools()` 的返回值时抛 `invalid_options`，说明该用什么 |
| 26 | `createCodingTools` 只给 `background` 或 `powershell`、没给 `shell` 时，静默不注册任何工具 | 抛 `invalid_options`，说明它们需要 `shell` |
| 27 | `createRetry()` 忘了取 `.extension` 直接放进 `load([...])`，报错是 `undefined: factory is not a function` | `load()` 发现传入的是带 `extension` 成员的对象时，报错直接问“是不是要传 `x.extension`？” |
| 28 | `ExtensionRegistry.load` 允许顶层扩展同名且不警告，`unload(name)` 会把同名的一起卸掉 | 同名的第二个扩展加载失败（进 `loadErrors`，`strict` 下抛出），文字说明名字冲突 |
| 29 | `createAgent({ extensions })` 只检查有没有注册表，不检查是不是这个标准组合建的 | 传入的注册表不是这个标准组合 `load()` 出来的时候抛 `invalid_options` |
| 30 | `assembly.load(…, { strict: true })` 抛普通 `Error`，没有错误码，只管数组里直接写的扩展 | 抛 `TauError("invalid_extension")`，和内核一致；标准扩展同样适用 |
| 31 | 标准组合的 `permissions.policy` 要求完整的 `PermissionPolicy`，只写 `assess` 的策略类型不过，用子代理时在 `forChild` 处出错 | 接受 `ToolPolicy`，缺的成员用 `@yophon/tau-permissions` 已有的 `childPolicy()` 兜底 |
| 32 | 标准组合的 `permissions` 给函数时，`ask`、`allowVotesFrom` 在 `load()` 时就定下，只有 `policy` 运行中能换 | 去掉 `permissions` 的函数形式，只收对象；对象里的 `policy` 可以是函数（每次评估时读）。少一种写法，也就没有“哪些能换哪些不能”的问题 |
| 33 | 一个标准组合对同一个注册表只能建一个 Agent，第二次 `createAgent()` 抛 `busy`（`Registry already bound…`） | 报错文字指出要换会话用 `registry.handover(() => assembly.createAgent(…))` |
| 34 | `ShellErrorCode` 的 `shell_unavailable` 没有任何抛出点 | 删掉 |
| 35 | `invalid_state` 一个码两种含义：内核自身的缺陷，和 `runLoop()` 收到的坏历史 | 坏历史改用 `invalid_options`（`history` 是一个选项）。`invalid_state` 只表示内核或宿主违反了内核的状态约束 |
| 36 | `extension-tasks.ts` 里 `Task "…" was refused…` 这条文字从公开入口到不了 | 删掉到不了的分支（#60 的一部分） |
| 37 | `resolvePolicyAction("ci", "medium")` 返回 `"ask"`，实际效果是拒绝 | 返回实际效果 `"deny"`，`ci` 档位的拒绝文字照旧 |

## 五、扩展接口的手感（#71）

| # | 现状 | 改法 |
|---|---|---|
| 38 | `api.plugin(child, { optional: true })` 失败时返回的 Promise 仍然拒绝，父扩展 `await` 时不捕获会一起失败 | 可选的子扩展失败时兑现为 `undefined`，失败照常进 `loadErrors` |
| 39 | 空闲时的 `sendMessage` 绕过 `message_start`、`message_end`，运行中发的同一种消息却会经过 | 空闲写入也经过这两个事件，靠 `message_end` 过滤或改写消息的扩展不再漏掉 |
| 40 | 宿主看不到扩展改写后的工具参数：`tool_start`、`tool_result` 两个宿主事件里只有模型的原始参数 | 两个事件加 `input` 字段：工具实际执行时用的参数。`toolCall.arguments` 仍是模型的原始参数（回复是冻结的） |
| 41 | `promptSnippet` 定义了但全仓没有地方读；CLI 给五个工具写了它 | **要确认 ⑤**。照 pi，CLI 组系统提示词时把有 `promptSnippet` 的工具列成一行一个的“可用工具”说明。另一种是删掉这个字段。推荐前者：CLI 已经写了这些说明，pi 用它帮模型选工具 |
| 42 | `tool_search` 和 `codemode` 注册后默认不激活，不调 `agent.setActiveTools()` 就悄悄不生效 | 它们自己（搜索工具、执行代码的工具）注册时就激活；被它们管理的延迟加载工具仍然不激活 |
| 43 | `ext-resources` 的选项形状不一致：`includeDefaults` 是布尔值，`noSkills`、`noPrompts` 必须是函数，传 `true` 在加载时抛 `TypeError` | `noSkills`、`noPrompts` 也接受布尔值 |
| 44 | `compaction.compact(agent, { onEvent })` 的 `onEvent` 只收摘要请求的重试事件，收不到压缩结果 | 也收 `compaction_start`、`compaction_end`，和自动压缩时的事件一致 |
| 45 | `tool_call` 的拦截文字加前缀 `Tool call blocked: `、缺省 `blocked by extension`；`before_tool_execution` 原样用 `reason`、缺省 `Tool call blocked by extension`；一个 `reason` 可选、一个必填 | 统一：两者 `reason` 都可选，都原样使用，缺省都是 `Tool call blocked by extension` |
| 46 | `ctx.writer`、`ctx.tasks` 类型上可选，每处都要判空 | 事件处理器收到的 `ctx` 上这两个成员一定存在（处理器总是在注册表里运行），类型改成必有。工具的 `ctx` 在没有注册表时没有它们，那里仍是可选 |
| 47 | 工具上的 `risk` 由三个包各自用声明合并加上，只导入内核时写它是类型错误 | `risk` 写进内核的 `Tool` 类型（内核自己不读，只定义），三处声明合并删掉 |
| 48 | `scriptedTransport` 的回复函数里断言失败，被当成一次请求失败，测试照样通过；它表达不了 `stopReason: "length"` | 回复函数抛出的错误照原样从调用里抛出（要模拟失败用 `{ error }`）；回复可以写 `{ text, stopReason: "length" }` |
| 49 | 两个扩展注册同名命令时，先注册的也被改名成 `名字:1` | 先注册的保留原名，后来的改名为 `名字:1`，并报告一次 |
| 50 | `turn_end` 返回的 `entries` 整体替换前面处理器的草稿，忘了展开 `event.entries` 就丢掉别人的 | **不改**。照 pi 的 `BoundaryResult`，有意让后面的处理器能删改前面的草稿。文档已写明并给了写法 |
| 51 | `childAgents()` 建出的子 Agent 默认不带审批、压缩、重试 | **不改**。内核层的 `childAgents()` 只给机制；标准组合替子代理装好这些，文档已写明 |

## 六、模型协议的几处（#73 里和接口一致性相关的）

| # | 现状 | 改法 |
|---|---|---|
| 52 | 备用模型：HTTP 500 无论状态码还是文字都认不出切换原因，永远不切换；按文字判断时认不出 502、504，剧本里写 `HTTP 502` 不切换、真实的 502 响应却会切换 | 500、502、503、504 都按服务端故障处理，状态码和文字两条路认法一致 |
| 53 | 只写 `ECONNRESET` 的错误不重试，在备用模型那边却算网络类失败 | 重试和切换用同一张分类表 |

#73 里其余几条（OpenAI 两种协议不传 `isError`、密钥失效也换模型、`Retry-After` 超限时的原因第一次看不到、Anthropic 估算输入量、小程序适配器的迟到错误）不在本阶段。

## 范围外

- 技术债 #72（发布工程）、#74（CLI 行为）、#76（常驻服务的少见路径）、#73 的其余几条。
- 结构化输出（P123，另写规格书）。
- 发布 0.3.0、同步 gopan（用户：改明白之后再考虑）。

## 验收清单

- [x] 每个“改法”都有测试；修缺陷的测试先确认改之前失败
- [x] 第 1–7 条：一组测试覆盖结局的不变量（正常回答、出错、取消、提前退出、输入被接管、通道同步抛错、工具要求结束），每种情况下宿主最后一个事件是唯一的 `agent_settled`，扩展的收尾处理器都运行
- [x] 文档里关于这些坑的提醒和绕法删掉或改写，中英文同步；`docs/zh/reference/errors.md` 的错误码表更新（新增 `not_running`，删掉 `shell_unavailable`，`invalid_state` 的含义收窄）
- [x] `examples/` 里受影响的示例和样本输出更新，`npm run smoke:examples` 通过
- [x] 体积：默认 `Agent` 和轻量循环入口的体积变化写进实施记录
- [x] DoD 通用项（见 development.md）

## 要确认的五处（2026-12-21 用户：都按推荐）

1. **通道同步抛错仍从 `prompt()` 抛出**（第 2 条），只是先把运行收好。另一种是改成出错的回复（#47 原来的方向），但那会让 `scriptedTransport` 剧本用完时测试悄悄通过，和 D115 冲突。推荐保留抛出。
2. **不发给模型的回复由内核统一过滤**（第 4 条），四种通道里的过滤删掉。推荐。
3. **空闲时 `steer()`、`followUp()` 抛 `not_running`**（第 10 条）。推荐。另一种是空闲时 `followUp()` 直接开始一次提问，但那和 `prompt()` 重复。
4. **`UserMessage` 加 `origin` 字段**（第 15 条），会话日志里多一个字段。推荐。
5. **`promptSnippet` 让 CLI 照 pi 用起来**（第 41 条），会改变 CLI 发给模型的系统提示词。推荐；另一种是删掉这个字段。

## 风险

- 改动面大，涉及内核、标准组合、权限、providers、扩展包和 CLI。按主题分给几个子代理并行做，文件互不重叠；内核里会话、循环、扩展三块彼此有交叉，内核部分放给同一个子代理。
- 第 4 条改变了所有通道看到的请求内容：自写通道以前能看到出错和被取消的回复，以后看不到。文档的“自己写通道”部分要同步。
- 第 41 条改变 CLI 的系统提示词，会影响模型行为，但影响方向是给模型更多关于工具的说明（pi 一直这样做）。
- 内核文件行数接近上限（`extensions.ts` 1292/1300、`agent-core.ts` 983/1000），需要拆文件。

## 实施记录（2026-12-22 完成）

内核由主代理改，标准组合、权限、编码工具、providers（26、29–33、37、52、53）和扩展包（41–44）各交一个子代理在独立 worktree 里做，合并后处理剩下的 4、16、49 和各处调用方；中英文档分两份并行改。

### 做法里规格书没写明的

- **提前退出（第 3 条）**：读事件的一方离开时先发取消信号，再把驱动拉到结束，半截回复、工具的配对结果和扩展的收尾都走取消的老路（`abort.ts` 的 `abandonRun`）。不理会取消、仍不停出增量的驱动会被关闭，不会一直等。轻量循环同样。
- **抛错的运行（第 2 条）**：`agent_end`、`agent_settled` 加了 `error` 字段；没进过循环就抛错的（`prompt()` 自己的输入处理器抛错）不发。打开追踪时，这样的运行、轮次记成 `error`（原来是没有结束的 `incomplete`）。
- **重跑检查（第 5 条）**：失败回复仍在对话里、其余消息和上次请求完全相同才拒绝。重试扩展把失败回复移出上下文，是有意原样重发，照旧放行。
- **`tool_start` 的时机（第 40 条）**：要带最终参数，就得在 `tool_call` 改写和校验之后发；审批提示之前又要先看到调用。所以预检拆成两步，各进一次预检锁。在改写或校验处就被拒的调用，两个事件都没有 `input`。
- **`resume()`（第 13 条）**：失败或被取消的回复之后可以续接；有排队或暂存的消息也可以。`runLoop` 省略 `input` 时用同一个判断。
- **`scriptedTransport`（第 48 条）**：回复函数抛的错误打上内部标记，内核读流时认出来就原样抛出。原来用 `throw` 模拟失败的测试和示例改用 `{ error }`，它现在也收 `Error`。

### 和规格书不一致的地方

- **第 29 条**按“注册表里有没有本组合的标准扩展”检查，不按“是不是 `load()` 出来的”：CLI 和文档里都有自己建注册表、再放进 `first()`、`last()` 的用法，照字面做会弄坏它们。标准部分全关时任何注册表都接受。
- **第 33 条**是接住内核的 `busy` 再改写文字，标准组合看不到注册表是否正在交接。
- **第 35 条**多改了一处：模型的一条回复里重复使用同一个调用编号，原来也是 `invalid_state`，它既不是坏历史也不是内核缺陷，改用已有的 `invalid_response`。
- **第 42 条**：`tool_search`、`codemode` 的扩展包注册即激活，CLI 里仍默认不开（`optIn()` 包一层），否则所有用户的每次请求都会多两个工具。
- **第 44 条**：压缩包里没有 `compaction_start`、`compaction_end` 这两个事件，实际是 `compaction`、`compaction_failed`，和自动压缩时一致。
- **第 41 条**：段名用 `Tool summaries:`，只列写了 `promptSnippet` 的工具；`--system-prompt` 或 `SYSTEM.md` 替换整个提示词时不加。`bash` 原来没写，补上。
- **第 49 条**的报告放在 `registry.warnings`，和 flag 重名一致。
- **第 52、53 条**：502、504 的切换原因从 `network` 变成 `overloaded`，和 500、503 一致；520、524、529 也归这一类。以 `HTTP NNN` 开头的文字按状态码判断。

### 牵连的改动

- CLI 审计原来靠 `Tool call blocked:` 前缀认出“钩子拦下的调用”，前缀没了，改成既不是权限扩展的文字、也不是内核自己的文字就归钩子。
- 子代理：`send_message` 发给还没开始运行、或恰好在结束的子代理时，消息留着，下一次运行开始时送达；运行刚结束又没有别的指示，就作为下一条指令。原来靠空闲时也能排队。
- REPL、TUI 里插话时运行恰好结束，会显示没发出去；TUI 同时把它从排队列表里拿掉。
- 分出几个文件（`kernel-events.ts`、`agent-context.ts`、`script-faults.ts`），`extensions.ts`、`agent-core.ts` 仍在行数上限内。

### 体积

esbuild 压缩后的 ESM，括号内是 gzip，字节：

| 入口 | 之前 | 之后 |
|---|---|---|
| 默认 `Agent` | 77,189（23,842） | 79,949（24,815） |
| `Agent` 加扩展注册表 | 107,381（32,610） | 110,752（33,843） |
| `runLoop` | 22,707（7,769） | 23,770（8,200） |
| `runLoop` 加 `fixedTools` | 35,455（11,518） | 37,161（12,131） |

轻量循环的体积断言上限从 22,750/35,500 调到 23,800/37,200，原因写在 `loop-entry.test.ts`。

### 同步 gopan 时要看的

- `createAssembly({ permissions })` 不再收函数；`createAgent({ extensions })` 只收带标准扩展的注册表。
- `steer()`、`followUp()` 空闲时会拒绝；提前退出事件循环会取消运行。
- 自写的模型通道收不到失败和被取消的回复；备用模型的 `on: ["network"]` 不再覆盖 502、504。

### 验证

本机（Windows，Node 24.18.1）：

- `npm run check` 全部通过：744 个文件的格式与静态检查，31 个工程的类型检查，纯度，结构（339 个源文件），文档链接 2,539 个、代码片段 358 个、双语 60 页结构一致，依赖钉死，shrinkwrap。
- `npm test` 的全部测试分组跑（电脑同时在跑别的任务，整套一起跑会大量超时）：内核和示例 735 项，命令行包 782 项，其余各包 879 项，没有失败的断言。有 4 个用例在满载时超时，单独重跑通过。
- 内核新增的 38 条结局和早报错测试拿到改之前的提交上跑，32 条不过；其余 6 条防回归，改前改后都过。
- `smoke:examples`（27 个入口）、`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:weapp`、`smoke:pack` 通过。
- 全程没有向真实模型发请求。

CI（提交 `d22fd6b`）：三个 gate（Ubuntu 上 Node 22、24，Windows 上 Node 22）、smoke、dialects 全部通过，网站部署成功。
