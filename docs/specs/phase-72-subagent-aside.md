# Phase 72：子代理和旁路提问（/btw）的具体做法搬出内核 规格书

> 状态：已完成（2026-12-09），已提交 `d2f1c90`，push 后 CI 全绿。已确认（2026-12-09）。用户对方向和两个决定都说了「同意」：`/btw` 的具体做法搬进 CLI，内核留"以当前上下文为前缀发一次不进对话的请求"的通用接口；子代理的具体做法搬进 ext-subagents，内核留"派生子 Agent 的配置"，"子代理不能借此提升权限"这条保证留在内核；`subagent_start`、`subagent_stop` 经 P71 的通用事件机制原名交给 ext-subagents，CLI 用户钩子一行不改。约束：不删任何能力（用户：「可以个屁啊！现在根本没人用我的项目，给的东西当然没人用了」），现有入口要么保留，要么给等价的新入口并写清迁移。
> 对应 roadmap 阶段：Phase 72。精简内核第三轮（P71 扩展系统按层拆）之后的一步。

## 目标

内核只留机制。现在内核里有两样"功能"：`aside.ts`（`/btw` 的整套做法，143 行）和 `subagent-spawn.ts`（子代理的整套做法，171 行，含生命周期事件和停止钩子循环）。做完以后：

1. 内核新增两个通用接口：**旁路请求** `sideRequest`（以下一次请求会发的上下文为前缀，接上调用方追加的消息，经同一个通道发一次，不进对话，按计价记 `usage` 条目）和**派生子 Agent** `spawnAgent`（按父 Agent 的配置造一个子 Agent：继承什么、权限只能更严、审批标记、父扩展的工具钩子、上下文窗口只能收窄）。两者都在 `Agent` 上和 `ExtensionContext` 上。
2. `/btw` 的做法（提示词、最近 20 条问答、给还在跑的工具调用补"仍在运行"、出错和取消时抛错）在 CLI 的 `aside.ts`，经 `sideRequest` 实现；终端界面和常驻服务的 `/btw` 行为不变，会话里仍记 `kind: "side_question"` 的用量条目。
3. 子代理的做法（拼系统提示、生命周期事件、停止钩子要求继续就接着跑、收集结果、`onSpawn`/`onEvent`）在 ext-subagents 的 `runSubagent(ctx, …)`，经 `ctx.spawnAgent` 实现；`subagent_start`、`subagent_stop` 由 ext-subagents 用 `api.defineEvent` 定义并派发，CLI 用户钩子照常。
4. 能力一样都不少：`ctx.runSubagent` → ext-subagents 的 `runSubagent(ctx, …)`；`Agent.askAside` → CLI 的 `askAside(agent, …)`，其他宿主用 `agent.sideRequest` 自己写；内核原来导出的子代理类型原名改由 ext-subagents 导出。

## 参照（可选）

| 来源 | 读后结论 |
|---|---|
| 本仓库 P71（`phase-71-extension-host-api.md`） | 非内核事件：`api.defineEvent` 定义、`EventChannel` 派发、声明合并扩充 `ExtensionEventMap`；ext-resources 定义 `resources_discover` 并导出 `runResourcesDiscover(channel, …)` 是先例，本阶段子代理事件照这个形状做。 |
| 本仓库 P67（压缩器）、P70（providers） | "内核留一个注入口或通用接口，具体策略在包里"的做法；`AgentOptions` 现在是 `model: ModelInfo` + 必传 `transport`。 |
| pi | 无对应：pi 的子代理是扩展示例里另起 pi 进程，旁路提问没有。 |

## 接口草案

### 内核：旁路请求（新文件 `packages/kernel/src/side-request.ts`，取代 `aside.ts`）

```ts
export interface SideRequestOptions {
	/**
	 * Append to the prefix — the context the next request would send (the committed messages, the
	 * `context` hook, hidden declarations filtered out). Gets a copy; returns the whole request.
	 * `labels` are what this agent's assistant messages carry. Default: the prefix as it is.
	 */
	extend?: (prefix: AgentMessage[], labels: { model: string; provider: string; api: string }) => AgentMessage[];
	signal?: TauAbortSignal;
	onText?: (delta: string) => void;
	/** The `usage` entry's kind (default "side_request"). */
	usageKind?: string;
}
export interface SideRequestResult {
	/** The reply, its usage priced from the host's pricing; stopReason may be "error" or "aborted". */
	message: AssistantMessage;
	/** The streamed text (the reply's text when it has some). */
	text: string;
}
// Agent
sideRequest(options?: SideRequestOptions): Promise<SideRequestResult>;
// ExtensionContext
sideRequest?: (options?: SideRequestOptions) => Promise<SideRequestResult>;
```

语义（照搬 `aside.ts`，只把 `/btw` 自己的规则拿出去）：同一个 transport、模型、思考档位、`before_provider_headers` 的请求头、provider 回调；收到 `response_end` 为止；没收到就抛 `stream_error`；回复按计价补 cost；在后台写一条 `usage` 条目（`kind` 为 `usageKind`）并刷新。运行中也能用：看到的是已提交的消息。

### 内核：派生子 Agent（新文件 `packages/kernel/src/spawn-agent.ts`，取代 `subagent-spawn.ts`）

```ts
export interface SpawnAgentOptions {
	/** The child's system prompt; a function gets the parent's (AgentOptions.systemPrompt). Default: the parent's. */
	systemPrompt?: string | ((parent: string | undefined) => string | undefined);
	tools?: Tool[];
	/** Pick from every tool the parent registered (base, extension, MCP), in order; unknown names skipped. `tools` wins. */
	toolNames?: string[];
	/** Replace picked tools of the same name (e.g. file and shell tools bound to a worktree). */
	toolOverrides?: Tool[];
	initialMessages?: AgentMessage[];
	maxTurnsPerPrompt?: number;
	/** Applies when smaller than the parent's window, or when the parent has none (P49). */
	contextWindow?: number;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/** The child's policy from the parent's; may only make it stricter. Absent: parent.forChild?.() ?? parent. */
	policy?: (parent: ToolPolicy) => ToolPolicy;
	/** Marks the child's approval requests (ApprovalRequest.subagent / .detached). */
	label?: string;
	detached?: boolean;
	/** The child's file system, shell and paths; the parent's otherwise. */
	capabilities?: Partial<Omit<ExtensionCapabilities, "platform">>;
}
// Agent
spawnAgent(options?: SpawnAgentOptions): Promise<Agent>;
// ExtensionContext
spawnAgent?: (options?: SpawnAgentOptions) => Promise<Agent>;
```

继承（和现在 `subagent-spawn.ts` 的 `createAgent` 调用一字不差）：模型信息（窗口按上面收窄）、transport、平台、重试设置、`isProjectTrusted`、`ui`、能力（可覆盖）、`maxTurnsPerPrompt`（可覆盖）、插话与追问的排队模式、压缩器、计价、思考档位（可覆盖）、工具执行模式、预检锁、图片处理器；策略只能更严；审批经父 Agent 的 `onApproval`，带上 `subagent`/`detached` 标记；父扩展的 `tool_call`、`tool_result` 钩子挂在子 Agent 的守卫注册表上；给了 `model` 就 `setModel`。

### ext-subagents：子代理的做法（新文件 `packages/ext-subagents/src/run.ts`）

```ts
declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		subagent_start: { event: SubagentStartEvent; result: SubagentStartEventResult };
		subagent_stop: { event: SubagentStopEvent; result: SubagentStopEventResult };
	}
}
export interface SubagentStartEvent { type: "subagent_start"; agentId: string; agentType?: string; prompt: string }
export type SubagentStartEventResult = { context?: string } | undefined;
export interface SubagentStopEvent { type: "subagent_stop"; agentId: string; agentType?: string; lastAssistantMessage: string; stopHookActive: boolean }
export type SubagentStopEventResult = { continue?: string } | undefined;
export interface SubagentHandle { steer(content: string): void; messages(): AgentMessage[] }
export interface AgentRunResult { text: string; messages: AgentMessage[]; usage: Usage }
/** The two lifecycle events' channels in one registry. */
export interface SubagentLifecycle { start?: EventChannel<"subagent_start">; stop?: EventChannel<"subagent_stop"> }
export interface AgentSpawnOptions extends Omit<SpawnAgentOptions, "systemPrompt"> {
	systemPrompt?: string;
	appendSystemPrompt?: string;
	onEvent?: (event: AgentEvent) => void;
	onSpawn?: (handle: SubagentHandle) => void;
	/** Where subagent_start / subagent_stop go; absent: no lifecycle events. */
	lifecycle?: SubagentLifecycle;
}
/** Defines subagent_start and subagent_stop in a registry (createSubagentsExtension does it itself). */
export function subagentEvents(): Extension;
/** The channels subagentEvents (or createSubagentsExtension) defined in the registry this bus belongs to. */
export function subagentLifecycle(events: EventBus): SubagentLifecycle | undefined;
export function runSubagentStart(channel, event, ctx): Promise<string[]>;
export function runSubagentStop(channel, event, ctx): Promise<string | undefined>;
/** Run a prompt in a child agent (was the kernel's ctx.runSubagent). */
export function runSubagent(ctx: ExtensionContext, prompt: string, options?: AgentSpawnOptions, signal?: TauAbortSignal): Promise<AgentRunResult>;
```

`runSubagentStart`/`runSubagentStop` 的语义从内核注册表原样搬来（逐个处理器、出错按错误汇的规矩、start 收集非空 `context`、stop 第一个非空 `continue` 胜出）。

### CLI：`/btw`（新文件 `packages/cli/src/aside.ts`）

```ts
export function askAside(
	agent: Agent,
	question: string,
	options?: { exchanges?: ReadonlyArray<{ question: string; answer: string }>; signal?: TauAbortSignal; onText?: (delta: string) => void },
): Promise<{ text: string; toolCalls: number; stopReason: AssistantMessage["stopReason"] }>;
```

## 现有入口的去向（迁移）

| 现在 | 之后 | 迁移 |
|---|---|---|
| `ExtensionContext.runSubagent(prompt, options, signal)`（内核） | ext-subagents 的 `runSubagent(ctx, prompt, options, signal)`，选项和结果形状不变；要生命周期事件就传 `lifecycle`（ext-subagents 自己的工具传自己的；别的扩展用 `subagentLifecycle(api.events)` 取） | 改一行调用 |
| `Agent.askAside(question, options)` | CLI 的 `askAside(agent, question, options)`；别的宿主用 `agent.sideRequest` | 改一行调用 |
| 内核导出的 `AgentSpawnOptions`、`AgentRunResult`、`SubagentHandle`、`SubagentStartEvent(Result)`、`SubagentStopEvent(Result)` | ext-subagents 原名导出 | 改 import 来源 |
| 内核注册表的 `runSubagentStart`/`runSubagentStop` | ext-subagents 的同名函数，收 `EventChannel` | 宿主用 `registry.channel(...)` 取通道 |

## 数据/格式

会话格式不变：`/btw` 的用量条目仍是 `kind: "side_question"`；子代理不写父会话。

## 范围内

- 内核：新文件 `side-request.ts`、`spawn-agent.ts`；删 `aside.ts`、`subagent-spawn.ts`；`agent.ts` 去掉 `askAside`、私有 `runSubagent`，加 `sideRequest`、`spawnAgent`，`extensionContext()` 去掉 `runSubagent`、加 `sideRequest`、`spawnAgent`；`extension-types.ts` 去掉子代理的选项与结果类型、加 `SpawnAgentOptions`；`extension-events.ts`/`extensions.ts` 去掉 `subagent_start`/`subagent_stop`（类型、事件表、`KERNEL_EVENTS`、`runSubagentStart/Stop`）；`index.ts`。
- ext-subagents：新文件 `run.ts`；`index.ts` 的工具经 `runSubagent(ctx, …)` 跑子代理、检查 `ctx.spawnAgent`、在 setup 里定义两个事件。
- CLI：新文件 `aside.ts`；`server/control.ts` 改调它。`hooks-extension.ts` 不改。
- 测试：内核里用 `ctx.runSubagent` 的测试改成经 ext-subagents 的 `runSubagent`（相对路径），断言不改；内核 `p44.test.ts` 的子代理事件用例搬进 ext-subagents（断言不改）；CLI `hook-events.test.ts` 改用 ext-subagents 的派发函数（断言不改）；新增内核 `lifecycle-events.test.ts`、ext-subagents `lifecycle-events.test.ts`。
- 文档：architecture、decisions（D72）、roadmap、CHANGELOG、README（如涉及）。

## 范围外（明确不做，防蔓延）

- 删任何能力；改 `/btw` 或子代理的行为与提示词。
- 给扩展上下文加通用的"按名取事件通道"（所有权会被绕过）；第三方要生命周期事件就显式传 `lifecycle`。
- 改上下文工具（草案 `draft-model-context-tool.md`），它以后用 `sideRequest`。
- gopan、tau-freehand（都不用这两样）。

## 验收清单

- [x] 内核不再有 `aside.ts`、`subagent-spawn.ts`、`subagent_start`/`subagent_stop`、`askAside`、`runSubagent`（grep）；`Agent` 与 `ExtensionContext` 有 `sideRequest`、`spawnAgent`。
- [x] 内核 `lifecycle-events.test.ts`：`sideRequest` 的前缀等于下一次请求的消息（经 `context` 钩子、过滤隐藏声明）、`extend` 能追加、记一条 `usage`（缺省 `side_request`、可改 kind）、按计价补 cost、运行中可用；`spawnAgent` 缺省继承父系统提示、函数形式拿到父系统提示、`toolNames`/`toolOverrides`、窗口只收窄、审批带标记、策略缺省用 `forChild`；`subagent_*` 不再是内核事件。
- [x] ext-subagents `lifecycle-events.test.ts`：`subagentEvents()` 定义事件、`subagentLifecycle` 取回通道、不传 `lifecycle` 时不发事件；原内核 `p44` 的子代理事件用例在 ext-subagents 通过（断言不改）。
- [x] 改了调用处的内核与权限测试（`agent`、`compaction-log`、`loop-steps`、`nested-calls`、`p66`、`p67`、permissions 的 `p66`、`permissions`）断言一字不改；CLI `p44-hooks`、`tui-p39`（`/btw`）通过。
- [x] e2e（真 CLI，mock 模型）：`/btw` 走一次（rpc 或 headless 能到的入口）并在会话里记 `side_question` 用量；子代理工具前台跑一次并触发 SubagentStart/SubagentStop 用户钩子。
- [x] 数字：内核行数、公开导出、"只引入 Agent"的打包记入实施记录。
- [x] DoD 通用项（见 development.md）：都已满足（见实施记录）；push 后 CI run 48332151999 全绿。

## 决策（实现后记入 decisions.md）

- D72：内核只留"旁路请求"和"派生子 Agent"两个通用接口；`/btw` 的做法归 CLI，子代理的做法和生命周期事件归 ext-subagents；"子代理不能借此提升权限"的保证（策略只能更严、审批经父、父扩展的工具钩子管子 Agent）留在内核的 `spawnAgent` 里。第三方扩展要子代理生命周期事件须显式传 `lifecycle`：内核不提供"按名取别人的事件通道"，保住 P71 的事件所有权。

## 风险与开放问题

- 第三方扩展原来调 `ctx.runSubagent` 会自动发生命周期事件，现在要传 `lifecycle` 才发。仓库内只有 ext-subagents 在调，它传自己的通道，CLI 行为不变；迁移表写明。
- `spawnAgent` 返回完整的 `Agent`：子 Agent 没有放宽策略的方法（P66 起档位在策略对象上，策略在构造时定），所以不构成提权口子。

## 实施记录（2026-12-09）

- **内核**：`aside.ts` → `side-request.ts`（`sideRequest`、`SideRequestHost`、`SideRequestOptions`、`SideRequestResult`；`/btw` 的提示词、问答历史、"仍在运行"占位、按 stopReason 抛错都拿出去了，没收到 `response_end` 仍抛 `stream_error`，措辞改成 "The side request got no reply"）；`subagent-spawn.ts` → `spawn-agent.ts`（`spawnAgent`、`SpawnHost`、`SpawnAgentOptions`；`createAgent` 的参数逐项和原来相同，只是系统提示由选项给：字符串、函数（拿到父的）或缺省父的）。`agent.ts`：去掉 `askAside` 和私有 `runSubagent`，加公开的 `sideRequest`、`spawnAgent`；`extensionContext()` 去掉 `runSubagent`，加 `spawnAgent`、`sideRequest`。`extension-types.ts` 去掉 `AgentSpawnOptions`、`SubagentHandle`、`AgentRunResult`，上下文加两个成员；`extension-events.ts`、`extensions.ts` 去掉 `subagent_start`/`subagent_stop` 的类型、事件表条目、`KERNEL_EVENTS` 两项和 `runSubagentStart`/`runSubagentStop`；`index.ts` 搬走 7 个类型名、新增 3 个。
- **ext-subagents**：新文件 `src/run.ts`（210 行）——事件类型与声明合并、`AgentSpawnOptions`（`SpawnAgentOptions` 去掉 `systemPrompt` 再加 `systemPrompt`/`appendSystemPrompt`/`onEvent`/`onSpawn`/`lifecycle`）、`SubagentHandle`、`AgentRunResult`、`defineSubagentEvents(api)`（按 `api.events` 记一份，同一注册表第二次定义直接复用、不出警告）、`subagentEvents()`、`subagentLifecycle(events)`、`runSubagentStart`/`runSubagentStop`（逐字照搬原注册表的语义，经 `EventChannel.guarded`）、`runSubagent(ctx, …)`（agentId、start 事件、经 `ctx.spawnAgent` 造子 Agent 时用函数形式拼系统提示——拼法和原来一字不差、`onSpawn`、停止钩子循环、结果）。`index.ts`：setup 里先 `defineSubagentEvents(api)`，`runRecord` 改调 `runSubagent(ctx, prompt, { lifecycle, … })`，两处可用性检查从 `ctx.runSubagent` 改成 `ctx.spawnAgent`，导出 run.ts 的全部公开名。
- **CLI**：新文件 `src/aside.ts`（109 行，`askAside(agent, …)`：`/btw` 的规则原样搬来，经 `agent.sideRequest({ extend, usageKind: "side_question" })`；内核的 "side request got no reply" 换回原来的 "The side question got no reply"）；`server/control.ts` 改调它。`hooks-extension.ts` 一行没改：`subagent_start`/`subagent_stop` 的类型经 ext-subagents 的声明合并进来。
- **测试**：
  - 内核里用 `ctx.runSubagent` 的 6 个文件（`agent`、`compaction-log`、`loop-steps`、`nested-calls`、`p66`、`p67`）改成经新的测试辅助 `test/child.ts` 的 `runSubagent(ctx, …)`（`ctx.spawnAgent` + 一次 prompt + 收集结果，拼系统提示的方式和 ext-subagents 相同）。没直接引 ext-subagents：内核测试的程序以内核源码为根时，ext-subagents 对 `ExtensionEventMap` 的声明合并在类型检查里不生效（`EventName` 不认 `subagent_start`），所以内核测试只测派生机制、不经生命周期事件。断言一字未改，例外：`policy-mode.test.ts` 的 `assert.ok(runSubagent)` 改成 `assert.ok(ctx.spawnAgent)`（原来断言的入口已不存在，改成断言新入口在）。
  - permissions 的 `policy-mode.test.ts`、`permissions.test.ts` 改调 ext-subagents 的 `runSubagent(ctx, …)`（相对路径），同样把 `assert.ok(runSubagent)` 改成 `assert.ok(ctx.spawnAgent)`，其余断言不变。
  - 内核 `p44.test.ts` 的子代理事件用例原样搬进 `ext-subagents/test/p72.test.ts`：断言不变，setup 多加 `subagentEvents()`，工具改调 `runSubagent(ctx, …, { lifecycle })`。
  - CLI `hook-events.test.ts`：注册表多加 `subagentEvents()`；断言里的调用从 `h.registry.runSubagentStart(event, ctx)` 改成 `runSubagentStart(h.registry.channel("subagent_start"), event, ctx)`（stop 同理），期望值不变。
  - barrel 测试的内部名单：`aside.ts`、`subagent-spawn.ts` 两组换成 `side-request.ts`、`spawn-agent.ts`。
  - 新增：内核 `lifecycle-events.test.ts` 5 个（旁路请求的前缀等于下一次请求的前缀且经 `context` 钩子、`extend` 追加、用量条目 kind 与缺省、上下文上有；派生子 Agent 的系统提示缺省与函数形式、按名挑选与替换、审批经父并带标记；`subagent_*` 不再是内核事件、`askAside` 与 `ctx.runSubagent` 不在了）；ext-subagents `lifecycle-events.test.ts` 3 个（含搬来的 1 个）。
- **数字**：`packages/kernel/src` 10,172 → 10,004 行；内核公开导出 292 → 288（搬走 `AgentSpawnOptions`、`AgentRunResult`、`SubagentHandle`、`SubagentStartEvent`、`SubagentStartEventResult`、`SubagentStopEvent`、`SubagentStopEventResult` 到 ext-subagents，新增 `SpawnAgentOptions`、`SideRequestOptions`、`SideRequestResult`）；只引入 `Agent` 的打包（esbuild `platform: "neutral"`、minify、`target: es2022`）91.0 → 88.7 KB，其中 `side-request` 0.9 KB、`spawn-agent` 1.6 KB。ext-subagents 的 `run.ts` 210 行，CLI 的 `aside.ts` 109 行。
- **DoD**：`npm run check` 通过。`npm test` 1540 个，1535 通过、4 跳过、1 失败——失败的是 `tui-p55` 的 `/rewind`（技术债 #41，本机负载下等第一条回复超时），单独重跑这个文件两遍都是 5/5。`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`、`smoke:web` 通过。
- **e2e**（真 `tau serve --listen stdio`，mock 模型，临时 HOME，脚本不入库）：主 agent 调 `subagent` 工具（scout，前台）→ 用户钩子 SubagentStart 跑一次（agent_type scout），它给的 context 进了子 agent 的系统提示；SubagentStop 跑两次（第一次 exit 2 让子 agent 接着跑、第二次 `stop_hook_active: true`），子 agent 的第二次请求带着钩子的理由，工具结果是子 agent 的最后回答；随后 `thread/aside`（`/btw`）答出 mock 的回答，请求以 `<side-question>` 结尾，会话文件里记了 `side_question` 的用量条目，问题没进对话。9 项全部通过。
- **和规格书的出入**：内核测试没有按规格书写的"经 ext-subagents 的 runSubagent（相对路径）"，改用 `test/child.ts`（原因见上：类型检查里的声明合并）。
- **提交与 CI**：提交 `d2f1c90`（硬规则 6）已推送；push 后 CI run 48332151999 全绿：三路 gate（Ubuntu Node 22/24、Windows Node 22）、smoke（含 `smoke:pack`）、dialects。
