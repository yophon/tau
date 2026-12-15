# Phase 75：权限接缝和审批通道搬出内核 规格书

> 状态：已完成（2026-12-10）。规格书确认于 2026-12-10。用户对 P73–P75 三份规格书回「同意」（2026-12-10），设计选择都按推荐定了。用户原话：「也搬，内核要保持纯净，就不该有什么安全、压缩、子代理的概念」「内核不牵扯什么安全机制，完全由外部负责」。本阶段推翻 D66 里"内核留 `ToolPolicy` 接缝和审批通道（allow/ask/deny、`onApproval`、没有处理器时用 `ui.confirm`、都没有就拒绝）"的部分：内核里不再有"允许/询问/拒绝""风险""审批"的概念，工具执行流程只剩通用钩子。约束：不删能力——CLI 的权限档位（read-only、supervised、ci、accept-edits、autonomous、bypass）、`/permissions` 与 Shift+Tab、规则文件、保护路径、危险命令、"总是允许"、审批弹框、PreToolUse/PermissionRequest 用户钩子的投票、审计日志、常驻服务和手机端的审批、子代理的权限（按定义收紧、审批标出是哪个子代理）都照原样，在外部实现。
> 对应 roadmap 阶段：Phase 75。依赖 P73（子 Agent 由宿主经 ext-subagents 造）。和 P73 分开：P73 只动"谁造子 Agent"，本阶段动"工具调用怎么被放行"，两者各自能独立验证；P73 里 `ChildAgentRequest.policy` 等字段照原样过渡，本阶段替换。

## 目标

1. 内核删掉 `policy.ts`（`ToolPolicy`、`ALLOW_ALL_POLICY`、`PolicyDecision`、`PolicyAction`、`ToolPolicyCall`、`RiskLevel`、`ApprovalRequest`）、`AgentOptions.policy`、`AgentOptions.onApproval`、工具批次里的策略判定/询问/拒绝询问（ci）/界面确认回退/等待审批、`tool_call` 结果里的 `permission` 投票、`Tool.risk` 与 `registerTool(tool, { risk })`、整工具拒绝（`deniesTool`）对激活工具的过滤。
2. 内核加一个通用钩子：**`before_tool_execution`**——参数校验之后、`tool_execution_start` 之前，处理器拿到最终参数和工具，可以拦下（给出原样作为工具结果的理由）。这是推荐做法，另一种做法见"待用户定的设计选择"。
3. `@yophon/tau-permissions` 从"内核接缝的一个实现"变成"一个扩展"：`createToolPermissions({ policy, ask })` 挂在 `before_tool_execution` 上做判定和询问，挂在 `context` 上把整工具拒绝的工具从请求的声明里去掉；投票、风险、审批请求的类型都归它。
4. `preflightLock` 留在内核（理由见下），工具执行的其他流程不变。

## 参照（可选）

| 来源 | 读后结论 |
|---|---|
| pi（`packages/agent/src/agent-loop.ts` `prepareToolCall`） | pi 核心没有策略和审批：找工具 → 预处理参数 → **校验** → `beforeToolCall`（可拦，拦的理由作为错误结果）→ 执行。权限都是扩展在 `tool_call` 里做的。本阶段的终态和 pi 的分层一致。 |
| 本仓库 P15、P35、P37a、P53c、P66 | 现在的判定顺序：`tool_call` 处理器（拦、改参数、投 allow/ask 票）→ 中止检查 → 校验 → 策略（deny/ask/allow，ask 规则不被 allow 票跳过）→ ci 拒绝询问 → 审批（`onApproval` → `ui.confirm` → 拒绝；中止即拒绝）→ `tool_execution_start`。外部实现必须保持这个顺序和这些文字。 |

## 接口草案

### 内核：通用钩子 `before_tool_execution`（`extension-events.ts`，在 `tool-batch.ts` 的预检里派发）

```ts
/** Fired once a call's arguments are final and valid, before it starts (P75); may block it. */
export interface BeforeToolExecutionEvent {
	type: "before_tool_execution";
	toolCallId: string;
	toolName: string;
	/** The arguments the tool will get: tool_call handlers' rewrites applied, validated. */
	input: Readonly<Record<string, unknown>>;
	/** The registered tool (fields other packages add to Tool by declaration merging included). */
	tool: Tool;
	/** The tool_call event its handlers saw, as they left it (packages annotate it; e.g. tau-permissions' votes). */
	call: ToolCallEvent;
	parentToolCallId?: string;
	/** The run's signal: a handler waiting on someone should give up when it fires. */
	signal?: TauAbortSignal;
}
/** The first block wins; `reason` becomes the tool's error result as it is. */
export type BeforeToolExecutionEventResult = { block: true; reason: string } | undefined;
```

预检顺序变成：未知工具 → 参数解析失败 → `tool_call` 处理器（拦、改参数）→ 中止检查 → 校验 → **`before_tool_execution` 处理器** → `tool_execution_start`。处理器按注册顺序被 await；抛错和 `tool_call` 处理器抛错一样处理（不吞）；拦下的调用不触发执行事件，`terminate` 不适用（和现在策略拒绝一样）。全程仍在 `preflightLock` 里。

### 内核：删除与改动

- `policy.ts` 整个文件；`index.ts` 去掉它的 7 个导出。
- `AgentOptions.policy`、`AgentOptions.onApproval` 和 Agent 里对应的字段、`AgentInternals.policy`/`onApproval`。
- `tool-batch.ts`：`ToolBatchHost` 去掉 `policy`、`cwd`、`onApproval`、`ui`；`preflightLocked` 里策略判定到审批结束的那一段换成派发 `before_tool_execution`；删 `uiApprovalHandler`、`awaitApproval`。
- `extensions.ts` 的 `runToolCall` 不再合并 `permission`；`ToolCallEventResult.permission` 删除。
- `tools.ts` 的 `Tool.risk` 删除；`registerTool(tool, options?: { risk })` 的第二个参数删除。
- `tool-state.ts` 的 `deniesTool` 过滤删除（`ToolStateHost` 去掉 `policy`）。
- `preflightLock`：**留下**，文档改成"一个 Agent 树里 `tool_call`/`before_tool_execution` 处理器一次只跑一个调用"。它不只为审批：codemode 脚本里 `Promise.all` 发出的嵌套调用、并行的子 Agent，它们的钩子（包括会弹界面的 PreToolUse 用户钩子）也靠它排队。共享与否由宿主决定（ext-subagents 的 `childAgentOptions` 照旧把父的传给子）。

### tau-permissions（新 `src/extension.ts`；`policy.ts`、规则、命令解析不动）

```ts
// 从内核搬来，字段一个不改：
export type RiskLevel = "low" | "medium" | "high";
export type PolicyAction = "allow" | "ask" | "deny";
export interface PolicyDecision { /* … */ }
export interface ToolPolicyCall { /* … */ }
export interface ToolPolicy { assess; deniesTool?; deniesAsks?; forChild? }
export interface ApprovalRequest { /* …含 subagent、detached… */ }
export const ALLOW_ALL_POLICY: ToolPolicy;

declare module "@yophon/tau-kernel" {
	interface Tool {
		/** Self-declared risk the default policy reads for tools it does not classify itself (was kernel Tool.risk). */
		risk?: RiskLevel;
	}
}

/** A tool_call handler's say on the approval step (was ToolCallEventResult.permission): "ask" beats "allow". */
export function votePermission(call: ToolCallEvent, decision: "allow" | "ask"): void;

export interface ToolPermissionsOptions {
	policy: ToolPolicy;
	/** Asks the user (the host's approval UI). Absent: ctx.ui.confirm with the kernel's old wording; neither: denied. */
	ask?: (request: ApprovalRequest) => Promise<boolean>;
	/** Put on every request this agent makes (a subagent's label; a child that outlives the parent's run). */
	marks?: { subagent?: string; detached?: boolean };
}
/** The approval step as an extension: before_tool_execution decides and asks; context drops whole-tool-denied declarations. */
export function createToolPermissions(options: ToolPermissionsOptions): Extension;
```

`createToolPermissions` 的 `before_tool_execution` 处理器把内核原来那一段逐行搬过来：`policy.assess({ toolName, args: input, declaredRisk: tool.risk, toolCallId, cwd })`（`cwd` 现读 `ctx.capabilities?.fs?.cwd`，和原来一样每次读）→ deny 拦下 `Denied by policy: …` → 读 `call` 上的投票（allow 跳过按风险的询问但跳不过 ask 规则，ask 强制询问）→ `deniesAsks()` 拦下 → 询问（`ask` → `ctx.ui.confirm` → 拒绝；等待时 `signal` 触发算拒绝；询问抛错拦下 `approval failed (…)`）→ 放行。所有拒绝文字与现在逐字相同，模型看到的工具结果不变。

### ext-subagents（接 P73）

- `ChildAgentRequest.policy?: (parent: ToolPolicy) => ToolPolicy` 换成 `mode?: PermissionMode`（原来就是从 agent 定义的 `mode` 算出来的）；`label`、`detached` 留着。
- `ParentAgentConfig` 去掉 P73 过渡用的 `policy`、`onApproval`，加 `childExtensions?: (request: ChildAgentRequest) => Extension[]`——宿主在这里给子 Agent 放它的权限扩展；`childAgentOptions` 把这些扩展和"转发父 Agent 工具钩子"的守卫放进子 Agent 的注册表。父钩子的投票自然落在子 Agent 的 `call` 上（同一个事件对象），所以 PreToolUse 对子代理的投票照旧生效。

### CLI

- `workspace.ts`：建 Agent 时不再传 `policy`、`onApproval`；把 `createToolPermissions({ policy: policyFor(mode), ask: onWorkspaceApproval })` 放进这个 Agent 的注册表（策略每个 Agent 一份、规则与审计共享——和 P66 一样）；给 ext-subagents 的 `childExtensions` 写成 `(r) => [createToolPermissions({ policy: parentPolicy.forChild(r.mode), ask: onWorkspaceApproval, marks: { subagent: r.label, detached: r.detached } })]`。
- `hooks-extension.ts`：`tool_call` 处理器里 `return { permission }` → `votePermission(event, permission)`；`worktree-tools.ts` 的 `{ permission: "ask" }` 同样改。PermissionRequest 钩子仍包在 `ask` 外面（`withHookApprovals` 不变）。
- `registerTool(tool, { risk })` 的 8 处 → `registerTool({ ...tool, risk })`。
- `ApprovalRequest` 的 import 从内核改到 tau-permissions（`main.ts`、`modes/repl.ts`、`modes/rpc.ts`、`server/requests.ts`、`audit.ts` 等）；`protocol` 包只改注释。
- 常驻服务（`server/thread.ts`）的 `onApproval` → 该线程 Agent 的 `createToolPermissions({ ask })`。

## 数据/格式

会话格式不变（审批从来不写会话）。CLI 的审计日志、hub/ACP/手机端的审批请求字段不变。

## 行为变化（要用户知道的）

- **整工具拒绝规则**（如 `deny: ["Bash"]`）：原来内核把这个工具从激活集合里拿掉——不声明、调用报 `Unknown tool: X`、`getActiveTools()` 不列它。现在由权限扩展的 `context` 处理器把它的声明从每次请求里去掉，模型照样看不到；但会话里的 system 消息会记下这个工具的声明（和被 `prepareLoadout` 隐藏的工具一样），模型硬要调用时拿到的是 `Denied by policy: …`（规则原文）而不是 `Unknown tool`，`getActiveTools()` 会列出它。
- **没有宿主审批回调时的界面确认**改走 `ctx.ui.confirm`：宿主若用 host-ext 给 `ui` 加了 `ui_prompt_start/end`，这类确认框现在也会被括起来（原来内核直接用未装饰的 `ui`）。CLI 始终给 `ask`，不受影响。
- 第三方宿主原来传 `AgentOptions.policy`/`onApproval` 的，要改成注册 `createToolPermissions(...)`；不注册就是全放行（和 P66 起不传 policy 一样）。

## 范围内

- 内核、tau-permissions、ext-subagents、CLI：见上。
- 测试：内核 10 个涉及策略/审批的测试文件——审批、拒绝、ci、投票、界面回退、中止即拒绝、嵌套调用的 `parentToolCallId`、子 Agent 审批标记这些用例搬进 tau-permissions（经 `createToolPermissions` + 注册表 + Agent 跑，断言不改，只改装配）；内核加 `before_tool_execution` 的用例（顺序在 `tool_call` 与校验之后、拦下时理由原样、不触发执行事件、处理器在预检锁里串行、拿到的是改写后的参数和 `call` 对象）；`abort-preflight`、`nested-calls`、`loop-steps` 里和审批无关的断言不改。CLI 的审批相关测试（`p36`、`p37`、`p40`、`p49-hooks`、`p56/57/58-hub`、`p59-remote`、`p62-resident`、`audit`、`hooks`）断言不改。
- 文档：architecture、decisions（D75；D66 标注被取代的部分；D20、D22-2 的措辞跟着改）、roadmap、CHANGELOG、README（包表、"不给 policy 就全放行"那句）。

## 范围外（明确不做，防蔓延）

- 改权限档位、规则语法、保护路径、危险命令、审计格式。
- 改 `tool_call` 事件本身（拦、改参数、`terminate` 不变）。
- gopan：同步时把它传的 `policy`（它自己的判定）改成一个 `before_tool_execution` 处理器或 `createToolPermissions({ policy })`（一行影响，用户说不急）。tau-freehand 不传 policy，不受影响。

## 验收清单

- [x] 内核源码（注释除外）grep 不到 `ToolPolicy`、`onApproval`、`ApprovalRequest`、`RiskLevel`、`Tool` 上的 `risk`、`deniesTool`、`tool_call` 结果里的 `permission`。
- [x] 内核 `p75.test.ts`：`before_tool_execution` 的位置（`tool_call` 改写之后、校验之后、`tool_execution_start` 之前）、拦下理由原样成为错误结果、不拦就执行、嵌套调用带 `parentToolCallId`、并发嵌套调用的处理器串行（预检锁）。
- [x] tau-permissions：搬来的用例断言不改；六个档位各跑一遍代表性调用的决定与文字；PreToolUse 投票（allow 跳过风险询问、跳不过 ask 规则；ask 强制询问）；ci 的"approval required … and …"；没有 `ask` 时走 `ctx.ui.confirm`，都没有时拒绝；等待审批时中止算拒绝；整工具拒绝的工具不出现在请求声明里、调用被拒；子 Agent 按 `mode` 收紧、审批带 `subagent`/`detached`。
- [x] CLI 审批相关测试断言不改；`/permissions`、Shift+Tab 切档立刻生效于下一个调用。
- [x] e2e（真 CLI，mock 模型，临时 HOME）：supervised 下写文件弹审批、拒绝后模型拿到原文字；accept-edits 下工作区内编辑不问、保护路径仍问；ci 下要问的直接拒；bypass 全放行；hub（`tau serve`）里审批请求经 `thread/approve` 往返；子代理（定义 `mode: read-only`）写文件被拒。
- [x] 数字记入实施记录。
- [x] DoD 通用项（见 development.md）。

## 决策（实现后记入 decisions.md）

- D75：内核没有权限和审批的概念。工具预检只剩通用钩子：`tool_call`（拦、改参数）和新增的 `before_tool_execution`（参数最终且合法之后、执行之前，可拦）。策略、档位、规则、风险、投票、询问、界面回退、子 Agent 收紧与标记全在 `@yophon/tau-permissions` 的 `createToolPermissions` 和宿主里。`preflightLock` 作为钩子串行的通用机制留在内核。取代 D66 中"接缝与审批通道留内核"的部分。

## 设计选择（已定，2026-12-10 用户「同意」，按推荐）

1. **外部权限挂在哪个钩子上。**
   - **已定 A：内核加一个通用钩子 `before_tool_execution`**（推荐项）（上面的草案）。外部判定看到的正好是现在策略看到的东西：所有 `tool_call` 处理器改写、投票之后，校验通过的最终参数。判定顺序、拒绝文字、和用户钩子投票的配合都能一字不差地保持，不依赖扩展的注册顺序。代价是内核多一个事件（约 40 行）。
   - **B：只用现有的 `tool_call`**，内核不加事件，但要把参数校验挪到 `tool_call` 处理器之前（pi 的顺序），处理器改写后再校验一次。代价：权限扩展必须是最后一个注册的 `tool_call` 处理器才能看到别的处理器的改写和投票——之后加载的扩展（`/reload`、用户扩展）若再改参数，权限判定看到的就是改之前的参数；另外 PreToolUse 用户钩子对参数不合法的调用不再触发。

## 风险与开放问题

- 第三方扩展原来用 `registerTool(tool, { risk })`、`tool_call` 返回 `permission` 的要改（迁移表见 CLI 一节）；类型上 `risk` 字段要 import 过 tau-permissions 才有。仓库内只有 CLI 在用。
- 权限扩展必须注册进每个要受控的 Agent 的注册表；漏了就是全放行。CLI 的每个 Agent（含常驻服务的线程、子代理）都在装配处加，验收清单逐一覆盖。

## 项目信任（2026-12-10 追加范围，没做，留给下一阶段）

实施中追加：内核里还有"项目信任"——`AgentOptions.isProjectTrusted`、`ctx.isProjectTrusted()`，内核只把宿主的判断透传给扩展（ext-resources 决定加不加载项目资源、ext-subagents 决定读不读项目的 agent 定义），按"内核不该有安全概念"也该搬到宿主层。

这次没做，原因：宿主插口（P71 的 `HostExtensionPoints`）只能在扩展 setup 时往它的 api 上加成员，`decorateUi` 只能包 `ctx.ui`；`isProjectTrusted` 是运行时读的（`/reload` 会重新判定），要么给插口加"往 ctx 上加宿主成员"的新机制，要么改成宿主事件或 setup 时交给扩展的读取函数，两个读它的扩展跟着改、要不要依赖 tau-host-ext 也得定。这是一个独立的设计，塞进 P75 会拖长它，单独立项。

## 估算（未实测，接 P74 的估算）

| | P74 后（估） | P75 后（估） |
|---|---|---|
| 内核源码 | 约 9,050 行 | 约 8,830 行 |
| 内核公开导出 | 约 273 | 约 268（去 7 个、加 2 个） |
| 只引入 `Agent` 的打包 | 约 79 KB | 约 77 KB |

三个阶段合计（估）：内核 10,004 → 约 8,800 行，公开导出 288 → 约 268，只引 Agent 的打包 88.7 → 约 77 KB。

## 实施记录（2026-12-10）

- **内核**：删掉 `policy.ts`；`AgentOptions.policy`/`onApproval`、`Tool.risk`、`registerTool` 的第二个参数、`ToolCallEventResult.permission`、`tool-state` 里整工具拒绝对激活工具的过滤、`tool-batch` 里的判定与询问（`uiApprovalHandler`、`awaitApproval`）一并去掉。新增 `before_tool_execution`（`BeforeToolExecutionEvent`、`BeforeToolExecutionEventResult`，`ExtensionRegistry.runBeforeToolExecution` 取第一个拦下的理由），在校验之后、`tool_execution_start` 之前，在预检锁里；拦下时理由原样成为错误结果，不发执行事件，不带 terminate。`preflightLock` 留在内核。
- **tau-permissions**：新文件 `types.ts`（从内核搬来的 `ToolPolicy`、`ToolPolicyCall`、`PolicyDecision`、`PolicyAction`、`ApprovalRequest`、`RiskLevel`、`ALLOW_ALL_POLICY`，以及 `Tool.risk` 的声明合并）和 `extension.ts`（`createToolPermissions({ policy, ask, marks })`、`votePermission`/`permissionVote`、`ToolPermissionsOptions`）。判定、询问、`ctx.ui.confirm` 回退、无处理器时的拒绝、等待时中止算拒绝，逐行照搬原内核，文字不变；整工具拒绝改在 `context_with_system` 上把被拒工具从系统消息的声明里去掉。`policy` 可以是函数，每次调用时读。
- **ext-subagents**：`ChildAgentRequest.policy` → `mode`；`ParentAgentConfig.policy`/`onApproval` 去掉，子 Agent 的权限由宿主经 `childExtensions(request)` 给；父注册表的 `tool_call` 钩子照旧转给子 Agent（投票落在子 Agent 的事件对象上）。
- **CLI**：`workspace.ts` 给初始注册表和每次 `/reload` 的新注册表装 `createToolPermissions`（策略按注册表在 `WeakMap` 里查，`/permissions`、Shift+Tab 换档下一个调用就生效），子 Agent 装 `createToolPermissions({ policy: policy.forChild(request.mode), ask, marks })`；用户钩子（PreToolUse）和 worktree 工具的投票改用 `votePermission`。其余从内核 import 的类型改从权限包 import。
- **测试**：内核新增 `p75.test.ts`（6 个：没有处理器全执行；顺序 `tool_call` → `before_tool_execution` → `tool_execution_start`，看到改写后的参数；参数不合法或已被拦的调用不触发；拦下理由原样、不发执行事件、run 继续；第一个拦下的生效；嵌套调用带 `parentToolCallId` 且被预检锁串行）；内核 `policy-mode.test.ts` 删除，`abort-preflight`、`nested-calls`、`loop-steps`、`p53`、`p71` 改用通用钩子。权限包新增 `p75.test.ts`（12 个）和测试辅助 `with-permissions.ts`；`p66`、`permissions`、`permission-rules`、`policy` 的用例套上权限扩展，断言不改。ext-subagents 的 `p73`、`subagents` 测试和 CLI 的审批相关测试（hooks、p36、p40、p46、p49、hub、remote、resident、TUI 夹具）改装配方式，断言不改。
- **数字**：`packages/kernel/src` 9,044 → 8,839 行（32 → 31 个文件）；公开导出 275 → 270；只引入 `Agent` 的打包 63.2 → 61.5 KB。
- **e2e**（真 CLI，mock 模型，临时 HOME，脚本不入库）：`-p` 下 supervised 写文件 → `Denied by policy: approval required (medium-risk tool call in supervised mode), but no approval handler is available`；accept-edits 下工作区内写文件直接执行、写 `.git/config` 仍要问（无界面 → 拒）；ci 下 `curl … | sh` → `… and ci mode never asks`；bypass 写文件执行；`~/.tau/settings.json` 里 `deny: ["Bash"]` 时请求的工具声明里没有 bash（powershell、monitor 也没有），调用 bash 被拒（`Denied by policy: Bash (deny rule in ~/.tau/settings.json)`），对照组声明里有 bash 且执行；autonomous 父 Agent 下定义了 `mode: read-only` 的子代理写文件被拒（`… in read-only mode`）。交互审批走 `--mode rpc`：supervised 写文件时客户端收到审批 `select`（标题 `write wants to run: out.txt (medium risk). "Always allow" = Allow all edits this session`），回 Deny → 模型拿到 `Denied by policy: approval declined (medium-risk tool call in supervised mode)`、文件没写；回 Allow once → 写入。hub 的 `thread/approve` 往返由 `smoke:web`（"approved a write"）和 hub 测试覆盖。没装权限扩展时全放行由内核和权限包的 `p75.test.ts` 覆盖。
- **DoD**：`npm run check` 通过（biome、类型、纯度、结构、依赖钉版本、shrinkwrap）。`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:web` 通过；`smoke:quickjs:mcp` 打印 passed 后退出时报 libuv 断言、退出码 127，两次都这样，即技术债 #40（Windows 上 `process.exit` 时的 `UV_HANDLE_CLOSING`），与本阶段无关。`npm test` 1576 个：1561 过、4 跳过、11 失败——TUI 的等待超时（技术债 #41：todo-memory 2、tui-app 1、tui-p34-view 1、tui-p34 1、tui-p38-review 1、tui-p55 4）和 `p44-loop` 一个计时断言（"the deadline stops it with one notice"）；这 7 个文件单独重跑全部通过（15 + 10 + 14 + 10 + 18 + 18 + 5）。
- **和规格书的出入**：
  1. `Tool.risk` 的声明合并不止权限包一处：tools、ext-codemode、ext-lsp、ext-memory、ext-tool-search、ext-web、ext-mcp-http 都给自己的工具标了 `risk`，而它们不依赖权限包（tools 还会成环，权限包依赖 tools），所以各自带一份同样的 `declare module "@yophon/tau-kernel"` 声明。规格书以为仓库里只有 CLI 在用。
  2. CLI 的 `server/thread.ts` 没改：审批处理器照旧经 `WorkspaceSpec.onApproval` 交给 workspace，由 workspace 装进权限扩展。
  3. CLI 按注册表查策略（`WeakMap<ExtensionRegistry, PermissionPolicy>`），因为 `/reload` 会换注册表和策略；规格书只写了"每个 Agent 的装配处加"。
  4. `createToolPermissions` 的 `policy` 可以是函数（每次调用读），规格书写的是对象。
  5. 项目信任没做，见上面"项目信任"一节。
- **提交与 CI**：提交 `476f915`（硬规则 6）已推送；CI run 48743492185 全绿：gate（ubuntu node 22、ubuntu node 24、windows node 22）、dialects、smoke。
