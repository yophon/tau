# Phase 73：子代理和对话外请求整个搬出内核 规格书

> 状态：已完成（2026-12-10），已提交 `26a19ad`，push 后 CI 全绿。已确认（2026-12-10）：用户对 P73–P75 三份规格书回「同意」，三个设计选择按推荐定了（`completeText` 最终进 `@yophon/tau-providers`，P74 落实；纯 token 估算留内核当纯 ES 工具；P75 新增通用钩子 `before_tool_execution`）。用户原则：「内核不牵扯什么安全机制，完全由外部负责；子代理也是；压缩当然也是」「内核要保持纯净，就不该有什么安全、压缩、子代理的概念」。本阶段推翻 D72 的一半：P72 留在内核的"派生子 Agent"（`spawnAgent`，含"权限只能更严"的缺省）和"旁路请求"（`sideRequest`）都不再是内核接口。约束不变：不删任何能力，`/btw`、子代理（前台、后台、并行、链式、worktree、send_message、恢复）、会话标题、`/handoff` 都照原样能用。
> 对应 roadmap 阶段：Phase 73。精简内核第四轮的第一步，之后是 P74（压缩完全外置）、P75（权限和审批搬出内核）。

## 目标

做完以后内核里没有"子代理""旁路提问""对话外文本请求"这三个概念，只多三样中性的读写接口：

1. **读"下一次请求会怎么发"**：`agent.nextRequest()` 给出通道和请求参数（过 `context` 钩子、去掉隐藏工具声明后的消息，加模型、思考档位、`before_provider_headers` 的请求头和 provider 回调）。谁拿去发、发什么、怎么读流，内核不管。
2. **写一条用量条目**：`agent.appendUsage(...)`，按宿主计价补 cost 后经写队列写入。现在外部没有任何公开办法写 `usage` 条目（`appendEntry` 只写 custom 条目，`appendMessage` 只写消息），所以必须加这一个。
3. **读当前的模型信息和通道**：`agent.modelInfo`、`agent.transport` 两个只读 getter（`setModel` 之后读到新的）。

具体做法全在外面：
- `/btw`：CLI 的 `aside.ts` 用 `nextRequest()` 拿前缀和通道，自己发、自己读流、自己经 `appendUsage` 记 `side_question` 用量。
- 子代理：ext-subagents 自己 `new Agent(...)`。子 Agent 用什么 transport、模型、工具、UI、权限、审批，由宿主在创建 ext-subagents 时给的 `createAgent` 工厂决定；ext-subagents 导出原内核 `spawnAgent` 的那套推导（`childAgentOptions`），宿主直接用或自己改。"继承什么、权限怎么给、审批要不要标记、父钩子要不要转发"都是宿主和 ext-subagents 的事。
- 会话标题、`/handoff`：CLI 改用 `completeOver(agent.transport)`（行为和原来的 `agent.completeText` 一样：不重试、不记录）。`completion.ts` 本身在 P74 随压缩一起搬走（见"和之前说法不一样的地方"）。

## 参照（可选）

| 来源 | 读后结论 |
|---|---|
| 本仓库 P72（`phase-72-subagent-aside.md`） | `side-request.ts`（102 行）、`spawn-agent.ts`（156 行）、ext-subagents 的 `run.ts`、CLI 的 `aside.ts` 是本阶段的起点；这次把内核里剩下的那半也拿走。 |
| pi | pi-agent-core 没有子代理也没有旁路请求（子代理是扩展示例里另起 pi 进程）。pi 的做法和本阶段一致：核心只给循环，派生由外面组装。 |

## 接口草案

### 内核新增（`agent.ts`；类型放 `transport.ts`）

```ts
/** What the next request would go out with (P73): the channel and the request, without a signal. */
export interface NextRequest {
	transport: ChatTransport;
	request: Omit<TransportRequest, "signal">;
	/** The provider and api labels this agent's assistant messages carry. */
	labels: { provider: string; api: string };
}

// Agent
/**
 * The next request as the loop would build it now: the committed messages through the `context`
 * hook with hidden declarations filtered out, the model, thinking level, before_provider_headers
 * headers and provider callbacks. `{ context: false }` skips the messages (and the `context` hook):
 * the channel only, for requests that bring their own messages (summaries). Sends nothing.
 */
nextRequest(options?: { context?: boolean }): Promise<NextRequest>;
/** Log a `usage` entry after every queued write; cost is filled from the host pricing for `model` when it has one. */
appendUsage(entry: { kind: string; provider: string; model: string; usage: Usage; note?: string }): Promise<void>;
/** What the host told the agent about its model; replaced by setModel. */
get modelInfo(): ModelInfo;
/** The agent's model channel; replaced by setModel({ transport }). */
get transport(): ChatTransport;

// ExtensionContext（ext-compaction、第三方扩展在处理器里用）
nextRequest?: (options?: { context?: boolean }) => Promise<NextRequest>;
appendUsage?: (entry: { kind: string; provider: string; model: string; usage: Usage; note?: string }) => Promise<void>;
readonly modelInfo?: ModelInfo;
```

`nextRequest` 的消息部分和原 `sideRequest` 的前缀逐字相同（`[...messages]` → `runContext` → `withoutHiddenDeclarations`），请求头和 provider 回调也是原来那两个私有方法给的，所以 `/btw` 的前缀仍和正常请求一模一样、能命中提示缓存。运行中也能调，看到的是已提交的消息。

### 内核删除

- `side-request.ts`、`spawn-agent.ts` 两个文件。
- `Agent.sideRequest`、`Agent.spawnAgent`、`Agent.completeText`；`ExtensionContext.sideRequest`、`ExtensionContext.spawnAgent`。
- 类型 `SideRequestOptions`、`SideRequestResult`、`SpawnAgentOptions`。
- `AgentInternals` 里只为派生存在的成员：`createAgent`、`currentTools`、`baseTools`（tool-state 还用就留）、`followUpMode`、`steeringMode`、`maxTurnsPerPrompt`、`systemPrompt`、`toolExecution`、`imageProcessor`、`isProjectTrusted`、`onApproval`、`ui`、`capabilities`、`retrySettings` 中实施时 grep 确认无人再读的那些。

### ext-subagents（`src/spawn.ts` 新文件，`run.ts` 改）

```ts
/** What a child is built from: the parent as the host knows it (read live, when a child starts). */
export interface ParentAgentConfig {
	agent: Agent;                       // modelInfo, transport, thinkingLevel, model
	registry?: ExtensionRegistry;       // the parent's: its tools join the pick list, its tool hooks may guard the child
	baseTools: Tool[];
	systemPrompt?: string;
	platform?: Platform;
	ui?: UiCapability;
	capabilities?: AgentOptions["capabilities"];
	pricing?: AgentOptions["pricing"];
	retry?: AgentOptions["retry"];
	steeringMode?: QueueMode;
	followUpMode?: QueueMode;
	toolExecution?: ToolExecutionMode;
	preflightLock?: PreflightLock;
	imageProcessor?: ImageProcessor;
	isProjectTrusted?: () => boolean;
	maxTurnsPerPrompt?: number;
	/** P75 之前：policy、onApproval 照原样在这里；P75 之后换成宿主给的权限扩展（见 P75）。 */
}
/** How a child differs from its parent: the old kernel SpawnAgentOptions, moved as it was. */
export interface ChildAgentRequest { /* systemPrompt、tools、toolNames、toolOverrides、initialMessages、maxTurnsPerPrompt、contextWindow、model、thinkingLevel、policy、label、detached、capabilities —— 和原内核 SpawnAgentOptions 一字不差 */ }
/** The old kernel spawnAgent, outside: the AgentOptions a child runs with (guards forwarding the parent's tool hooks, the narrowed window, marked approvals, the stricter policy). */
export function childAgentOptions(parent: ParentAgentConfig, request: ChildAgentRequest): AgentOptions;

export interface SubagentsOptions {
	// …原有选项不变…
	/**
	 * Builds a child (P73: the kernel no longer spawns). Absent: subagents are unavailable in this
	 * host ("Subagents are not available in this host.", as when ctx.spawnAgent was missing).
	 */
	createAgent?: (request: ChildAgentRequest, ctx: ExtensionContext) => Agent | Promise<Agent>;
}
```

`runSubagent(ctx, prompt, options, signal)` 的签名不变；它原来调 `ctx.spawnAgent(...)`，改成调 `options.createAgent ?? 扩展选项里的 createAgent`（拼系统提示的函数形式照旧传进 `ChildAgentRequest.systemPrompt`）。三处"可用性检查"从 `ctx.spawnAgent` 改成看 `createAgent` 有没有。

宿主一般这样写（CLI 就这样接）：

```ts
createSubagentsExtension({
	createAgent: (request) => new Agent(childAgentOptions(parentConfig(), request)),
});
```

`parentConfig()` 由宿主在子代理启动时现读：CLI 在 `workspace.ts` 里建 Agent 的那一处本来就持有除 `modelInfo`/`transport`/思考档位之外的全部东西，这三样从 `agent` 上读。

### CLI

- `src/aside.ts`：`askAside(agent, …)` 签名不变，内部从 `agent.sideRequest({ extend, usageKind })` 改成 `agent.nextRequest()` + 自己发 + `agent.appendUsage({ kind: "side_question", … })`（原 `sideRequest` 的流读取、"no reply" 判定、cost 补齐搬进来）。
- `session-title.ts`、`handoff.ts`：`agent.completeText(sys, prompt, { maxTokens, signal })` → `completeOver(agent.transport, signal)({ systemPrompt: sys, prompt, maxTokens, label: "Request" })` 取 `.text`。`handoff.ts` 的 `agent.getContextUsage().contextWindow` 在本阶段不动（P74 再换）。
- `builtins.ts`/`workspace.ts`：给 `createSubagentsExtension` 传 `createAgent`。

## 现有入口的去向（迁移）

| 现在 | 之后 | 迁移 |
|---|---|---|
| `agent.sideRequest(options)` / `ctx.sideRequest` | `agent.nextRequest()` / `ctx.nextRequest` + 调用方自己发 + `appendUsage` | CLI 的 `askAside` 签名不变；别的宿主照 `aside.ts` 写 |
| `agent.spawnAgent(options)` / `ctx.spawnAgent` | 宿主给 ext-subagents 的 `createAgent`；推导用 ext-subagents 的 `childAgentOptions` | 宿主加一个选项 |
| `SpawnAgentOptions`（内核导出） | ext-subagents 的 `ChildAgentRequest`，字段不变 | 改 import |
| `agent.completeText(sys, prompt, opts)` | `completeOver(agent.transport, signal)(…)`（P74 后从新家导入，见 P74） | 改一行 |

## 数据/格式

不变：`/btw` 仍记 `kind: "side_question"` 的 `usage` 条目（字段、计价方式一样）；子代理不写父会话。

## 范围内

- 内核：删两个文件和上面列的方法、成员、类型；加 `nextRequest`、`appendUsage`、`modelInfo`、`transport`（Agent 与 ExtensionContext）；`index.ts`（去 3 个类型、加 `NextRequest`）。
- ext-subagents：新 `src/spawn.ts`（`ParentAgentConfig`、`ChildAgentRequest`、`childAgentOptions`——原 `spawn-agent.ts` 的推导原样搬来）；`run.ts`、`index.ts` 改用 `createAgent`。
- CLI：`aside.ts`、`session-title.ts`、`handoff.ts`、`builtins.ts`/`workspace.ts`。
- 测试：内核 `lifecycle-events.test.ts` 改写成 `nextRequest`/`appendUsage` 的用例（前缀等于下一次请求的前缀且经 `context` 钩子、`{ context: false }` 不跑 `context` 钩子、用量条目按计价补 cost）；`test/child.ts` 改成经 ext-subagents 的 `childAgentOptions` 造子 Agent（相对路径，只用运行时、不靠声明合并），用它的 6 个内核测试断言不改；内核 `barrel.test.ts` 名单；ext-subagents 原 P72 用例改用 `createAgent`，断言不改；新增 ext-subagents 用例：`childAgentOptions` 逐项等于原内核推导（继承项、窗口只收窄、审批标记、父钩子守卫、`policy` 缺省 `forChild`）。
- 文档：architecture（内核组成、P73 小节）、decisions（D73）、roadmap、CHANGELOG、README 的包表。

## 范围外（明确不做，防蔓延）

- 删任何能力；改 `/btw` 或子代理的行为、提示词、事件。
- `completion.ts` 搬家（P74，和压缩一起）；`getContextUsage`（P74）；`policy`/`onApproval`（P75——本阶段 `ParentAgentConfig` 和 `ChildAgentRequest` 里照原样带着它们，P75 再换）。
- gopan（不用子代理和 `/btw`；只有 `completeText` 若有调用要改一行，见风险）、tau-freehand（都不用）。

## 验收清单

- [x] 内核里 grep 不到 `spawnAgent`、`sideRequest`、`completeText`（`completion.ts` 内部的函数名除外，P74 删）、`SpawnAgentOptions`、`subagent`。
- [x] 内核 `p73.test.ts`：`nextRequest()` 的 `request.messages` 等于下一次真实请求发出的消息（同一份 `context` 钩子、同样过滤隐藏声明）、带模型/思考档位/请求头；`{ context: false }` 不调 `context` 处理器、`messages` 为空；`appendUsage` 写一条 `usage` 条目、按计价补 cost、经写队列（与并发写入的顺序正确）；`modelInfo`/`transport` 在 `setModel` 后读到新值；`ctx` 上三样都有。
- [x] ext-subagents：`childAgentOptions` 的输出逐项等于原内核 `spawnAgent` 的 `createAgent` 参数（用 P72 的测试数据比对）；不给 `createAgent` 时子代理工具报 "Subagents are not available in this host."；原 P72 的生命周期事件用例断言不改。
- [x] 内核里原用 `ctx.spawnAgent` 的测试（经 `test/child.ts`）、permissions 的 `p66`/`permissions` 测试断言一字不改（`assert.ok(ctx.spawnAgent)` 一类断言入口的，改成断言新入口在，实施记录逐条写明）。
- [x] CLI：`tui-p39`（`/btw`）、`p44-hooks`、子代理相关测试通过。
- [x] e2e（真 `tau serve --listen stdio`，mock 模型，临时 HOME，脚本不入库）：`thread/aside` 答对、请求以 `<side-question>` 结尾、会话里有 `side_question` 用量、问题没进对话；主 agent 调 `subagent` 工具（前台）→ SubagentStart/SubagentStop 用户钩子各触发、子 agent 回答进工具结果；会话标题照常生成。
- [x] 数字（内核行数、公开导出、只引 Agent 的打包）记入实施记录。
- [x] DoD 通用项（见 development.md）。

## 决策（实现后记入 decisions.md）

- D73：内核没有子代理、旁路请求、对话外文本请求的概念（推翻 D72 留在内核的两个通用接口）。内核只给中性的读写：`nextRequest()`（下一次请求会怎么发）、`appendUsage()`（写一条按计价补 cost 的用量条目）、`modelInfo`/`transport` 只读 getter。子 Agent 由宿主经 ext-subagents 的 `createAgent` 造，继承什么、权限和审批怎么给全归外部；原内核的推导原样放在 ext-subagents 的 `childAgentOptions`。

## 风险与开放问题

- **第三方扩展**原来调 `ctx.spawnAgent`/`ctx.sideRequest` 的要改：前者改用宿主给的工厂（或 ext-subagents 的 `runSubagent`），后者改成 `ctx.nextRequest` + 自己发。仓库内只有 ext-subagents 和 CLI 在用，迁移表写明。
- **宿主要多接一个选项**：不给 `createAgent` 的宿主没有子代理（原来只要有 Agent 就有）。CLI 接上；gopan、tau-freehand 不用子代理。
- `Agent.completeText` 原来就不带重试、不带当前模型（transport 自己的缺省模型），`completeOver(agent.transport)` 行为一样；gopan 若有调用（vendored 版本里 grep）同步时改一行。

## 和之前说法不一样的地方

- 协调时说 `completeText`/`completion.ts` 在本阶段搬出。实际不行：P74 之前内核的压缩还在用 `completion.ts` 给压缩器发摘要请求，内核不能依赖外部包。所以本阶段只去掉 `Agent.completeText` 这个公开方法（CLI 改用早已导出的 `completeOver`），`completion.ts` 整个文件在 P74 和压缩一起搬走。

## 实施记录（2026-12-10）

- **内核**：删掉 `side-request.ts`、`spawn-agent.ts`。`agent.ts`：去掉 `spawnAgent`、`sideRequest`、`completeText` 三个公开方法，加 `nextRequest(options?)`（消息部分和原 `sideRequest` 的前缀同一段代码：`[...messages]` → `runContext` → `withoutHiddenDeclarations`；请求头、provider 回调是原来那两个私有方法给的；`{ context: false }` 消息为空、不跑 `context` 钩子）、`appendUsage(entry)`（按 `pricingFor(entry.model)` 补 cost，经 `enqueueWrite` 写入后 `refresh`；扩展上下文上的版本先 `assertActive()`）、`modelInfo`/`transport` 两个 getter（私有字段改名 `currentModelInfo`/`currentTransport`）；扩展上下文去掉 `spawnAgent`/`sideRequest`，加 `nextRequest`/`appendUsage`/`modelInfo`。`transport.ts` 加 `NextRequest`，`session.ts` 加 `UsageEntryInput`（两者进 index）；index 去掉 `SideRequestOptions`、`SideRequestResult`、`SpawnAgentOptions`。`AgentInternals` 去掉只为派生和旁路请求存在的 22 个成员（`createAgent`、`currentTools`、`ui`、`onApproval`、`preflightLock`、`transport` 等），Agent 的私有 `imageProcessor` 字段随之去掉（选项照旧交给工具批次）。注释里"子代理继承它"一类说法改成中性的。
- **ext-subagents**：新文件 `src/spawn.ts`（236 行）——`ParentAgentConfig`、`parentAgentConfig(agent, options)`、`ChildAgentRequest`（原 `SpawnAgentOptions` 字段不变）、`CreateChildAgent`、`childAgentOptions`（原 `spawnAgent` 的推导逐项照搬：守卫注册表转发父的 `tool_call`/`tool_result`、按名从父的基础工具加注册表工具里挑、按名替换、系统提示、审批标记、窗口只收窄、`request.policy(父)` 或父的 `forChild()`、父没给策略时按全放行算）、`createChildAgent`（再按 `request.model` 调 `setModel`，和原来一样记一条 `model_change`）、`childAgents()`（`{ createAgent, attach }`）。`run.ts`：`AgentSpawnOptions` 基于 `ChildAgentRequest` 并加 `createAgent`；`runSubagent` 经它造子 Agent，没有就抛 "Subagents are not available in this host."。`index.ts`：`SubagentsOptions.createAgent`；三处可用性检查改看它；`runRecord` 把它交给 `runSubagent`；导出 spawn.ts 的公开名。
- **CLI**：`aside.ts` 用 `agent.nextRequest()` 拿前缀、通道和标签，接上问题后自己发、读流（`onText`）、经 `appendUsage({ kind: "side_question", … })` 记用量，然后按 stopReason 抛错（顺序同原来：先记用量再判）；没收到回复直接抛 "The side question got no reply"。`session-title.ts`、`handoff.ts` 用 `completeOver(agent.transport, signal)`（`label: "Request"`，同原 `Agent.completeText`）。`extension-loading.ts`：每次加载扩展建一个 `childAgents()`，把 `createAgent` 交给 `builtinExtensions(createAgent)`，`LoadedExtensions` 多一个 `attachAgent`。`workspace.ts`：按注册表记下 `attachAgent`（重载带来的新注册表也记），`buildAgent` 先把选项放进 `agentOptions`、新建一把 `PreflightLock`，建好 Agent 后 attach。
- **测试**：
  - 内核 `test/child.ts` 改成经 ext-subagents 的 `createChildAgent`/`parentAgentConfig`（相对路径引 `spawn.ts`，它不做声明合并），第一个参数从 `ctx` 改成 `() => ({ agent, options })`。用它的 6 个文件（`agent`、`compaction-log`、`loop-steps`、`nested-calls`、`p66`、`p67`）只改了搭法：把 `withCompat({...})` 提成 `options` 再 `new Agent(options)`；`nested-calls` 的"并行子代理共用预检锁"在父的选项里加了 `preflightLock: new PreflightLock()`（锁现在由宿主给，见出入 4）。断言一字未改；例外：内核 `policy-mode.test.ts`、permissions 的 `policy-mode.test.ts` 与 `permissions.test.ts` 各删掉一句 `assert.ok(ctx.spawnAgent)`（入口不在了，新入口是测试里显式传的 `createAgent`）。
  - 内核 `lifecycle-events.test.ts` 改名改写成 `p73.test.ts`（6 个）：`nextRequest` 的消息等于下一次真实请求的前缀（经 `context` 钩子）、模型/思考档位/请求头一致、不带 signal、什么都没发；`{ context: false }`；`appendUsage` 的计价、顺序、`note`、计入会话总量不进上下文；`modelInfo`/`transport` 随 `setModel` 变；上下文上三样都在；内核里没有 `spawnAgent`/`sideRequest`/`completeText`/`askAside`，`subagent_*` 不是内核事件。原 P72 的两个派生用例（系统提示与挑选替换、审批标记）连断言搬到 ext-subagents。
  - ext-subagents 新增 `p73.test.ts`（7 个）：`childAgentOptions` 逐项（transport、model、思考档位、平台、系统提示、工具、UI、能力、压缩器、计价、重试、排队模式、工具执行、预检锁、图片处理器、项目信任、轮数；请求覆盖；窗口只收窄；父 `setModel` 后读到新的）；策略缺省 `forChild()`、`request.policy` 拿到父的、父没给按全放行；搬来的系统提示与挑选替换、审批标记；按名挑父的扩展工具与 `request.model`；父的 `tool_call` 守卫管子 Agent、`agent_start` 不重放；没有 `createAgent` 时工具报不可用、`childAgents()` attach 前同样报错。原有 `p46`、`p49`、`p53`、`p72`、`subagents` 测试只改搭法（`childAgents()` + attach），断言不变。
  - CLI：`tui-harness.ts` 加 `onAgent`（同工作区的 attach）；`tui-features` 的后台子代理用例用 `childAgents()`。
  - barrel 测试的内部名单去掉 `spawn-agent.ts`、`side-request.ts` 两组。
- **数字**：`packages/kernel/src` 10,004 → 9,712 行（37 → 35 个文件）；公开导出 288 → 287（去掉 `SideRequestOptions`、`SideRequestResult`、`SpawnAgentOptions`，加 `NextRequest`、`UsageEntryInput`）；只引入 `Agent` 的打包（esbuild `platform: "neutral"`、minify、`target: es2022`）88.7 → 71.4 KB，其中 `extensions.ts` 15.4 → 0.8 KB：`ExtensionRegistry` 这个类原来只被 `spawn-agent.ts` 当值用（`ExtensionRegistry.load` 造守卫注册表），删掉后不装扩展的嵌入方不再打包注册表。ext-subagents 的 `spawn.ts` 236 行，CLI 的 `aside.ts` 112 行。
- **e2e**（真 `tau serve --listen stdio`，mock 模型，临时 HOME，自动标题打开，脚本不入库）：主 agent 调 `subagent`（worker，前台）→ 子 agent 的请求不带 `subagent` 工具，它的回答进了工具结果，父 agent 收尾；SubagentStart、SubagentStop 用户钩子各跑一次；会话标题生成（`thread/list` 里的名字是 mock 的标题）；`thread/aside` 答对并流式推送，请求以 `<side-question>` 结尾、声明的工具和正常轮次一样，问题没进对话，会话文件里有 `side_question` 用量条目。12 项全部通过。
- **DoD**：`npm run check` 通过（biome、类型、纯度、结构、依赖钉版本、shrinkwrap）。`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`、`smoke:web` 通过。`npm test` 共 1548 个，跑了两遍：第一遍 1534 通过、4 跳过、10 失败，第二遍 1538 通过、4 跳过、6 失败；失败的都是 TUI 用例等界面超时（`todo-memory`、`tui-app`、`tui-p34`、`tui-p34-view`、`tui-p38-review`、`tui-p55`，第二遍只剩其中三个文件），跑全量时本机 CPU 65%–97%、32 个 node 进程（技术债 #41）。这 6 个文件单独重跑都全过（10/10、14/14、18/18、10/10、18/18、5/5），`/handoff` 的 `tui-p37`、`/btw` 的 `tui-p39*` 与 `p44-hooks` 也全过。
- **和规格书的出入**：
  1. `childAgentOptions` 是异步的（返回 `Promise<AgentOptions>`）：造守卫注册表的 `ExtensionRegistry.load` 是异步的。
  2. 多了 `createChildAgent`（`request.model` 要在建好之后 `setModel`，和原来一样）、`childAgents()`（CLI 先加载扩展、后建 Agent，要个能后补父 Agent 的工厂）、`parentAgentConfig(agent, options)`、`CreateChildAgent` 类型。
  3. `ParentAgentConfig` 多了 `compactor`（原推导继承父的压缩器，P74 再去掉）。排队模式等都取宿主建父 Agent 时的选项：内核里它们只在构造时设，结果相同。
  4. 预检锁：父 Agent 没给锁时自己建的那把外面拿不到，所以共享要由宿主把同一把锁给父（`childAgentOptions` 再传给子）。CLI 每建一个 Agent 新建一把；测试 `nested-calls` 在父的选项里加了一把。
  5. 验收第一条"内核里 grep 不到 `subagent`"：还剩 `policy.ts` 里 `ApprovalRequest.subagent`/`detached`（审批标记），本阶段照规格书保留 `policy`/`onApproval`，P75 一起去掉。
  6. `agent.modelInfo` 是宿主给的模型信息，只在 `setModel` 换供应商、通道、窗口或输出上限时替换；单纯 `setModel(id)` 只改 `agent.model`。子 Agent 的 `model` 取它，和原 `spawnAgent` 一样。
- **提交与 CI**：提交 `26a19ad`（硬规则 6）已推送；push 后 CI run 48456356735 全绿：三路 gate（Ubuntu Node 22/24、Windows Node 22）、smoke（含 `smoke:pack`）、dialects。
