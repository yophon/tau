# 协议与规范支持一览

这一页列出 Agent 生态里通行的协议和规范，tau 各实现到了什么程度、在哪个包里、还缺什么。评估 tau 能不能接进你现有的工具链，或者想知道某个协议特性能不能用时查这一页。

“支持程度”一列的写法：**完整**表示规范里这一项的客户端行为都实现了；**部分**表示能用但有缺口，缺口写在最后一列；**没有**表示代码里不存在。钩子、子代理、斜杠命令、指令文件没有统一的正式规范，这几项写**有**，范围在后面说明。每一格写的是代码里实现了什么，“在哪里”一列给出位置；和具体的 MCP 服务、编辑器对接的实际效果没有逐个测过。

## 总览

| 协议或规范 | 是什么 | 支持程度 | 在哪里 | 主要缺口 |
|---|---|---|---|---|
| MCP（Model Context Protocol） | 让 Agent 使用外部服务提供的工具、资源和提示词的协议 | 部分：tau 是客户端，细分见下一节 | `tau-ext-mcp-http`、`tau-ext-mcp` | 没有采样、异步任务、带界面的扩展、服务端 |
| Agent Client Protocol（ACP） | 编辑器和 Agent 之间的协议，让 Agent 出现在编辑器的面板里 | 部分：协议版本 1 的 Agent 一侧，细分见下文 | `tau-cli`（`tau --mode acp`） | 不经编辑器读写文件，不用编辑器的终端，认证是空实现 |
| A2A（Agent2Agent） | Agent 之间互相发现和委派任务的协议 | 没有 | — | 全部 |
| Agent Skills（`SKILL.md`） | 用带说明的 Markdown 文件给 Agent 增加按需加载的技能 | 部分：发现、校验、列进系统提示词供模型按需读取、手动调用 | `tau-ext-resources`；目录约定在 `tau-cli` | 不读 `.claude/skills`；说明文件头里只认 `name`、`description`、`disable-model-invocation`，其他字段（如 `allowed-tools`）被忽略 |
| `AGENTS.md` 等指令文件 | 放在项目里、每次对话都生效的说明文件 | 有（在 CLI 里） | `tau-cli` | 只在 CLI 里，没有作为库导出；不支持在文件里引用别的文件 |
| 钩子 | 在运行的固定时刻执行用户配置的命令 | 有（在 CLI 里）：22 种事件 | `tau-cli` | 只在 CLI 里；处理器只有命令和 HTTP 两种 |
| 子代理 | 把任务交给有独立上下文的子 Agent | 有 | `tau-ext-subagents` | 子 Agent 不能再派子 Agent；子 Agent 和父 Agent 在同一个进程里 |
| 斜杠命令 | 用户输入 `/名字` 触发的命令 | 有（需要宿主提供命令表） | `tau-host-ext`（`./commands`）；模板在 `tau-ext-resources` | 内核本身没有命令的概念，不带界面的嵌入要自己接 |
| LSP（Language Server Protocol） | 编辑器和语言服务器之间的协议，提供诊断和代码导航 | 部分：tau 是客户端，提供诊断和 9 种导航操作 | `tau-ext-lsp` | 没有重命名、代码操作、格式化、补全 |
| OpenTelemetry | 追踪、指标、日志的通用标准 | 没有 | — | 内核有自己的进程内追踪（`createTracer`），产出的不是 OpenTelemetry 格式，没有导出器 |
| AG-UI | Agent 和前端界面之间的事件协议 | 没有 | — | 全部 |
| 结构化输出 | 要求模型的回复符合给定的 JSON Schema | 没有 | — | 四种模型协议都不发送相应的请求参数 |
| 提示词缓存 | 让模型服务缓存请求的固定前缀，降低费用和延迟 | 部分 | `tau-providers` | 只有 Anthropic 协议会主动打缓存标记；不能选缓存时长；其他三种协议不发任何缓存相关的参数，只读取服务端在用量里报告的缓存数 |
| 操作系统级沙箱 | 用操作系统机制限制 Agent 执行的命令能访问什么 | 没有 | — | 没有操作系统层面的隔离，命令以当前用户的权限运行。防护在 tau 这一层：权限规则和审批决定一个调用能不能执行；CLI 还会从命令的环境变量里去掉密钥 |

## MCP 细分

tau 只实现 MCP 的客户端一侧。协议核心在 `@yophon/tau-ext-mcp-http`（纯 ES，任何环境都能跑），`@yophon/tau-ext-mcp` 在它上面加了 stdio 传输和 OAuth 登录（需要 Node）。CLI 里怎么配置见[连接外部服务](../cli/connectors.md)。

下表写的是协议核心（`createMcpServers()`）和 Node 入口（`createMcpExtension()`）的能力。纯 ES 包的简化入口 `createHttpMcpExtension()` 有五个选项：服务列表、`platform`、状态回调、是否保持通知流，以及是否探测 `2026-07-28`（`protocolNegotiation`）。工具、资源、提示词和固定请求头可用，征询、根目录和 OAuth 没有对应的选项。在浏览器或小程序里要用这几项，直接调用 `createMcpServers(options)`：必填的是 `servers`、`platform`、`clientInfo`（`{ name, version }`，报给服务端的客户端名）和 `createTransport`（为一个服务配置返回一个传输层，HTTP 用 `new StreamableHttpTransport({ url, platform, headers })`）；`elicit`、`roots`、`protocolNegotiation` 等是可选项。它返回 `{ extension, connect, close }`：`extension` 加载进注册表，`connect()` 发起连接（宿主发了 `session_start` 时会自动连，没发就要自己调一次），`close()` 断开全部连接。

| 能力 | 支持程度 | 说明 | 主要缺口 |
|---|---|---|---|
| 协议版本 | 完整 | 握手时提出 `2025-11-25`，接受服务端选择 `2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`。`protocolNegotiation` 为 `"auto"` 时先用 `server/discover` 探测 `2026-07-28`（无握手、每个请求自带版本和能力），对方明确表示不支持时退回握手。HTTP 上探测超时、鉴权失败（401/403）和服务端故障（5xx）不算“不支持”，这次连接按失败处理；服务端列出的版本里没有 tau 支持的，连接报错 | 无。`"auto"` 是 `tau-ext-mcp` 和 CLI 的默认值；纯 ES 的 `createHttpMcpExtension()` 默认 `"legacy"`（只握手），因为弱网下探测超时会让连接失败 |
| 工具 | 完整 | 分页列出、调用、进度通知、取消、列表变化后重新注册；工具以 `mcp__<服务名>__<工具名>` 注册，名字里字母、数字、下划线以外的字符换成 `_`，过长或者替换后重名时末尾换成一段哈希；支持输出结构（`outputSchema` 和 `structuredContent`）；可以按服务端的标注调高风险等级 | 无 |
| 资源 | 部分 | 列出资源和资源模板、读取资源，通过 `list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource` 三个工具交给模型；输入框里的 `@服务名:地址` 引用；列表变化通知 | 没有单个资源的更新订阅（`resources/subscribe`） |
| 提示词 | 完整 | 列出和获取；每个提示词注册成 `/mcp__<服务名>__<提示词名>` 命令（名字里不能出现在命令里的字符换成 `_`，替换规则和工具名的不同，连字符保留） | 要宿主的 `api` 上有 `registerCommand`（由 `@yophon/tau-host-ext` 的命令表提供），没有时提示词不会被注册 |
| 向用户征询（elicitation） | 完整 | 表单和网址两种方式。宿主通过 `elicit` 选项提供处理函数，签名是 `(request, { ui, signal })`。`elicitWithUi(request, ui, signal, openUrl?)` 用对话框实现了一份，两者参数不同，要包一层：`elicit: (request, { ui, signal }) => elicitWithUi(request, ui, signal, openUrl)` | 宿主不提供处理函数时不声明这项能力。`elicitWithUi` 没有拿到 `openUrl`（打开网址的函数）时，网址方式的征询只能拒绝 |
| 根目录（roots） | 部分 | 回答服务端的 `roots/list`。`tau-ext-mcp` 把 `cwd` 选项作为唯一的根目录 | 根目录变化时不通知服务端 |
| 采样（sampling） | 没有接通 | `McpClient` 能把 `sampling/createMessage` 分发给用 `setRequestHandler()` 注册的处理函数，但扩展没有注册，也不向服务端声明这项能力 | 没有把请求接到模型上 |
| 传输方式 | 完整 | stdio（`tau-ext-mcp`）和 Streamable HTTP（`tau-ext-mcp-http`：会话编号、流式响应、可选的常驻通知流）。响应流中途断开时：握手协议下，服务端给过事件编号并且平台有 `sleep`，就按事件编号续传；`2026-07-28` 下不续传，把这个请求重新发一次 | 没有已废弃的 HTTP+SSE 传输 |
| 鉴权 | 部分 | 请求头里的固定令牌在两个包里都能用。OAuth 在 `tau-ext-mcp`：授权码流程加 PKCE、受保护资源和授权服务器的元数据发现、动态客户端注册、令牌刷新、预先配置的客户端编号和密钥。服务端要求更大的权限范围时不会自动弹出授权：这次连接以“需要授权”失败，要求的范围被记下来，用户下次登录（CLI 里是 `tau mcp login`）时一并申请 | 没有“用网址当客户端身份”的注册方式（Client ID Metadata Document）：流程代码里留了接口，但公开入口和 CLI 配置都不设置它。纯 ES 的包里没有 OAuth 流程，宿主要通过 `McpAuth` 自己供应令牌 |
| 异步任务（tasks） | 没有 | — | 全部 |
| 带界面的扩展（MCP Apps） | 没有 | 列资源时会把 `ui://` 开头的界面资源过滤掉 | 全部 |
| 注册表（registry） | 没有 | 不会从任何注册表发现服务。服务列表由调用方给：库里是 `servers` 选项；CLI 里是配置文件，加上编辑器（ACP）或其他客户端在打开会话时带来的列表 | 全部 |
| 参数补全、日志级别 | 没有 | — | 全部 |
| 把 tau 暴露成 MCP 服务 | 没有 | — | 全部 |

## Agent Client Protocol 细分

`tau --mode acp` 通过标准输入输出说 ACP，实现的是协议版本 1 的 Agent 一侧。用法见[程序化驱动](../cli/automation.md)。

| 能力 | 支持程度 | 说明 |
|---|---|---|
| 初始化 | 完整 | 返回 `protocolVersion: 1`；声明支持加载会话、图片和嵌入内容的输入、HTTP 方式的 MCP 服务。嵌入的资源只取文字内容，资源链接变成一个 `@路径` 引用 |
| 会话 | 完整 | `session/new`、`session/load`（回放历史；用户消息只回放文字，图片不回放）、`session/resume`、`session/list`、`session/close` |
| 提问与取消 | 完整 | `session/prompt`、`session/cancel`、`$/cancel_request`。后者只对进行中的 `session/prompt` 请求有效，效果和 `session/cancel` 一样是停掉当前这一轮；其他请求不能单独撤回 |
| 流式更新 | 完整 | 正文、思考、工具调用及其进度、计划、可用命令、当前模式、配置项、会话信息。用户消息只在两种情况下发：回放历史，以及别的客户端（终端、手机）在同一个会话里提问；编辑器自己提交的提问不回送。编辑器在初始化时声明了 `session.notices`、`session.compaction` 时，还会收到提示（`notice`）和压缩进度（`compaction_update`） |
| 审批 | 完整 | 工具调用的审批通过 `session/request_permission` 询问编辑器，选项是允许一次和拒绝；这个调用可以设成以后都放行时多一个“始终允许”（涉及受保护路径等情况没有） |
| 对话框 | 部分 | 扩展和工具向用户提问时，编辑器声明支持表单就用 `elicitation/create`；否则确认和单选借用 `session/request_permission`，其他种类的对话框按取消处理。借用的办法要求会话已经建好，会话还在打开过程中的提问也按取消处理 |
| 模式与配置 | 完整 | `session/set_mode`（权限档位）、`session/set_config_option`（权限档位、模型、思考级别） |
| 编辑器带来的 MCP 服务 | 部分 | 接受 stdio 和 HTTP 两种，不接受 SSE |
| 经编辑器读写文件（`fs/*`） | 没有 | 工具直接读写会话所在机器的磁盘。成功的 `edit` 和 `write` 以差异的形式发给编辑器显示（`write` 不带原内容）；其他工具的改动，比如 `apply_patch` 和命令，只发文字结果 |
| 编辑器的终端（`terminal/*`） | 没有 | 命令在 tau 自己的 Shell 里运行 |
| 认证 | 空实现 | `authMethods` 为空，`authenticate` 直接返回成功 |
| 音频输入 | 没有 | 声明为不支持 |

## 几项的补充说明

**Agent Skills。** `@yophon/tau-ext-resources` 扫描技能目录，校验每个 `SKILL.md` 的 `name`（小写字母、数字、连字符，最长 64 个字符，不能以连字符开头或结尾，不能有连续的连字符）和 `description`（必填，最长 1024 个字符），通不过的技能被跳过。通过的技能里，没有标 `disable-model-invocation: true` 的把名字、说明和文件位置列进系统提示词，模型判断任务匹配时用 `read` 工具读全文。所有通过的技能都可以由用户输入 `/skill:<名字>` 手动调用，标了那个字段的也可以。CLI 读的目录是 `~/.tau/skills`、`~/.agents/skills`，以及受信任项目里的 `.tau/skills`、`.pi/skills` 和从当前目录往上到 Git 仓库根目录的各级 `.agents/skills`（不在 Git 仓库里时一直到文件系统根目录）。见[技能与指令文件](../cli/skills.md)。

**指令文件。** 每个目录里按 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md` 的顺序取第一个读得出来的文件（后两个也接受 `.MD` 后缀），读不了的跳过；先读 `~/.tau/`，再从文件系统根目录逐级读到当前目录，同一个文件只算一次，全部附在系统提示词之后。当前目录是嵌在主工作区里的 Git 工作树时，主工作区里被它的同名文件盖住的那份不读。

**钩子。** 22 种事件：`PreToolUse`、`PermissionRequest`、`PostToolUse`、`PostToolUseFailure`、`PostToolBatch`、`UserPromptSubmit`、`UserPromptExpansion`、`Stop`、`StopFailure`、`SessionStart`、`SessionEnd`、`PreCompact`、`PostCompact`、`Notification`、`Elicitation`、`ElicitationResult`、`SubagentStart`、`SubagentStop`、`PreModelSwitch`、`PostModelSwitch`、`DirectoryAdded`、`InstructionsLoaded`。事件名和配置格式是照着 Claude Code 的写的，没有逐项对照它现在的版本。见[钩子](../cli/hooks.md)。嵌入时要在类似的时刻做事，写扩展订阅[扩展事件](events.md)。扩展事件覆盖不了全部钩子：`InstructionsLoaded`、`DirectoryAdded` 这类是 CLI 自己的功能触发的，内核里没有对应的事件。

**子代理。** `subagent` 工具有单个、并行（最多 8 个，同时运行 4 个）、链式（后一步的任务里 `{previous}` 换成前一步的输出）三种写法。加上 `background` 放到后台时这些规则不适用：所有任务立刻同时启动，链式的各步也不等前一步、不替换 `{previous}`。`send_message` 让结束的子 Agent 带着历史继续，或者给运行中的子 Agent 插话；被用户取消的子 Agent 不能再继续。子 Agent 的定义是带说明头的 Markdown 文件。见[子代理](../cli/subagents.md)。

**LSP。** `edit` 或 `write` 成功改了一个有对应语言服务器的文件之后，这一轮结束时把诊断信息作为一条消息带给模型；别的途径的改动不触发。来得晚的诊断留到下一次提问开头再带上。`lsp` 工具支持 `goToDefinition`、`findReferences`、`hover`、`documentSymbol`、`workspaceSymbol`、`goToImplementation`、`prepareCallHierarchy`、`incomingCalls`、`outgoingCalls`。见[语言服务器](../cli/lsp.md)。

**提示词缓存。** Anthropic 协议的模型通道默认（`cacheControl: "auto"`）在系统提示词、最后一个工具定义、对话的最后一条消息上打临时缓存标记，设成 `"off"` 则不打。第三处只在转换成 Anthropic 格式后最后一条是用户角色时才打；工具结果在这种格式里也属于用户角色，所以标记也可能落在工具结果上。单次请求可以用 `cacheRetention: "none"` 要求不写缓存，压缩扩展的摘要请求就这样做。四种协议都把服务端报告的缓存命中量记进 `usage.cacheRead`；Anthropic 和两种 OpenAI 协议还把缓存写入量记进 `usage.cacheWrite`。计费时这两项按各自的单价算。

缓存按工具、系统提示词、消息的顺序比较请求的开头，相同的部分才能命中。接着提问、调用工具、失败后重试、重新打开会话、用 `nextRequest()` 做旁路提问，都只在上一次请求后面追加内容。下面几种操作会让缓存失效，之后的一次请求要重新写：

- 声明的工具变了：`tool_search` 加载工具、`setActiveTools()`、MCP 服务器连上或断开。工具排在最前面，所以全部内容都要重写。
- 系统提示词变了，比如扩展在 `before_agent_start` 里每次给出不同的文字。
- 压缩：工具和系统提示词不变，消息从头变。
- 换模型：缓存按模型分开存。换回来时，原来那个模型的开头没有变。
- 换思考档位：发出的内容不变，但 Anthropic 会让消息部分的缓存失效，工具和系统提示词的缓存还在。

**追踪。** “跨度”是一段有起止时间的操作记录。内核的 `createTracer({ sink })` 创建一个追踪器，`sink` 是你提供的函数，每个跨度结束时被调用一次，收到跨度对象（种类、名字、起止时间、结果、所属的上级跨度、属性）。用 `registry.setTracer(tracer)` 装到 Agent 用的那个扩展注册表上之后，每次提问、每次运行、每一轮、每次模型请求、每次工具执行和每个扩展处理器各产生一个跨度。跨度里不含参数、提示词、结果和错误文字，出错时只带错误码；属性大多是取值很少的标签（工具名、模型名），例外是工具跨度带 `toolCallId`（嵌套调用还有 `parentToolCallId`），每次调用都不同。要接进 OpenTelemetry，需要自己在 `sink` 里转换。

## 相关

- [连接外部服务](../cli/connectors.md)
- [程序化驱动](../cli/automation.md)
- [技能与指令文件](../cli/skills.md)
- [包索引](packages.md)
- [事件总表](events.md)
