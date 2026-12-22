# Phase 124：内核技术债与精修 规格书

> 状态：✅ 2026-12-22 完成。同日草拟，用户确认（「可以」）：开放问题都按推荐做。
> 对应 roadmap 阶段：Phase 124（技术债 #42、#50、#52、#53、#54、#60，以及 P122 后未登记的几件小事）

## 目标

内核里登记在册的债清零：出错时不丢事件、不吞异常，追踪的父子关系完整，两个贴着上限的地方（轻量循环体积、`extensions.ts` 行数）腾出余量。同时从头通读一遍内核，找出还没登记的问题。

用户 2026-12-22：「下一步打算继续优化内核，处理各种技术债，精益求精」。

## 参照

无。都是 tau 自己的实现问题。

## 一、已知的债

“核实”一列是 2026-12-22 对着 P122 之后的代码得出的。

| # | 现状 | 核实 | 改法 |
|---|---|---|---|
| 53 | 宿主传入的取消信号在解绑时抛错，这次运行不发 `agent_settled`，`prompt()` 抛出那个错 | **复现了**：扩展收到 0 次 `agent_settled` | `AbortHandle.unfollow` 逐个解绑，一个抛错不影响其余；`RunLifecycle.release` 保证状态复位和结算都执行。解绑错误交给错误接收器，不从 `prompt()` 抛出，因为运行本身已经正常结束 |
| 54 | 取消监听器抛的错被 `AbortHandle.abort` 吞掉 | 读代码确认（`abort.ts:85-91`） | `AbortHandle` 收一个可选的错误出口，`Agent` 接到注册表的错误接收器。轻量循环没有接收器，保持现状并在文档写明 |
| 50 | `input`、`before_agent_start` 的追踪成了根 span；嵌套调用在到达扩展点前失败时没有 span | 沿用 P86 的记录，实施时先写失败的测试 | 提问开始时就通知追踪，两个处理器挂到提问下面；嵌套调用的失败分支补一对开始和结束 |
| 42 | 内核的测试工程看不到别的包对事件表的声明合并，`provider-events.ts` 靠类型转换绕开 | 沿用 P77 的记录，原因未查清 | 先查原因，再去掉转换。查明是 TypeScript 的限制就写明原因并销案 |
| 60 | 交接失败时候选 Agent 收到的 `stale_extension` 文案是通用说法 | 沿用 P117 的记录 | 文案说明是交接没有完成、原来的 Agent 仍然有效 |
| 52 | 轻量循环 23,770 字节（上限 23,800），带固定工具 37,161 字节（上限 37,200） | 数字取自 P122 最终结果 | 分析产物里各模块占多少，去掉轻量循环用不到的部分。目标是两项各腾出至少 500 字节，然后把上限跟着调低 |

## 二、没登记过的小事

| 现状 | 改法 |
|---|---|
| `extensions.ts` 1258 行（上限 1300），`agent-core.ts` 953 行（上限 1000） | 按职责拆 `extensions.ts`：注册与装卸、事件派发、工具目录。公开导出不变。拆完把上限调回通用的 1000。`agent-core.ts` 只在拆得自然时动 |
| 宿主的 `tool_result` 事件，成功时 `isError` 不传 `extensions` 是 `undefined`，传了是 `false` | 统一成 `false`；事件里 `result` 的类型改成 `ToolResult & { isError: boolean }`，工具自己返回时仍可省略 |
| 一批工具都要求结束时，`append` 的 `final` 是 `true`，而 `inspectHistory().ended` 是 `false` | **不改**。“要求结束”没有记进消息，只看历史推不出来。文档已写明 |
| `docs/{zh,en}/internals/kernel.md` 里残留阶段号 | 改成写原因 |

## 三、通读内核

`packages/kernel/src` 约 1.3 万行，按四块各派一个没参与过实现的子代理读：运行与轮次、工具批次与取消、会话与投影、扩展注册表与追踪。只找三类：出错路径上的状态不一致，重复或多余的实现，注释与行为不符。每条都要给出能失败的测试或具体代码位置，由主代理核实后才算数。

- 不改公开接口的，本阶段修掉，记进实施记录。
- 要改公开接口或行为取舍的，列给用户定，不自行决定。

## 接口草案

公开接口只有一处变化：宿主事件 `tool_result` 里 `result.isError` 从可选变成必填（工具返回的 `ToolResult` 不变）。没发布，不留兼容层。

## 数据/格式

会话日志格式不变。

## 范围内

- 上面第一、二、三节。
- `scripts/check-structure.mjs` 和体积断言的上限随结果调低。

## 范围外

- 性能目标（用户定过“极端性能先不考虑”）。
- 可编辑上下文（P89–P91 的实验）。
- 协议、扩展包、命令行的债：排在 P125、P126。

## 验收清单

- [x] #53、#54、#50、`isError` 各有测试，并确认改前失败。
- [x] #42 去掉类型转换，或写明是哪条 TypeScript 限制。
- [x] 轻量循环两项体积各减少至少 500 字节，断言上限同步调低；做不到时写明每部分为什么必须留。
- [x] `extensions.ts` 不超过 1000 行，例外条目删除；公开导出清单前后一致。
- [x] 通读发现的每一条都有去处：修了、列给用户、或写明为什么不是问题。
- [x] QuickJS、小程序、浏览器的冒烟测试通过。
- [x] DoD 通用项（见 development.md）。

## 风险与开放问题

**要用户定的：** 取消信号解绑失败时，错误交给错误接收器、`prompt()` 正常结束（推荐），还是仍从 `prompt()` 抛出但补发 `agent_settled`？推荐前者：回答已经完整拿到，不该因为收尾的小故障让宿主当成提问失败。

**已知风险：** 拆 `extensions.ts` 动的是所有扩展都经过的地方。拆分单独提交，只移动代码，不混行为改动。

## 通读发现（2026-12-22，子代理报告，已逐条核实，去处见实施记录）

复现脚本在本机 `%TEMP%/p124/{turns,tools,session,ext}/`，不入库。“定”= 改变行为取舍，要用户定。

| 编号 | 问题 | 位置 | 改法 |
|---|---|---|---|
| R1 | 循环开始前扩展 `sendMessage` 的消息，在有异步 `message_end` 处理器时漏掉第一次请求，并插进工具调用和结果之间（两人各自发现） | `loop-ports.ts:126`、`message-delivery.ts:108-135` | `flushWrites` 先等 `parts.written()` |
| R2 | 宿主信号 `addEventListener` 抛错后 Agent 永远 `busy`（两人各自发现） | `run-lifecycle.ts:148-157` | 先 `follow` 成功再设 `current` |
| R3 | `clearQueue(take)` 的回调抛错，两队消息全丢 | `agent-core.ts:947-953` | 先跑完 `take` 再移除 |
| R4 | 扩展 `sendUserMessage` 在运行抛错收尾时无声丢失 | `loop-input.ts:131-137` | `not_running` 报给错误接收器 |
| R5 | 上一次提问的 `user_message` 事件漏到下一次 | `turn-loop.ts:56` | `commitBoundaryDrafts` 返回数组，删实例字段 |
| R6 | 嵌套调用记录在正常或抛错结束后不清，同编号的调用带上旧记录和旧用量（两人各自发现） | `turn-loop.ts:621` | `runLoop` 开头清 |
| R7 | 宿主 `submitPrompt`/`resumeTurn` 同步抛错，连带丢掉其余延后启动、盖掉原错误 | `run-lifecycle.ts:252`、`message-delivery.ts:108` | 逐个接错并报告；空闲 `sendMessage({triggerTurn})` 从抛出变报告（定） |
| R8 | 提问已开始、循环未跑时 `triggerTurn: true` 多叫一次 `resumeTurn` | `message-delivery.ts:93-113` | 占用时只写消息 |
| R9 | `steer()` 返回 `queued` 但这次提问不会再取：收尾窗口（改），输入被接管（定） | `loop-input.ts:150`、`turn-loop.ts:82,264` | 退出循环后 `running` 为假 |
| R10 | 提前退出后收尾又出错，`agent_settled` 不带错误 | `run-lifecycle.ts:222` | 记入 `failure` 再抛 |
| R11 | 移动叶子期间注册表失效，已移动却报失败 | `message-delivery.ts:148` | `land()` 接错并报告 |
| R12 | `agent_settled` 处理器没跑完又开始提问，延后启动的时机不对 | `run-lifecycle.ts:241` | `settling` 改计数；是否等第二次提问（定） |
| R13 | 连续三次截断结束时 `turn_end` 的 `continue` 静默丢掉 | `turn-loop.ts:523` | 报告 |
| R14 | 工具超时后默认 Agent 的 `ctx.signal` 不触发，轻量循环会 | `agent-core.ts:486` | `ctx.signal` 改为这次调用的信号（定） |
| R15 | 没有注册表时嵌套 `onUpdate` 抛错弄坏内层工具或成为未捕获异常 | `tool-scheduling.ts:133` | 包 try |
| R16 | 工具返回 JSON 表达不了的 `details`，整个运行抛错、整批无结果 | `loop-commit.ts:123` | 只让那个调用出错 |
| R17 | `ctx.executeTool()` 三种情况会拒绝，文档说不会；`tool_execution_end` 早于规范化 | `nested-calls.ts:214,245`、`tool-batch.ts:563-575` | 无条件规范化 |
| R18 | 超时工具自报的用量被丢 | `tool-batch.ts:555` | 保留（定） |
| R19 | 嵌套调用校验失败时追踪记成 `incomplete` | `tool-batch.ts:396-416` | 和 #50 一起 |
| R20 | 写入刷新期间 `getBranch()` 返回空数组 | `session-coordinator.ts:329-340` | 起点取快照的末项 |
| R21 | 中断的批次后面跟着压缩或分支摘要时不补结果 | `session-coordinator.ts:362` | 走 `buildContextEntries` |
| R22 | 自检和并发写入竞争，误报内核缺陷 | `session-coordinator.ts:282` | 放进写队列 |
| R23 | 首次装入失败、重试成功后，旧错误仍让下一次提问失败 | `session-coordinator.ts:91,157` | 不进 `writeFailure` |
| R24 | 连续几次后台写入失败只报第一个 | `session-coordinator.ts:142` | 其余交给错误接收器 |
| R25 | 会话名清空后旧名复活（改）；别的分支上起的名 `restoreSession` 看不到（定） | `session.ts:287,328` | `named ? name : metadata.name` |
| R26 | `combineUsage` 丢掉 `reasoning` | `messages.ts:256` | 照 pi 累加 |
| R27 | 卸载超时后资源永远不释放；卸载途中 `close()` 不等释放就报 closed | `extensions.ts:369-431` | 加 `unloading` 集合，`disposeAll` 一并释放 |
| R28 | 可选子扩展初始化失败后，它发的总线事件仍会送出 | `extension-scope.ts:211,332` | 延后项记来源，`flush` 时跳过失效的 |
| R29 | 工具被替换或扩展卸载后，旧工具登记的任务没有归属 | `extensions.ts:403` | `WeakMap` 记归属；已卸载的再登记抛 `stale_extension`（定） |
| R30 | 派发途中卸载扩展，它的处理器在释放后仍被调用 | `extensions.ts:544-563` | 因 `unload` 关闭的跳过（定） |
| R31 | 取消回调异步失败时，`unload`、`dispose` 没有报告 | `extension-tasks.ts:180,281`、`extensions.ts:397` | 交给错误接收器（事件名：定） |
| R32 | 交接失败时丢掉交接期间宿主挂上的动作 | `agent-binding.ts:119` | 快照移到 `flush` 之后 |
| R33 | 追踪：回复收完后关流出错，请求被记成 error | `tracing.ts:397` | 有 `final` 时不算错 |
| R34 | 追踪：子 Agent 的工具调用混进父 Agent | `extensions.ts:893-954` | 上报移到 `ToolBatchRunner`，和 R19、#50 一处解决 |

重复或到不了的：`notifyModelSelected` 手写了一遍 `dispatch`；期限校验重复；`extension-scope.ts:163` 的 `preparing` 没人用；`deepFreeze` 三份；`turn-loop.ts:548,556,561` 三处赋值、`:467-470` 与 `:341-345` 重复、`:249` 恒真；`CallTimeout` 两处（`tool-scheduling.ts:264-267,271`）。

注释不符：`agent.ts:25`、`turn-loop.ts:6,382,675`、`loop-contract.ts:69,142`、`message-delivery.ts:180`、`loop.ts:88`、`extension-events.ts:34`、`tools.ts:174`、`tool-scheduling.ts:26`、`testing.ts:4`、`session.ts:196,243`、`navigation.ts:17`、`agent-core.ts:169`；`extension-events.ts:171,293,294`、`extension-types.ts:328,475`；文档 `extensions/lifecycle.md:222`（交接报错还是旧文字）、`extensions/events.md`（`turn_start` 里取消时没有 `turn_end`）、`internals/architecture.md:115,162`。

### 拆 `extensions.ts` 的做法

事件派发整体移到 `extension-dispatch.ts` 的基类 `ExtensionDispatch`（字段 `errorSink`、`tracer`、`handlers`，`list`、`channelOf`、`handles`，`setTracer` 到文件末尾的全部 `run*`/`notify*`），`ExtensionRegistry` 继承它。先纯移动、单独提交，再改行为。`loop-entry.test.ts` 的禁止清单加上新文件。

## 实施记录（2026-12-22）

登记的六项债全部还清。通读发现的 34 条，不涉及行为取舍的都修了，各有改前失败的测试（`run-error-paths`、`tool-error-paths`、`session-error-paths`、`extension-error-paths` 四个测试文件）。

### 和草稿不同的地方

- **R21 只做了压缩那一半。** 中断的工具调用后面跟着分支摘要时仍然不补结果：补的结果会落在摘要后面，而协议适配层已经给没有结果的调用补过一条，两条重复会让请求被拒。加了测试固定这个行为。
- **#42 的原因不在工作区配置。** 内核有三个测试把事件声明合并到内部文件，别的包合并到包入口，TypeScript 各留一份，互相看不见。三个测试改成都走入口，`provider-events.ts` 的类型转换和自带的通道类型一起删掉。
- **公开类型多了三处变化**，草稿只写了 `isError`：`RegistryTracer` 加 `promptStart()`、`settled()` 多一个错误参数，`SessionCoordinatorOptions` 加可选的 `onWriteError`。前两处是 #50 需要的，后一处是 R24 需要的。
- **#52 靠合并重复代码完成**：输入处理、拒绝调用、自定义消息、进度转发、运行结束的通知原来各有两份以上，工具超时自己又实现了一遍跟随取消信号。体积 23,227 和 36,056 字节，少 543 和 1,105，上限调到 23,250 和 36,100。默认 `Agent` 基本不变（79,949 → 80,033），自选部件的最小组合从 51,316 涨到 52,922，因为出错路径的处理在它用到的公共部分里。

### 用户定的

这些会改变现有行为，先列给用户，2026-12-22 用户确认「按你建议来」。标“改”的六处已经改好，标“不改”的三处保持原样。表里的“现在”指改之前。

| 编号 | 现在 | 可以改成 | 建议 |
|---|---|---|---|
| R14 | 工具超时后，工具的第二个参数 `signal` 会触发，`ctx.signal` 不会；轻量循环两个都触发 | `ctx.signal` 也用这次调用的信号 | 改 |
| R18 | 工具超时后，它自己报的用量丢掉，会话总用量偏少 | 保留用量 | 改 |
| R30 | 事件派发到一半扩展被卸载，它的处理器在清理之后仍会被调用一次 | 跳过 | 改 |
| R31 | 卸载扩展时，任务的取消回调异步失败，没有任何报告 | 交给错误接收器（`extension_unload`） | 改 |
| R29 | 已卸载扩展的工具还在跑时登记后台任务，登记成功但没有归属 | 抛 `stale_extension` | 改 |
| R9 | `input` 处理器还在处理时 `steer()` 返回已排队，随后输入被接管，这条插话留到下一次提问 | 接管时引出一次运行，或拒绝插话 | 不改，文档说明 |
| R7 | 空闲时扩展 `sendMessage({ triggerTurn: true })`，宿主的 `resumeTurn` 抛错会从 `sendMessage` 抛出 | 改成上报 | 不改，调用方能直接看到 |
| R12 | `agent_settled` 处理器里又开始一次提问，延后的启动在外层收尾后就执行 | 再等里面那次提问结束 | 不改，很少见 |
| R25 | 在别的分支上起的会话名，`restoreSession` 读不到，`Agent` 读得到 | `restoreSession` 也看全部分支 | 改 |

实施时补充的几点：

- R29：同一个工具对象由两个扩展登记、先登记的那个被卸载时，任务归还在的那个，不报错。
- R30：只跳过被 `unload` 卸载的扩展。注册表关闭之后派发的事件照常到达处理器。
- R25：旧会话文件的兼容性测试（P69）原来断言读不到别的分支上的名字，按新行为改了期望。文件格式没有变。

### 验证

本机（Windows，Node 24）：

- `npm run check` 的各项全部通过（分开并行跑）。
- 整套测试 2,517 项：2,513 过，4 项跳过，0 失败。内核 734 项。
- `smoke:examples`（28 个入口）、`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`、`smoke:weapp`、`smoke:browser`、`smoke:browser:runtime`（用 Edge）、`smoke:site-playground`、`smoke:pack` 通过。
- `smoke:dialects` 没有凭据，全部跳过。没有向真实模型发请求。
- CI（提交 `4cf5ce5` 和 `76f07a2`）的 ci 和 pages 全部通过。
