# Phase 117：易用性测试暴露的接口问题 规格书

> 状态：已完成（2026-12-15）。用户确认：「可以，到时候你直接开，去做吧」
> 对应 roadmap 阶段：Phase 117

## 目标

2026-12-15 做了一次易用性测试：两个不带任何项目上下文的子代理各扮演一名外部开发者，只从 README 出发，一个把 tau 嵌进 Node 程序做便签助手，一个写带后台任务的扩展。两边都做完了，但测出一批"代码能编译、能跑、行为却不是作者以为的那样"的地方。本阶段把其中属于接口和行为的问题改掉，让 P119 的文档描述的是改对之后的行为。

完成后，嵌入方和扩展作者照着最直接的写法写，不会再碰到下面这些情况：重试装了却不生效、处理器抛错让运行中断、取消后残留的审批提示吃掉下一句输入、扩展没装上却没有任何报错、带工具的标准组合不经审批就执行。

## 参照

| 来源 | 读后结论 |
|---|---|
| 易用性测试 A、B 的报告（2026-12-15，对象是提交 `b6f5c70`） | 问题清单的来源。每条在下面标了出处 |
| pi `ExtensionRunner` | 处理器抛错一律捕获后作为扩展错误交给监听者，不向调用方抛。本阶段第 1 条照此统一 |
| Astra 6.3 的仓库核查（2026-12-15） | `tau-ext-mcp` 与 CLI 的协议探测默认值不一致；裸内核未装权限扩展时默认放行 |

## 接口草案

### 1. 通知类处理器的异常一律隔离

现状（`extensions.ts` 的 `dispatch()`）：没装错误接收器时，`agent_start`、`turn_start`、`turn_end`、`agent_end`、`agent_settled` 等通知类处理器的异常直接从 `prompt()` 抛出，装了才隔离。`architecture.md` 和 `development.md` 写的是"逐个隔离，没有 sink 时进 `registry.unhandledErrors`"。

改成文档写的那样：通知类处理器的异常一律不改变运行，装了接收器交给接收器，没装记进 `registry.unhandledErrors`。理由是运行的走向不应取决于宿主有没有装一个诊断用的回调；工具执行类通知从 P92 起已经是这个行为。

要处理器的返回值才能往下走的事件（`input`、`before_agent_start`、`context`、`message_end`、`tool_call`、`before_tool_execution`、`tool_result` 等）不在此列，各自保持现有语义。实现时按事件逐个核对，把结果整理成一张表写进规格书的实施记录，P119 的"出错时的行为"一页直接用它。

### 2. 加载失败可以直接抛

```ts
static async load(extensions, options?: { host?: ...; strict?: boolean }): Promise<ExtensionRegistry>
```

`strict: true` 时，任何一个扩展装配失败就释放已装上的全部扩展并抛 `TauError("invalid_extension")`，消息里列出每个失败扩展的名字和原因，`cause` 是第一个错误。默认仍是现有行为（记进 `loadErrors`，其余照常加载），CLI 加载用户扩展靠它容错。`@yophon/tau-assembly` 的 `Assembly.load()` 增加同名选项并透传。

### 3. 测试用的模型通道

新入口 `@yophon/tau-kernel/testing`，不被其他入口引用，不进它们的体积：

```ts
/** 一步回复：一段文字、若干工具调用、一次失败，或根据请求现算。 */
export type ScriptedMessage =
	| string
	| { text?: string; toolCalls?: readonly { name: string; arguments?: Record<string, unknown>; id?: string }[] }
	| { error: string };
export type ScriptedReply = ScriptedMessage | ((request: TransportRequest) => ScriptedReply | Promise<ScriptedReply>);

export interface ScriptedTransport extends ChatTransport {
	/** 已收到的请求，按顺序。 */
	readonly requests: readonly TransportRequest[];
	/** 还没用掉的步数。 */
	readonly remaining: number;
}

export function scriptedTransport(replies: readonly ScriptedReply[], options?: { chunkSize?: number }): ScriptedTransport;
/** 补齐 AssistantMessage 的必填字段。 */
export function assistantMessage(reply: ScriptedMessage): AssistantMessage;
```

文字按 `chunkSize` 切成多个增量发出（默认整段一次）。剧本用完后再被请求时，通道调用本身抛 `TauError("invalid_state")`，消息说明第几次请求没有对应的回复；不在流里抛，否则会被循环记成一条失败的回复，运行“正常结束”，写错剧本的人不容易发现。取消信号在两个增量之间检查，取消后以 `aborted` 结束。

### 4. 审批提示收到取消信号

```ts
ask?: (request: ApprovalRequest, signal?: TauAbortSignal) => Promise<boolean>;
```

`createToolPermissions` 与 `AssemblyPermissions` 的 `ask` 多收一个参数：本次工具调用的取消信号。宿主用它收回还挂着的提示。等待期间被取消的调用，结果文字由 `approval declined` 改成 `approval cancelled`，和用户明确拒绝分开。

### 5. 标准组合默认带审批

`createAssembly()` 不给 `permissions` 时，默认装上审批步骤，策略是 `createDefaultPolicy({ mode: "supervised" })`：需要确认而没有人可问（既没有 `ask` 也没有 `ctx.ui`）时拒绝。`permissions: false` 显式关闭。

理由：内核只提供机制，不带策略，这一点不变；装配包是"标准组合"，标准组合应该是安全的那个。拒绝时的结果文字要让第一次碰到的人知道怎么办（给工具标 `risk: "low"`，或提供 `ask`，或换档位）。

### 6. `tau-ext-mcp` 默认先探测新版协议

`McpExtensionOptions.protocolNegotiation` 的默认值由 `"legacy"` 改成 `"auto"`，和 CLI 一致。

### 7. 报错文案

`stale_extension` 的文案把"换了 Agent（交接）"和"换了注册表（重载）"、"扩展被卸载"、"装配失败"分开说，并指出处理器里该用 `ctx.writer`。

### 8. 快速开始的错误处理

两份快速开始里"见到出错的回复就 `throw`"改成在 `agent_end` 判断最终结果。这一条不改代码，但要加一条回归测试：装了重试扩展、前两次请求失败、第三次成功时，照快速开始写法的宿主拿到的是成功的回答。

## 数据/格式

不涉及持久化格式。

## 范围内

- 上面 1 至 8 条，各带回归测试。
- 受影响的现有文档当场改对（`architecture.md` 的错误隔离、`development.md` 硬规则 10、`permissions.md`、`connectors.md`、两份快速开始、`migration.md`）。
- `CHANGELOG.md`、`decisions.md`、`roadmap.md` 归档。

## 范围外（明确不做，防蔓延）

- **换会话时旧会话的后台任务**（结果丢失、扩展无从得知会话被换走、闭包状态跨会话、不登记就不等）。这是设计问题，方案单独给用户看过再做，可能成为 P117 的第二部分。
- 新的文档页面、示例和各包 README（P119）。
- 结构化输出、OpenTelemetry 适配、MCP 任务等新功能（记入路线图）。
- 工具上的 `risk` 字段改名。它在没装权限扩展时不起作用是有意的，P119 在文档里写明。

## 验收清单

- [x] 第 1 条：`agent_start`、`turn_start`、`turn_end`、`agent_end`、`agent_settled` 的处理器抛错，装与不装接收器两种情况下 `prompt()` 都正常完成，错误分别到达接收器和 `unhandledErrors`
- [x] 第 2 条：`strict: true` 下重复提供同一个服务键的两个扩展让 `load()` 抛错，先装上的扩展的 `onDispose` 被调用
- [x] 第 3 条：`scriptedTransport` 驱动 `Agent` 和 `runLoop` 各跑通一次文字、工具调用、失败、取消；`npm run smoke:pack` 能从打包产物导入 `@yophon/tau-kernel/testing`
- [x] 第 4 条：审批等待期间取消，`ask` 收到的信号已触发，结果文字是 `approval cancelled`
- [x] 第 5 条：`createAssembly()` 不给 `permissions` 时，没标风险的自定义工具被拒绝且文字说明怎么办；标了 `risk: "low"` 的直接执行；`permissions: false` 时都直接执行
- [x] 第 6 条：不传 `protocolNegotiation` 时第一条请求是 `server/discover`
- [x] 第 8 条：重试两次后成功，按新的快速开始写法得到成功结果
- [x] 内核体积：`Agent`、轻量循环、无工具组合三行各不超过现值加 1%
- [x] DoD 通用项（见 development.md）

## 风险与开放问题

- 第 1 条可能让现有测试里"靠处理器抛错中断运行"的断言失败，逐个判断是测试该改还是那个事件其实不属于通知类。
- 第 5 条改变 `createAssembly()` 的默认行为。CLI 自己传 `permissions`，不受影响；仓库内其余调用方逐个核对。gopan 的 vendor 停在 P63，同步时按 `migration.md` 处理。

## 实施记录

2026-12-15 完成。内核部分、权限装配 MCP 部分、CLI 审批部分各由一个子代理按文件范围实现，主代理统一跑门禁、审偏差、归档。

### 验证

| 项目 | 结果 |
|---|---|
| `npm run check` | 通过（类型 29 个工程、纯度、结构 332 个源文件、依赖、shrinkwrap） |
| 全量测试（`node --test --test-concurrency=3`，Windows，Node 24.18.1） | 2,215 项，2,211 通过，4 跳过，0 失败。P116 结束时是 2,138 项，新增 77 项 |
| 冒烟 | `smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:weapp`、`smoke:browser:runtime`（Edge）、`smoke:pack`（含从 tarball 导入 `./testing`）本机通过。`smoke:web`、TUI 两种模式由 CI 覆盖 |
| CI | 提交 `9f5904d`，[运行 49498562515](https://github.com/yophon/tau/actions/runs/49498562515) 五项全绿（Windows Node 22、Ubuntu Node 22 和 24、smoke、dialects） |
| e2e | 真实 `tau serve --listen stdio` 与 `tau --repl` 各一条：等审批的调用被取消后提示收回、迟到的“总是允许”不保存规则、REPL 下一行输入成为 steering |

体积（esbuild 压缩 ESM，字节 / gzip 9），改前是 P116 的数字：

| 组合 | 改前 | 改后 |
|---|---:|---:|
| Agent | 74,387 / 22,942 | 74,548 / 23,016（+0.22%） |
| registry | 31,663 / 10,195 | 32,576 / 10,539 |
| custom without tools | 46,706 / 14,511 | 46,867 / 14,583（+0.34%） |
| loop | 22,721 / 7,785 | 22,721 / 7,785 |
| loop with fixed tools | 35,467 / 11,530 | 35,467 / 11,530 |

`Agent` 等五行各多的 161 字节是交接那句报错文案变长；`registry` 多的 913 字节没有逐项量，来源是 `strict` 和另外三句文案。

### 处理器抛错时的行为（第 1 条）

每一行由 `packages/kernel/test/handler-isolation.test.ts` 在装与不装错误接收器下各跑一次，两次除“错误去向”外必须完全相同。“报告”指：装了接收器交给接收器，没装进 `registry.unhandledErrors`。

| 事件 | 处理器抛错后运行怎样 | 错误去了哪里 |
|---|---|---|
| `agent_start`、`turn_start`、`message_start`、`message_update`、`agent_end`、`agent_settled` | 运行照常完成，后面的处理器照跑 | 报告 |
| `turn_end`、`agent_before_settle` | 运行照常完成；抛错的处理器算没有结果，其余处理器的结果仍生效 | 报告 |
| `tool_execution_start`、`tool_execution_update`、`tool_execution_end` | 工具照常执行，结果不变 | 报告 |
| `session_start`、`session_shutdown`、`session_info_changed` | 发起通知的调用正常返回，后面的处理器照跑 | 报告 |
| `model_select`（切换之后） | 模型已切换，`setModel()` 正常返回 | 报告 |
| `tool_call`、`before_tool_execution` | 运行继续；该调用不执行，后面的处理器不跑 | 报告，并成为给模型的错误结果 `Tool call blocked: a <事件> handler failed (<消息>)` |
| `tool_result` | 工具已执行一次、不重跑；运行继续；后面的处理器不跑 | 报告，模型看到“已运行、输出处理失败已隐去”的错误结果，不带原输出和异常文字 |
| `input`、`before_agent_start` | `prompt()` 抛出，对话为空，Agent 回到空闲 | 从 `prompt()` 抛出，不报告 |
| `context`、`context_with_system`、`prepare_request` | `prompt()` 抛出；用户消息已入日志，没有回复；Agent 空闲 | 从 `prompt()` 抛出，不报告 |
| `message_end` | `prompt()` 抛出；正在提交的那条消息不入日志 | 从 `prompt()` 抛出，不报告 |
| `model_select`（切换之前） | `setModel()` 抛出，模型不变 | 从 `setModel()` 抛出，不报告 |

宿主和扩展自定义事件的 `notify`、`guarded` 与第一行相同（`guarded` 抛错的处理器算没有结果）。

### 与规格书的偏差

- **第 1 条的范围比规格书写的大。** 除内核通知事件外，`turn_end`、`agent_before_settle` 两个边界和自定义事件的 `notify`、`guarded` 一并统一；切换之后的 `model_select` 也改成只报告。`RegistryTracer.agentStartFailed` 不会再被调用，删除。
- **改了四处现有断言**（`hf-loop`、`p71`、`p78a`、`p81`）：前两处原本断言“没装接收器时通知会抛”，按新行为改；`p78a` 拆成两条，保留“钩子抛错时关闭通道”这条给自己组装端口的宿主；`p81` 的中断手段从 `turn_start` 抛错换成 `message_end` 抛错，其余断言未动。
- **第 2 条**：`strict` 全部试完再抛（消息要列出每个失败）；可选子扩展失败不算。`Assembly.load` 的 `strict` 是把普通扩展当必需项，在第一个失败处就抛。
- **第 3 条**：类型名按内核实际情况是 `TransportRequest`、`ScriptedMessage`；剧本用完时从通道调用本身抛错，不在流里抛。
- **第 4 条**：新增导出类型 `ApprovalHandler`。范围扩大到 CLI：等审批的调用被取消而整轮没中断时（`/tasks stop` 停掉后台子代理、codemode 脚本超时），常驻服务的审批请求一直挂着、迟到的“总是允许”仍保存规则，REPL 的提示吃掉下一行输入。两条都先复现再修；审计新增 `cancelled` 类别。
- **第 5 条**：`AssemblyPermissions.policy` 改成可选；`permissions` 是函数且返回 `undefined` 时按默认处理（返回 `false` 才关闭），避免漏写返回值就悄悄变成不审批。“没有人可问”的提示句加在权限包，直接用 `createToolPermissions` 的宿主也能看到。
- **第 6 条**：只改了 `createMcpExtension`。`McpClient`、`createMcpServers` 仍默认旧握手，留给上层决定；`createHttpMcpExtension` 没有这个选项（技术债 #56）。顺带修了一个改默认值后暴露的问题：探测期间关闭会话会把 stdio 服务器再起一遍。
- **第 8 条**：没有给事件加“将被重试”的标记。当时按实测的四种情况（重试后成功、重试用尽、没装重试时失败、工具调用后回答）定为“看 `agent_end` 的最后一条消息”。P119 的事实核查指出这不够：整批工具都要求结束时最后一条是工具结果，扩展可以追加自定义消息，一次提问也可能有多次 `agent_end`。已改成“记下最后一个 `assistant_message` 事件，事件流结束后看它的 `stopReason`”，回归测试补了工具要求结束的情况。

### 没做和新登记的

- 换会话时的后台任务：按范围外处理，两个方案已给用户，见路线图。
- 技术债 #56 至 #60。
- `ext-subagents` 的两个测试文件要约 120 秒才退出（测试里的 `sleep` 定时器配上通道默认的 120 秒停顿超时，文件自 2026-12-10 未改），与本阶段无关，P118 顺手修。
