# tau 内核导读

[项目首页](../README.zh-CN.md) · [架构参考](architecture.md) · [设计决策](decisions.md) · [内核源码](../packages/kernel/src/)

假设你在终端里问 tau：“读一下 `package.json` 和 `README.md`，看看文档里的启动命令还能不能用。”模型决定先读两个文件，再根据结果回答。两个读取谁先完成？中途说“只看 Windows”会发生什么？关掉终端后，下一次请求怎么接上之前的对话？

这些问题分别涉及工具调度、消息队列和会话日志。沿着这次请求走一遍，就能看清 `@yophon/tau-kernel` 的职责，以及接入一个新宿主时需要提供什么。

## 从应用到内核

```mermaid
flowchart TD
    CLI["tau CLI"] --> A["tau-assembly"]
    App["嵌入 tau 的应用"] --> A
    App --> K["tau-kernel · Agent"]
    A -->|创建并配置| K
    A -->|按顺序注册| E["扩展 · 压缩、权限、重试"]
    K -->|生命周期事件| E
    K -->|ChatTransport| M["模型通道 · tau-providers 或自定义实现"]
    K -->|Tool.execute| T["工具 · tau-tools 或自定义工具"]
    K -->|SessionRecorder| S["会话日志 · 内存或宿主提供的存储"]
    M --> P["Platform · 网络、解码、随机数、等待"]
    T --> H["宿主提供的文件系统、Shell 等能力"]
```

在 [CLI 工作区](../packages/cli/src/workspace.ts) 里，宿主选择模型、读取配置、准备可用工具和权限策略。[装配包](../packages/assembly/src/index.ts) 把这些选项组合起来。内核拿到的是模型信息、一个能流式返回回复的函数，以及本次运行可用的工具和扩展。

如果只做一个对话窗口，可以直接构造 `Agent`，传入 `model` 和 `transport`。没有注册文件工具时，模型无法通过这些工具读取工作区。要在浏览器里编辑文件，可以像[浏览器示例](../examples/browser/src/app.ts)那样传入文件系统，只开放需要的工具。

## 一次提问经过哪些步骤

[agent.ts](../packages/kernel/src/agent.ts) 构造时选择标准循环。[AgentCore](../packages/kernel/src/agent-core.ts) 的 `prompt()` 在运行槽内调用驱动的 `prompt()`。标准驱动见 [turn-loop.ts](../packages/kernel/src/turn-loop.ts) 的 `prompt()`、`runLoop()` 和 `runTurns()`。更换驱动不会改变运行槽、取消和结算的归属。

| 概念 | 边界 | 在这个例子中 |
| --- | --- | --- |
| Prompt | 宿主提交一次输入，直到相关运行全部结束 | “检查文档里的启动命令” |
| Run | 从 `agent_start` 到 `agent_end` 的一次连续运行 | 读取文件、对比内容、给出结论 |
| Turn | 一次模型请求及其触发的整批工具调用 | 第一轮提出两个读取请求，第二轮根据结果回答 |

一次 Prompt 通常包含一个 Run。若 `agent_end` 处理器又排入消息，或 `agent_before_settle` 补充上下文并请求继续，同一个 Prompt 还能启动下一次 Run。若配置了 `maxTurnsPerPrompt`，这些 Run 共用轮次预算。

```mermaid
sequenceDiagram
    participant U as 宿主
    participant A as Agent
    participant L as 会话日志
    participant M as 模型通道
    participant T as 读取工具
    U->>A: prompt("检查启动命令")
    A->>L: 记录提示词、工具声明和用户消息
    A->>M: 第 1 轮，发送当前上下文
    M-->>A: 请求依次读取 package.json 和 README.md
    A->>L: 记录含两次工具调用的助手消息
    A->>T: 逐个预检，允许时并行执行
    T-->>A: README.md 先完成
    T-->>A: package.json 后完成
    A->>L: 依次记录 package.json、README.md 的结果
    A->>M: 第 2 轮，发送含两份结果的上下文
    M-->>A: 流式回答并发出 response_end
    A->>L: 记录最终回复
    A-->>U: agent_end，随后 agent_settled
```

### 第一轮如何准备请求

1. `input` 处理器可以改写或接管输入。`before_agent_start` 可以改系统提示词、注入消息。Agent 记录本次使用的提示词和工具声明。
2. `turn_start` 给压缩等扩展一个处理上下文的机会。Agent 提交本轮待处理的消息，固定本轮可用工具的快照，并等待排队的日志写入完成。
3. Agent 从当前分支的消息构造请求。`context` 处理器可调整本次要发送的内容，`prepare_request` 可选择本次使用的模型和通道。
4. [turn-stream.ts](../packages/kernel/src/turn-stream.ts) 把文本增量等事件交给宿主。收到 `response_end` 就关闭迭代器，保留最终消息。`message_end` 处理器处理完后，Agent 将消息记入日志。

宿主通过 `for await` 消费 `AgentEvent`，例如用 `text_delta` 刷新聊天窗口。扩展通过 `api.on(...)` 订阅生命周期事件，例如用 `turn_end` 检查本轮结果。两套接口的用途和事件集合各不相同。

### 两个工具谁先执行

[tool-batch.ts](../packages/kernel/src/tool-batch.ts) 把一批调用分成三个步骤，名额、超时和进度中继在 [tool-scheduling.ts](../packages/kernel/src/tool-scheduling.ts)。

| 步骤 | 顺序 | 原因 |
| --- | --- | --- |
| 预检 | 按模型声明的顺序逐个检查 | 扩展可以改写、拒绝或要求审批，审批对话框应逐个出现 |
| 执行 | 允许并发时可以同时读两个文件 | 进度按实际到达顺序显示。全局串行或任一工具要求串行时，整批串行执行 |
| 提交 | 按模型声明的顺序记录结果 | 即使 README 先读完，下一轮仍按原顺序看到两份结果 |

本轮使用请求发出前的工具快照。执行期间新注册的工具，从下一次请求开始生效。如果输出上限截断了带工具调用的回复，内核会为这些调用记录错误结果，避免执行可能不完整的参数。

扩展的失败不改变工具做过的事（P92）。`tool_execution_*` 处理器和进度回调抛错只报告，调用结果照旧。`tool_result` 处理器抛错时，模型看到的是“工具已运行、输出处理失败已隐去、不必为看输出重复调用”的错误结果，不会看到未经处理的输出或异常文字，也不会重跑工具。

其他只用来观察的事件同理：`agent_start`、`turn_start`、`turn_end`、`agent_end`、`agent_settled` 等处理器抛错只报告，运行照常。宿主用 `registry.setErrorSink(sink)` 接收这些诊断；没装时记在 `registry.unhandledErrors`（最近 100 条）。装不装接收器不改变运行的走向。要处理器的返回值才能往下走的事件（`input`、`before_agent_start`、`context`、`prepare_request`、`message_end`）抛错时从 `prompt()` 抛出。完整的分类见[架构参考](architecture.md)的“错误隔离”。

宿主可以通过 `AgentOptions.toolScheduling` 设置限制。默认保持原有并行行为。

| 选项 | 作用 |
|---|---|
| `maxConcurrency` | 设置一批顶层工具能同时运行的数量。嵌套调用无需排队等待父调用释放名额 |
| `resourceKey` | 根据工具名和预检后的参数返回资源键。同批同键的调用依次执行，返回 `undefined` 表示无需互斥 |
| `timeoutMs` | 借助 `Platform.sleep` 给每次执行设置时限。超时后通知工具取消，等它退出才释放资源 |
| `maxPendingUpdates` | 限制尚未读取的工具进度条数。积压时丢弃旧进度，保留最终结果。同一调用的 `tool_execution_update` 处理器也改为逐条运行，排队超出上限时合并掉最旧的进度 |

### 宿主何时可以停止监听

用 `prompt()` 或 `resume()` 逐条读取事件时，提前退出迭代会结束本次运行。若工具批次已经开始，内核会取消尚未执行的工具，等待运行中的工具退出，按调用顺序写完结果，再释放 Agent。工具需要响应取消信号，尤其是执行时间较长的工具。

窗口关闭后仍要继续运行时，用 `startPrompt()` 或 `startResume()`。两者立即启动并返回 `AgentRun`。调用 `subscribe(listener)` 接收后续事件，调用返回的函数停止监听。宿主可以单独调用 `abort()` 取消本次运行，等待 `done` 确认收尾。监听器同步抛错或返回被拒绝的 Promise 时会被移除，其他监听器继续接收事件。运行不等待监听器。`done` 等已返回的 Promise 全部落定，再报告运行错误或第一个监听器错误。永不落定的异步监听器会让 `done` 一直等待。

### 中途插话和追加任务

| 操作 | 下一步 |
| --- | --- |
| `agent.steer("只看 Windows")` | 在下一次检查插话队列时取出。若工具正在执行，会先完成当前批次 |
| `agent.followUp("再看看测试命令")` | 等当前任务本来要停下时再取出，继续请求模型 |
| `agent.abort()` | 通知正在运行的操作取消，未提交的排队消息保留在原队列 |
| `agent.clearQueue()` | 同时取回并清空两队，宿主可把尚未发送的文字放回编辑器 |

只想撤掉一种消息，可以用 `clearSteeringQueue()` 或 `clearFollowUpQueue()`。插话与后续消息的区别也会影响自动续写。CLI 开启续写后，如果纯文本回答被截断，已有插话会优先送给模型，普通的后续任务则等续写结束再处理。

## 模型下次能看到什么

[session.ts](../packages/kernel/src/session.ts) 负责记录会话条目，[projection.ts](../packages/kernel/src/projection.ts) 根据当前分支、压缩记录和上下文编辑重建消息。这个过程叫**投影**。`agent.messages` 给出当前投影，扩展还可以在请求发出前调整本次上下文。

```text
A 用户提问
└─ B 助手请求读取两个文件
   └─ C、D 两份工具结果
      ├─ E 针对所有平台的回答
      └─ F 用户补充“只看 Windows”
         └─ G 针对 Windows 的回答  ← 当前节点
```

当前节点在 G 时，投影沿 A、B、C、D、F、G 这条路径生成。E 仍保存在另一条分支上。压缩也能改变模型看到的内容，同时保留原有条目。普通追加可以增量更新投影，切换分支、压缩或编辑上下文时会重新构建。

直接创建的 Agent 默认使用内存日志。跨进程恢复需要宿主提供持久存储，例如 [tau-sessions](../packages/sessions/src/) 的 `JsonlSessionRepo`。终端关闭后仍可继续执行，则依赖 [CLI 常驻服务](protocol.md) 持有运行中的会话。保存历史和维持运行是两项独立能力。

进程可能在工具改完文件后、结果写入前退出。重新打开会话只读取日志。下次提问或续跑前，内核检查当前分支最后一批工具调用，只给缺失的结果标记“执行状态未知”。恢复过程不会自动执行这些调用。需要重试时，先核对实际文件或外部服务的状态。

## 装配与重载

| 入口 | 适用场景 |
| --- | --- |
| `@yophon/tau-kernel` | 默认 Agent，包含标准循环、日志和工具执行 |
| `@yophon/tau-kernel/loop`、`/loop/tools` | 轻量循环。宿主自己保存消息，`runLoop` 跑一次问答或一段工具循环，`fixedTools` 提供一组固定工具。产物里没有 AgentCore、会话日志和扩展注册表 |
| `@yophon/tau-kernel/testing` | 测试用。`scriptedTransport` 是按剧本回复的模型通道，不需要密钥就能驱动 `Agent` 和 `runLoop` |
| `@yophon/tau-kernel/compose` | `new AgentCore(options, { loop })` 默认用标准会话日志并禁用工具。`session`、`tools` 可分别指定 |
| `@yophon/tau-kernel/standard` | 单独选用标准循环或批量工具执行器 |
| `@yophon/tau-assembly` | 排列扩展依赖，接入权限、压缩、重试和子任务 |

[装配计划](../packages/assembly/src/plan.ts) 先验证依赖和顺序，再建立候选注册表。扩展内部用 `api.plugin` 组织子项。注册表忙时立即返回错误，宿主串行追加。每组准备完成后发布，必需子项失败会撤销整组。资源清理交给 `api.onDispose`，宿主可等待 `unload(name)` 或 `dispose()`。

自定义工具执行器返回 `runsTools: true` 时，需带上 compose 的 `createNestedCalls`。内置 `batchToolExecution` 已提供。无工具组合可裁掉嵌套调用、批次和调度器。参见 [P110 体积实测与 pi 对照](specs/phase-110-embedding.md)。

**一个注册表同时服务一个 Agent。** 并行会话各自装配。顺序切换时，宿主调用 `registry.handover(build)`，暂停旧写入、等旧日志排空，再同步构造新 Agent。运行中或直接绑定第二个 Agent 会报 `busy`。构造失败恢复旧绑定。

| 插件要做的事 | 入口与保证 |
| --- | --- |
| 写会话、调整模型或工具 | 在处理器里取 `ctx.writer`。交接后，旧写入端和工厂捕获的宿主动作报 `stale_extension`，新事件使用新上下文 |
| 查看模型能用的工具 | `ctx.declaredTools()` 给出声明，不包含执行函数 |
| 跟踪后台任务 | 先用 `ctx.tasks.register(label, cancel)` 登记，结束时调用一次 `finish()`。取消后丢弃结果，正常完成仍须用原写入端 |
| 关闭实例 | `registry.close()` 停止新写入、请求取消、等待任务完成、逆序释放。超时或清理失败返回 `degraded`，排空超时会列出未完成任务并跳过释放 |

自定义循环可以在 `LoopFactory.capabilities` 声明事件、工具和两类输入。宿主把相同声明传给装配计划，`PlanEntry.driver` 列出插件需求，`needs` 指定提供者和共享服务键。必需项缺失会阻止装配，可选项跳过并给出原因。两边用的是同一个类型 `LoopCapabilities`，从 compose 入口导出。只有声明了的成员才算数：驱动没有声明某项能力，或宿主没有传声明时，计划层对这一项放行，条目照常加载。要让计划层拒绝，驱动得显式声明 `false`，或给出不含该事件的 `events` 列表。驱动收到冻结的钩子集合。明确不支持的输入在入队前被拒绝，禁用工具时显式传入工具也会报错。

**消息归属。** 历史按只读快照使用。标准循环和 `nextRequest()` 各自创建请求列表。有上下文处理器时，它们依次编辑同一份副本。没有处理器时，只有深度冻结的普通数据可以复用，传输层要编辑这些消息需先复制。流式 `message_update` 是实时预览，只读且不宜留存。

子任务继承祖先守卫，最终参数在校验后固定。普通扩展可以要求询问，只有宿主指定的 `allowVotesFrom` 可以放宽风险询问，显式拒绝和强制询问依旧生效。

CLI 仅在空闲时重载。准备失败保留旧注册表、工作区和补全。切换时先交接独占资源，成功后回收旧作用域。详见 [重载边界](specs/phase-99-idle-reload.md)。

### 替换会话日志

只想把条目存到别处的宿主，传 `AgentOptions.session` 就够了：一个包着自己 `SessionStore` 的 `SessionRecorder`，日志本身仍是标准实现。要换掉日志本身，在 compose 入口传 `session` 工厂，返回一个 `AgentLog`。

必需成员只有三个，足够跑提问、回复、工具结果和取消。

| 必需成员 | 语义 |
| --- | --- |
| `messages` | 模型可见的对话，只读。`record` 兑现后包含那条消息 |
| `record(message, onRecorded?)` | 按调用顺序写入一条消息，消息已存好并进入 `messages` 后兑现为条目 id。`onRecorded` 可以不调，内核把兑现的 `record()` 当作已写入。只有消息已存好、`record()` 仍可能拒绝时才需要调它，免得同一条排队输入被再交一次 |
| `flushWrites()` | 等所有写入落地。交给 `background` 的写入失败在这里抛出 |

其余 11 个成员可选。成员缺席时，依赖它的入口抛出或拒绝 `TauError("unsupported")`，消息里写明缺的成员名，不会静默丢掉写入。个别入口不报错，表里单独写出。

| 可选成员 | 缺席时 |
| --- | --- |
| `background(write)`，接管一次没人等的写入 | 空闲或导航期间的 `api.sendMessage`、`api.appendEntry`、`api.setLabel` 抛 `unsupported`。运行中的 `sendMessage` 走队列，不受影响 |
| `appendEntry(draft)`，写非消息条目 | `setSessionName`、`setLabel`、`appendUsage`、`api.appendEntry`、自定义循环的 `appendCustom` 抛出或拒绝 `unsupported`。`ctx.appendUsage` 不出现在上下文里 |
| `sessionManager()`、`entryIdOf(message)` | `Agent.sessionManager()`、`setLabel`、`api.setLabel` 抛出或拒绝 `unsupported`，`ctx.sessionManager` 不出现。`api.getSessionName()` 和 `Agent.entryIdOf()` 返回 `undefined` |
| `sessionUsage` | `Agent.getSessionUsage()` 抛 `unsupported` |
| `appendCompaction`、`appendContextEdit` | `Agent` 上的同名方法拒绝 `unsupported`。`ctx` 上对应成员不出现，扩展按能力可选自行降级 |
| `moveLeaf(plan, signal)`、`activePath` | `Agent.moveLeaf()` 拒绝 `unsupported`，不占用运行槽。日志不回调 `onBranchLoaded` 时不从转录恢复工具，沿用宿主给的工具 |
| `assertTranscriptMatchesLog()` | `verifyTranscript` 缺省为关。显式传 `true` 时构造 Agent 即抛 `unsupported` |
| `recoverInterruptedBatch()` | 不报错。内核按 `messages` 找出最后一批缺结果的工具调用，用 `record` 补上同样的「执行状态未知」错误结果。`messages` 可能隐藏某条结果时，应自己实现这个成员 |

还有一处不报错。日志缺 `appendEntry` 或 `background` 时，`setModel` 和 `setThinkingLevel` 照常生效，只是不写 `model_change`、`thinking_level_change` 条目。这两条是日志给自己恢复用的记录，只存消息的宿主也要能切模型。

标准日志 `createSessionLog` 实现全部成员，默认 `Agent` 的行为和事件顺序不变。[最小日志测试](../packages/kernel/test/p113-session-log.test.ts)用三个成员跑通带工具的问答、取消和中断后续接。

### 插件间调用

提供者和消费者从同一契约模块导入 `createServiceKey<T>(name)` 创建的键。名称用于诊断，匹配看键对象。提供者在 setup 中调用 `api.provide(key, value)`。同一注册表只有一个提供者，整组发布后才可查，失败和卸载时撤销。

消费者每次使用前调用 `api.service(key)`，宿主用 `registry.service(key)`。返回 `undefined` 表示当前没有提供者。必须依赖特定扩展时，用 `requires` 声明提供者的安装名，并在工厂里检查实际所需的服务。单独卸载时先卸载依赖者。服务值可以是普通函数，已取出的值不会被内核自动改写或撤销。

例如 [停止子任务](../packages/ext-subagents/src/index.ts) 由模型工具和用户命令共同使用，只有服务缺席或未命中才查后台命令。任务进度仍用广播。已知来源的文件系统、模型和存储直接传入即可。详见 [P101](specs/phase-101-scoped-services.md)。

## 可选上下文扩展

### 让模型自己整理上下文

[上下文工具](../packages/ext-compaction/src/context-tools.ts)是 `@yophon/tau-ext-compaction` 的可选扩展，默认不注册。宿主把 `createContextTools().extension` 加入注册表后，模型多出四个工具。`context_inspect` 列出当前分支最近的工具结果及其大小和状态，`context_prune` 把用完的结果换成占位文本，`context_compact` 用模型自己写的摘要替换一组结果，`context_recall` 按段取回原文。

这些修改都写成 `context_edit` 条目，原始日志不变，重开会话后仍生效，只作用于当前分支。占位文本只给模型看，归属由替换内容里的结构化记录判断。宿主或其他扩展编辑过的结果不能再剪或取回，没经它处理过的结果默认也不能取回，宿主可用 `recallableTools` 放行可信的工具。`maxRecallChars`、`maxSummaryChars` 和 `maxTargets` 限制单次用量。注册它就意味着允许模型重读它见过的工具输出。P89 之后它仍可单独使用，只管工具输出，适合只想剪掉旧结果的宿主。

### 让模型改写整段工作历史

[可编辑工作上下文](../packages/ext-compaction/src/editable-context.ts)（P89）同样默认关闭，装配包和 CLI 都不注册。`createEditableContext()` 返回 `extension` 和 `store`。注册后每次请求发送一份工作副本，代替日志投影。模型可以删除、缩写、重排这份副本，会话日志照常追加，系统提示词和工具声明仍由宿主决定。它独占上下文，不要和 `createCompaction()` 或上下文工具一起注册。每个 Agent 用一个实例，状态按会话 id 保存在实例里。

文件宿主给出 `path`，系统提示词会附上文件位置和格式说明，模型用已有的文件工具改它。下面的例子跑在 Node 上，`path` 要是绝对路径，每个会话一个。

```ts
import { join } from "node:path";
import { Agent, defaultPlatform, ExtensionRegistry } from "@yophon/tau-kernel";
import { createEditableContext } from "@yophon/tau-ext-compaction";
import { NodeFileSystem } from "@yophon/tau-host-node";
import { createOpenAICompatTransport } from "@yophon/tau-providers";
import { createEditTool, createReadTool, createWriteTool } from "@yophon/tau-tools";

const platform = defaultPlatform();
const fs = new NodeFileSystem(process.cwd());
const editable = createEditableContext({ fs, path: join(process.cwd(), ".tau", "s1", "transcript.json") });
const agent = new Agent({
	model: { id: "my-model", contextWindow: 128_000 },
	transport: createOpenAICompatTransport(
		{ baseUrl: "https://api.example.com/v1", apiKey: process.env.API_KEY, model: "my-model" },
		platform,
	),
	platform,
	tools: [createReadTool(fs), createWriteTool(fs), createEditTool(fs)],
	extensions: await ExtensionRegistry.load([editable.extension]),
});
for await (const event of agent.prompt("整理工作区")) if (event.type === "text_delta") process.stdout.write(event.delta);
```

不给 `path` 和 `store` 时副本留在内存里，模型拿不到编辑说明，只有宿主能改。宿主在两次运行之间读写 `editable.store`，下一次请求生效。

```ts
import { createEditableContext, serializeItems } from "@yophon/tau-ext-compaction";

const editable = createEditableContext();
// 用 editable.extension 构造 agent 后
const id = agent.sessionManager().getSessionId();
const { items } = JSON.parse((await editable.store.read(id)) ?? '{"items":[]}');
await editable.store.write(id, serializeItems(items.slice(-20)));
```

数据库或浏览器存储可以实现 `EditableContextStore` 传入 `store`。文件存储在副本旁边写一份 `.checkpoint.json`，按会话树上的锚点增量记录副本、上次接受的副本和待定编辑，正常追加时每个条目大约只存一次（P90），宿主应限制模型的文件工具只能访问工作副本，不能访问检查点。示例里的文件工具没有做路径隔离，适用于可信环境。需要分开放置时，可用 `createFileStore(fs, path, checkpointPath)` 指定受保护的位置。

| 时机 | 发生什么 |
| --- | --- |
| 每次请求前（`context`） | 追加日志里的新消息，采纳编辑并把编辑之后的新消息接在后面，修补工具配对，预览超大工具输出，必要时按预算摘要，写回副本 |
| 轮次结束（`turn_end`） | 采纳轮内的编辑。工具轮在副本里最后一个工具结果后加用量行 |
| 收到正常回复 | 这次请求用到的编辑转为已接受 |
| 服务拒绝待定编辑 | HTTP 400、413、422 且不是溢出时，恢复上次接受的副本，保留编辑之后的消息，省掉失败回复后重跑一次 |
| 上下文溢出 | 对工作副本兜底摘要后重跑一次 |
| 网络失败、可重试错误或中止 | 副本不变，交给重试扩展或宿主 |

编辑无法解析时保留原副本、重写文件，并以 `[tau]` 开头的说明告诉模型原因。系统消息和失败的回复不进副本。

**分支与检查点（P90）。** 切到另一条分支或切回原分支时，副本从该分支最近的已存祖先恢复，接上它之后日志里新增的消息，待定编辑和上次接受的副本一并恢复，别的分支的消息不会混进来。切换时会覆盖工作文件中尚未采纳的编辑。每条记录带锚点处投影的哈希，宿主改写或压缩了副本里已有的消息后，相关记录作废，投影优先。从未保存过的分叉点（例如轮次中间的某个工具结果）从更早的已存记录接着重放日志，找不到有效记录时从当前分支重建。P89 的检查点照常读入。

**限制与信任。** 只接受 user、assistant、toolResult、custom 四种角色，拒绝 system 角色和声明提示词或工具的字段，同一条回复里重复的工具调用 id 报错，跨轮可以复用。模型的编辑和日志进副本的消息都只按已知字段重建，工具结果的 `details`、`usage`、`nestedCalls` 和自定义消息的 `details` 只留在日志里，不会传给模型。模型仍然可以写出从未发生过的回复或工具结果，只在宿主愿意让模型改写对话时启用。副本可能含用户数据，路径要和其他会话、执行日志、宿主配置分开。

**用量与预算。** `meter` 默认开启，用量行给出轮次、上下文估算、累计 token、费用和耗时。上下文估算按副本加当前系统消息计算，累计 token 和费用按会话分支计算，模型删掉的历史照样计入。`budget` 默认 `{}`，只在已知窗口快用完或服务报告溢出时摘要副本里较旧的部分。摘要只取工作副本，不读日志，模型删掉的内容不会回来。最新一条用户消息总是原样保留。先摘要它之前的部分，单次请求的工具循环太长时，它之后已完成的较旧循环再摘成第二条摘要（P91），最新一个循环和每对工具调用、结果都不拆开。中途摘要和编辑一样算待定，被拒时恢复。用户消息本身就超出窗口时不截断，溢出照常交给宿主。`reserveTokens`、`keepRecentTokens` 沿用 pi 的默认值并按窗口缩小，`thresholdTokens` 打开常规滚动摘要，`summarize` 换成宿主的摘要函数，`false` 关闭兜底。默认摘要经 Agent 的通道发出，一次请求装不下较旧部分时按顺序分块，发出多次摘要请求，每次的用量都记为 `editable_summary`。单个条目一次请求也装不下时摘要失败，不会悄悄丢掉内容。

**超大工具输出（P91）。** 超过阈值的纯文本工具结果在副本里换成头尾预览，原文可从会话日志取回。预览写明条目 id，模型调用 `read_tool_result` 按 `offset` 分页读取。阈值取 `results.thresholdTokens`，否则取已知窗口的 1/20 且至少 1000 token，两者都没有时不预览。每页最多 `maxPageChars`（默认 8000）字符。每次调用都按当前分支的投影查找，只能读本来就会被预览、投影里未经改动的结果，宿主或上下文工具改过的、别的分支和别的会话的都读不到。模型改过的条目不会被换回日志原文。切换模型或调整阈值后，原预览对应的结果若低于新阈值，分页工具将拒绝读取。`results: false` 关闭预览和分页工具，`budget: false` 还会关闭兜底摘要。

## 失败时谁决定重试

| 模型通道的结果 | 内核行为 |
| --- | --- |
| 收到正常的 `response_end` | 以最终消息为准，清理流时的错误不会覆盖回复 |
| 迭代抛错或流结束却没有最终消息 | 将失败记录为助手消息，`turn_end.failure` 提供错误信息 |
| 最终消息标明 `error` | 本轮以失败结束，跳过工具调用。仅由消息报告的错误没有额外的 `failure` |
| 最终消息标明 `aborted` | 保留排队输入，结束运行，即使外部信号未触发也会报告 `agent_settled.aborted` |

[重试扩展](../packages/ext-retry/src/control.ts) 根据通道抛出的错误判断是否退避、重试或切换备用模型。[压缩扩展](../packages/ext-compaction/src/) 可以处理上下文溢出。扩展要重新执行失败的一轮，需要先处理上下文中的失败回复，再通过 `turn_end` 请求继续。获准重跑的尝试不额外占用轮次预算。

要验证这些边界，可以运行[失败与取消测试](../packages/kernel/test/p78a.test.ts)和[请求路由测试](../packages/kernel/test/p76.test.ts)。

```bash
node --test packages/kernel/test/p78a.test.ts packages/kernel/test/p76.test.ts
```

## 追踪一次提问

追踪默认关闭。宿主用 `createTracer({ sink })` 创建追踪器，在构造 Agent 之前调用 `registry.setTracer(tracer)` 挂到扩展注册表上。不装扩展的 Agent 也可以传入 `ExtensionRegistry.load([])` 来挂追踪器。之后每次提问、运行、轮次、模型请求、工具调用（包括嵌套调用）和扩展处理器调用都生成一个 span，结束后交给 sink。

span 带 traceId、父 span、耗时和结局，结局分为 `ok`、`error`、`cancelled` 和 `incomplete`。属性只放模型名、工具名、轮次和用量这类低基数值，不含提示词、参数、结果、凭据或错误消息，错误只留 code 或名称。sink 抛错或返回被拒绝的 Promise 不影响 Agent。提前退出时，父 span 收尾仍开着的子 span，`tracer.close()` 收尾全部。

一个追踪器只服务一个注册表和一个 Agent，子 Agent 不会链到父工具。压缩摘要和 `nextRequest()` 这类循环外的请求不自动追踪，宿主可以用 `tracer.request()` 包装通道。`input` 和 `before_agent_start` 处理器早于提问 span，会成为根 span。[追踪测试](../packages/kernel/test/p86.test.ts)展示了完整的层次。

## 如何选择接入方式

内核包有三种入口。先看对话由谁保存，再看要不要换内核的部件。

| 入口 | 适合谁 | 得到什么，没有什么 | 压缩体积 |
| --- | --- | --- | ---: |
| 轻量循环 `@yophon/tau-kernel/loop` | 已经有消息存储的宿主，例如自己的数据库或业务后端，只想让 tau 跑一次问答或一段工具循环 | 与默认 Agent 相同的轮次循环和事件。没有会话日志、扩展、审批、嵌套调用、动态工具集、插话和后续消息队列 | 22,721（带固定工具 35,467） |
| 默认 `Agent` `@yophon/tau-kernel` | 让 tau 管理会话的宿主，例如对话窗口、编码助手、要装扩展的应用 | 会话日志与分支、扩展、工具调度、消息队列、中断恢复 | 74,387 |
| 高级入口 `@yophon/tau-kernel/compose`、`/standard` | 要替换循环驱动、会话日志或工具执行器的宿主 | 自选部件，没选的不进打包产物。驱动是受信任的宿主代码，组合要自己测试 | 46,706 起（自定义循环、无工具） |

体积是 2026-12-15 用 esbuild 打成 neutral ESM、ES2020、minify 后的字节数，gzip 9 后依次为 7,785、22,942、14,511 字节。量法见 [`kernel-size.mjs`](../scripts/review/kernel-size.mjs)。

**轻量循环怎么用。** 每次调用 `runLoop` 都由宿主传入历史、模型和通道。省略 `input` 表示续接一段还没回答的历史。历史里有缺结果的工具调用时，`runLoop` 拒绝运行，也不自动补。宿主先用 `inspectHistory()` 找出这些调用，核对外部状态后补录结果，再续接。

每条消息在发布事件和启动工具之前交给 `append(message, { final })`，回调拒绝则运行在此停止。`final` 为真表示这条消息落盘后，本次运行不会再请求模型。宿主把它和消息写进同一事务，重启后读到 `final` 就知道这次运行已经结束。`final` 说的是这段历史，不是运行怎么结束的：整批工具都要求结束时，即使运行同时被取消，最后一条结果仍是 final。其余情况下最后一条消息不是 final，这段历史可以续接，例如撞到轮次上限、写入被拒，或批次被取消后留下的是中止错误结果。

带工具时从 `@yophon/tau-kernel/loop/tools` 引入 `fixedTools()`，它接受一组固定的、直接暴露给模型的工具。不传工具时，模型发来的调用会得到配对的错误结果。外部副作用的幂等键和回执查询由宿主负责。内核只保证按顺序提交、检测未配对的调用、拒绝盲目续接。[入口测试](../packages/kernel/test/p114-loop-entry.test.ts)和 [SQLite 宿主夹具](../test-fixtures/p112/host.ts)展示了完整用法。

选定默认 `Agent` 之后，再看从哪里起步。

| 需求 | 起点 | 宿主负责 |
| --- | --- | --- |
| 自己控制模型、工具与事件 | [`new Agent()`](../README.zh-CN.md#嵌入内核) | 提供 `model`、`transport`，按需注册工具与扩展 |
| 复用 CLI 的组合规则 | [`createAssembly()`](../packages/assembly/src/index.ts) | 选择启用的能力，传入宿主工具、会话存储、权限策略和交互方式 |
| 扩展已有 CLI | [扩展示例](../examples/extensions/guard.ts) | 注册工具或订阅事件，由 CLI 管理生命周期 |
| 接入编辑器或独立客户端 | [RPC 与 ACP](rpc.md) · [会话协议](protocol.md) | 处理交互、审批和事件显示 |

`createAssembly()` 默认启用压缩、模型事件、树导航和重试。`assembly.load([...])` 把压缩放在前面、重试放在最后。`assembly.createAgent(...)` 为父子 Agent 共享预检锁，子 Agent 有各自的压缩和重试状态。配置权限策略时，子 Agent 的权限按其模式进一步收窄。[装配测试](../packages/assembly/test/assembly.test.ts) 展示了完整和精简两种配置。

**接入前先决定工具权限。** 裸内核没有默认审批策略，装配包也需要宿主显式提供 `permissions`。若允许写文件或执行命令，应先配置[权限策略](permissions.md)和审批交互。CLI 的默认 `supervised` 模式由 CLI 配置。

## 源码地图

以下按职责分组，每个文件只计一次。以 [`0f1878d`](https://github.com/yophon/tau/commit/0f1878d) 为准，`packages/kernel/src` 共 26 个 TypeScript 文件、7,266 行，包含注释和空行。公开入口导出 216 个名字（含类型），内核定义 24 个事件，运行时依赖数为零。

| 模块 | 行数 | 职责 | 文件 |
| --- | ---: | --- | --- |
| 执行与调度 | 2,106 | 运行循环、流式响应、排队与中止 | [`agent.ts`](../packages/kernel/src/agent.ts)、[`agent-internals.ts`](../packages/kernel/src/agent-internals.ts)、[`turn-stream.ts`](../packages/kernel/src/turn-stream.ts)、[`pending-queue.ts`](../packages/kernel/src/pending-queue.ts)、[`abort.ts`](../packages/kernel/src/abort.ts) |
| 扩展系统 | 1,548 | 注册处理器、派发事件、合并处理结果 | [`extensions.ts`](../packages/kernel/src/extensions.ts)、[`extension-events.ts`](../packages/kernel/src/extension-events.ts)、[`extension-types.ts`](../packages/kernel/src/extension-types.ts) |
| 工具执行 | 1,318 | 工具快照、串行预检、并发执行、嵌套调用 | [`tool-batch.ts`](../packages/kernel/src/tool-batch.ts)、[`tool-state.ts`](../packages/kernel/src/tool-state.ts)、[`nested-calls.ts`](../packages/kernel/src/nested-calls.ts)、[`tools.ts`](../packages/kernel/src/tools.ts) |
| 会话与上下文 | 1,141 | 记录消息、重建分支、移动当前节点 | [`messages.ts`](../packages/kernel/src/messages.ts)、[`session.ts`](../packages/kernel/src/session.ts)、[`projection.ts`](../packages/kernel/src/projection.ts)、[`navigation.ts`](../packages/kernel/src/navigation.ts) |
| 平台和能力接口 | 375 | 定义宿主、模型通道、文件系统和 Shell 接口 | [`platform.ts`](../packages/kernel/src/platform.ts)、[`transport.ts`](../packages/kernel/src/transport.ts)、[`capabilities.ts`](../packages/kernel/src/capabilities.ts) |
| 通用功能与公开接口 | 778 | 错误、编解码、标识符、流解析、用量估算和导出 | [`errors.ts`](../packages/kernel/src/errors.ts)、[`base64.ts`](../packages/kernel/src/base64.ts)、[`utf8.ts`](../packages/kernel/src/utf8.ts)、[`uuid.ts`](../packages/kernel/src/uuid.ts)、[`sse.ts`](../packages/kernel/src/sse.ts)、[`token-estimate.ts`](../packages/kernel/src/token-estimate.ts)、[`index.ts`](../packages/kernel/src/index.ts) |

表中数字没有随后续阶段更新。P88 把 `agent.ts` 从 2,053 行减到 921 行（2026-12-12 实测）：从中拆出 [`run-lifecycle.ts`](../packages/kernel/src/run-lifecycle.ts)（运行句柄与收尾）、[`turn-loop.ts`](../packages/kernel/src/turn-loop.ts)（提问、运行与轮次）和 [`session-coordinator.ts`](../packages/kernel/src/session-coordinator.ts)（日志写入与投影），从 `tool-batch.ts` 拆出 [`tool-scheduling.ts`](../packages/kernel/src/tool-scheduling.ts)。P86 在扩展系统旁新增 [`tracing.ts`](../packages/kernel/src/tracing.ts)，P93 新增内部的 [`extension-scope.ts`](../packages/kernel/src/extension-scope.ts)（每个扩展 setup 的撤销记录与事件总线）。 P94 将 Agent 主体、输入与提交分别移入 [agent-core.ts](../packages/kernel/src/agent-core.ts)、[loop-input.ts](../packages/kernel/src/loop-input.ts) 和 [loop-commit.ts](../packages/kernel/src/loop-commit.ts)。[单次问答夹具](../test-fixtures/p94/mini.ts) 用于验证驱动可以静态替换。P113 新增 [agent-log.ts](../packages/kernel/src/agent-log.ts)，放内核面对不完整会话日志时的处理；会话日志的契约 `AgentLog` 在 [agent-parts.ts](../packages/kernel/src/agent-parts.ts)。[`navigation.ts`](../packages/kernel/src/navigation.ts) 只剩类型，移动叶子的实现在 `session-coordinator.ts`。P114 新增轻量循环的两个入口文件 [loop.ts](../packages/kernel/src/loop.ts) 和 [loop-tools.ts](../packages/kernel/src/loop-tools.ts)。2026-12-15 `packages/kernel/src` 共 50 个 TypeScript 文件。

上表之后新增、正文其他位置没有点到名的文件：[`compose.ts`](../packages/kernel/src/compose.ts) 和 [`standard.ts`](../packages/kernel/src/standard.ts)（自选部件和标准部件两个子入口）、[`loop-contract.ts`](../packages/kernel/src/loop-contract.ts) 和 [`loop-ports.ts`](../packages/kernel/src/loop-ports.ts)（驱动的契约，以及把 Agent 的部件包成驱动端口）、[`batch-tools.ts`](../packages/kernel/src/batch-tools.ts)、[`no-tools.ts`](../packages/kernel/src/no-tools.ts) 和 [`tool-outcome.ts`](../packages/kernel/src/tool-outcome.ts)（标准工具执行器、无工具执行器、工具结果的形状）、[`agent-binding.ts`](../packages/kernel/src/agent-binding.ts) 和 [`extension-tasks.ts`](../packages/kernel/src/extension-tasks.ts)（注册表与 Agent 的绑定和交接、扩展登记的后台任务）、[`services.ts`](../packages/kernel/src/services.ts)（类型化服务键）、[`message-copy.ts`](../packages/kernel/src/message-copy.ts)（消息的复制与冻结）。各文件的职责见[架构参考](architecture.md)的代码地图。

平台接口的核心是 `fetch`、`createUtf8Decoder` 和 `randomBytes`。可选的 `sleep` 支持可中断的等待。Node.js 和现代浏览器可以使用 `defaultPlatform()`，其他环境可参考[微信小程序](../packages/host-weapp/src/)与 [React Native](../packages/host-rn/src/) 适配器。`npm run check:purity` 用于检查内核和可移植包对宿主 API 的依赖。

继续阅读 [架构参考](architecture.md) 可以查找各包的实现位置、事件顺序和术语。设计取舍记录在[决策文档](decisions.md)，后续计划见[路线图](roadmap.md)。
