# 内置扩展包一览

tau 的内核只负责运行循环。重试、压缩、审批、子代理、MCP、网页抓取这些能力都是扩展，各自在一个独立的包里。这一页列出仓库里现成的扩展包：每个包做什么、导出哪个工厂函数、主要选项、能在哪些环境运行、对加载顺序有什么要求。动手写一个新扩展之前，先在这里确认是不是已经有了。

内置扩展和你自己写的扩展用法相同：调用工厂函数得到扩展，放进 `ExtensionRegistry.load()` 的数组。数组的顺序就是加载顺序，也是处理器的运行顺序。

```ts
import { createLoopDetectionExtension } from "@yophon/tau-ext-loop-detection";
import { createRetry } from "@yophon/tau-ext-retry";
import { createWebExtension } from "@yophon/tau-ext-web";
import { Agent, ExtensionRegistry } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A scripted stand-in for the model; a real host passes its provider's transport here.
const transport = scriptedTransport(["Hello."]);
const registry = await ExtensionRegistry.load(
	// Retries go last, so they see the final outcome of every other extension.
	[createWebExtension(), createLoopDetectionExtension(), createRetry().extension],
	{ strict: true },
);
const agent = new Agent({ model: { id: "your-model" }, transport, extensions: registry });
```

有的工厂函数直接返回扩展（`createWebExtension()`），有的返回一个带 `extension` 字段的对象（`createRetry().extension`），对象上的其他成员是给宿主调用的。下表的“工厂函数”一列写明了是哪一种。

例子里的 `transport` 是模型通道，也就是 Agent 向模型发请求用的函数。这里用测试包里的 `scriptedTransport` 顶替，真实的通道由 `@yophon/tau-providers` 按你用的服务创建，见[快速开始](../guide/quickstart.md)。

不想自己排顺序时，用 [`@yophon/tau-assembly`](#yophontau-assembly)：它把压缩、审批、重试按正确的顺序装好，要子代理时再加一个选项。

## 总表

“纯 ES”指包里只用 ECMAScript 标准功能，不直接碰 Node 或浏览器的接口，可以用在 tau 支持的任何环境里（见[支持表](../platforms/support.md)）。它们需要的宿主能力由你在建 Agent 时交进去：网络请求和定时用 `platform` 选项（不给时用 `defaultPlatform()`，它取全局的 `fetch` 等标准接口），文件系统和命令行用 `capabilities` 选项（`{ fs, shell, paths }`）。扩展从 `ctx.capabilities` 读到它们；宿主没给的能力，依赖它的扩展功能就不可用，下面各节写明了各自需要什么。“Node”指包本身依赖 Node 的模块（子进程、文件系统）。

| 包 | 工厂函数 | 作用 | 环境 |
| --- | --- | --- | --- |
| [`@yophon/tau-assembly`](#yophontau-assembly) | `createAssembly()`，返回装配对象 | 标准组合：按正确顺序装好压缩、审批、重试等，可选子代理 | 纯 ES |
| [`@yophon/tau-permissions`](#yophontau-permissions) | `createToolPermissions()` | 工具调用前的审批：策略、档位、规则、询问用户 | 纯 ES |
| [`@yophon/tau-ext-retry`](#yophontau-ext-retry) | `createRetry().extension` | 可重试的请求失败后等待重试；配了备用模型时，重试用尽后可以换模型 | 纯 ES |
| [`@yophon/tau-ext-compaction`](#yophontau-ext-compaction) | `createCompaction().extension` | 上下文快满时压缩对话，溢出后恢复 | 纯 ES |
| [`@yophon/tau-ext-subagents`](#yophontau-ext-subagents) | `createSubagentsExtension()` | `subagent` 工具：把任务派给子代理 | 纯 ES |
| [`@yophon/tau-ext-output`](#yophontau-ext-output) | `createStructuredOutput().extension` | 让一次提问返回符合 JSON Schema 的值 | 纯 ES |
| [`@yophon/tau-ext-loop-detection`](#yophontau-ext-loop-detection) | `createLoopDetectionExtension()` | 模型反复发出同一个工具调用时拦下它并要求结束运行 | 纯 ES |
| [`@yophon/tau-ext-checkpoint`](#yophontau-ext-checkpoint) | `createCheckpointExtension()` | 改文件之前留底，可以整体恢复到某次提问之前 | 纯 ES |
| [`@yophon/tau-ext-memory`](#yophontau-ext-memory) | `createMemoryExtension()` | 跨会话的长期记忆 | 纯 ES |
| [`@yophon/tau-ext-resources`](#yophontau-ext-resources) | `createResourcesExtension()` | 技能和提示词模板 | 纯 ES |
| [`@yophon/tau-ext-web`](#yophontau-ext-web) | `createWebExtension()` | `web_fetch` 和 `web_search` 工具 | 纯 ES |
| [`@yophon/tau-ext-tool-search`](#yophontau-ext-tool-search) | `createToolSearchExtension()` | `tool_search` 工具：按需加载没有声明给模型的工具 | 纯 ES |
| [`@yophon/tau-ext-codemode`](#yophontau-ext-codemode) | `createCodemodeExtension()`；`/node` 入口的 `createNodeCodemodeExtension()` | `codemode` 工具：模型写一段 JavaScript 来调用其他工具 | 主入口纯 ES；沙箱实现在 `/node` |
| [`@yophon/tau-ext-mcp-http`](#yophontau-ext-mcp-http) | `createHttpMcpExtension()`，返回 `{ extension, connect }` | 通过 HTTP 连接 MCP 服务器 | 纯 ES |
| [`@yophon/tau-ext-mcp`](#yophontau-ext-mcp) | `createMcpExtension()` | 连接 MCP 服务器，含本地子进程（stdio）方式 | Node |
| [`@yophon/tau-ext-lsp`](#yophontau-ext-lsp) | `createLspExtension()`，返回 `{ extension, … }` | 语言服务器：编辑后的诊断和 `lsp` 导航工具 | 主入口纯 ES；启动服务器进程在 `/node` |
| [`@yophon/tau-host-ext`](#yophontau-host-ext) | `createUiHost()`，返回宿主扩展点 | 给有界面的宿主用：斜杠命令、`ctx.ui`、界面登记项 | 纯 ES |

## 加载顺序

多数内置扩展对顺序没有要求。有要求的是这几条：

1. **重试放最后。** 它在 `turn_end` 里决定是否重跑失败的一轮。放在最后，它能从 `event.continue` 看到前面的处理器（比如压缩的溢出恢复）是否已经要求重跑，不会重复处理；它发出的重试事件也排在其他处理器的输出之后。
2. **压缩放在重试之前。** 原因同上。标准组合把压缩排在所有扩展的最前面。
3. **审批放在你自己的扩展之后。** 审批步骤订阅 `before_tool_execution`，而这个事件是第一个拦截的处理器生效。你自己订阅 `before_tool_execution` 的把关处理器排在前面时，被它拦下的调用不会再去询问用户。
4. **压缩和可编辑上下文只能二选一。** `createCompaction()` 和同一个包里的 `createEditableContext()` 都要接管上下文，不能装进同一个注册表。

`createAssembly()` 已经按这些规则排好：`assembly.first()` 是压缩等要先装的扩展，`assembly.last()` 依次是审批、图片处理和重试，你自己的扩展放中间。

## @yophon/tau-assembly

标准组合。一次调用装好压缩、模型请求事件、会话树导航、审批和重试，并写死它们之间的顺序；子代理和工具结果图片处理要给了对应的选项才装。不想逐个包去配时从这里开始。

- **工厂函数**：`createAssembly(options?)`，返回装配对象。常用的两个方法：`assembly.load(extensions)` 得到一个注册表（顺序是标准扩展的前半、你的扩展、标准扩展的后半），`assembly.createAgent(options)` 在这个注册表上建 Agent。
- **主要选项**：`compaction`、`retry`（各自包的选项，传 `false` 关闭）；`permissions`（`{ policy?, ask?, allowVotesFrom? }`，传 `false` 关闭）；`subagents`（给了才装子代理）；`images`（缩小工具结果里图片的处理器）；`providerEvents`、`navigation`（默认开，传 `false` 关闭）。
- **默认带审批**：不给 `permissions` 时装上默认策略的 `supervised` 档位。需要确认而又没有 `ask`、没有 `ctx.ui` 可问时，调用被拒绝。
- **`load()` 的容错**：你传入的普通扩展默认是可选的，初始化失败只记入 `registry.loadErrors`；`assembly.load(extensions, { strict: true })` 改为在第一个失败处抛出。
- **详情**：[标准组合](../embed/standard-assembly.md)。

## @yophon/tau-permissions

工具调用前的审批步骤。内核本身没有权限概念，不装这个包（也不用标准组合）时，所有工具调用都直接执行。

- **工厂函数**：`createToolPermissions({ policy, ask?, allowVotesFrom?, marks? })`，返回扩展。`policy` 通常是 `createDefaultPolicy({ mode })` 的返回值。
- **主要选项**：`policy` 决定每个调用是放行、询问还是拒绝；`ask(request, signal)` 是宿主的询问界面，返回 `true` 表示同意。没有 `ask` 时改用 `ctx.ui.confirm`，两者都没有时需要确认的调用一律拒绝。
- **档位**：`createDefaultPolicy` 的 `mode` 可以是 `"read-only"`、`"supervised"`（默认）、`"ci"`、`"accept-edits"`、`"autonomous"`、`"bypass"`。风险由工具的 `effects` 声明得出，不看工具名，写法见[影响声明](../embed/tools.md#影响声明)。
- **订阅的事件**：`before_tool_execution`（判断和询问）、`context_with_system`（把整个被禁用的工具从请求的工具声明里去掉）。
- **顺序**：放在你自己的扩展之后，见上文。
- **详情**：[审批](../embed/approvals.md)；CLI 的规则写法见[权限](../cli/permissions.md)。

## @yophon/tau-ext-retry

可重试的请求失败后自动重试。内核自己不重试任何请求：失败的一轮以一条出错的回复结束，这个扩展在 `turn_end` 里把那条回复从上下文里拿掉，等一会儿，再要求重跑。

- **工厂函数**：`createRetry(options?)`，返回 `{ extension }`。`options` 也可以是一个函数，每次用到时读取。
- **主要选项**：`retry: { enabled, maxRetries, baseDelayMs, maxAgentDelayMs }`，默认开启、最多重试 3 次、首次等待 2000 毫秒并逐次翻倍、单次等待上限 60 秒；`fallback: { routes, on?, onSwitch? }` 是备用模型的列表；`onEvent` 接收重试开始和结束的通知。
- **什么样的失败会重试**：模型通道抛出的错误（`turn_end` 事件带 `failure`），并且被判定为暂时性的（过载、限流、网络中断等）。模型通道没有抛错、而是正常结束并交回一条出错的回复时，不重试。服务端要求等待的时间超过 `maxAgentDelayMs` 时也不重试。
- **什么时候换备用模型**：不再重试之后，同时满足这几条才换到 `routes` 里的下一个：失败的原因在 `on` 列出的范围内（不写 `on` 是全部可切换的原因），不是上下文溢出，后面还有备用模型，并且这次运行还没有从任何模型收到过输出。已经输出了一部分再失败的，不换。
- **定义的事件**：`auto_retry_start`、`auto_retry_end`。
- **需要的能力**：平台的 `sleep`（默认平台有），以及会话支持上下文编辑（内核自带的会话日志支持）。缺任何一个就不重试。
- **宿主要注意**：失败的那次尝试仍然先以一条出错的 `assistant_message` 到达宿主，之后才是重试的结果，所以不能见到出错的回复就当作提问失败。判断一次提问最终成没成的写法是：在事件循环里记下最后一个 `assistant_message` 事件，事件流结束之后看它的 `stopReason`；是否被取消另看 `agent_settled` 事件的 `aborted`。
- **顺序**：放最后。
- **详情**：[重试、压缩与最终结果](../embed/reliability.md)。

## @yophon/tau-ext-compaction

上下文管理。主要入口 `createCompaction()` 在对话接近模型的上下文窗口时把较早的部分压缩成摘要，在请求因上下文溢出而失败时压缩后重跑一次。

- **工厂函数**：`createCompaction(options?)`，返回 `{ extension, compact, request, usage, summarizer }`。`extension` 装进注册表，其余给宿主调用：`compact(agent, options?)` 立即压缩，`options.onEvent` 接收这一次的进度通知；`request(customInstructions?)` 要求在下一次请求之前压缩；`usage(source)` 读取上下文占用，`source` 是 Agent 或处理器收到的 `ctx`；`summarizer(agent, options?)` 返回给会话树导航写分支摘要的函数，策略不写摘要时返回 `undefined`。
- **主要选项**：`settings: { enabled, reserveTokens, keepRecentTokens }`，默认 `true`、16384、20000，后两个数实际生效时不超过上下文窗口的四分之一；`auto`（默认 `true`）设为 `false` 时不再按阈值在每轮之前自动压缩，手动压缩和溢出后的恢复仍然有效；`summaryModel` 让摘要请求走另一个模型；`onEvent` 接收自动压缩的进度通知。按阈值自动压缩需要知道模型的上下文窗口大小（建 Agent 时的 `model.contextWindow`）。
- **定义的事件**：`session_before_compact`、`session_compact`、`session_compact_failed`。
- **同一个包里的另外两个扩展**：`createContextTools().extension` 给模型四个工具（`context_inspect`、`context_prune`、`context_compact`、`context_recall`）来查看和裁剪自己的工具输出；`createEditableContext().extension` 让模型把请求里的历史当作一份可编辑的副本。后者不能和 `createCompaction()` 一起装。
- **顺序**：放最前。
- **详情**：[重试、压缩与最终结果](../embed/reliability.md)。

## @yophon/tau-ext-subagents

登记 `subagent` 工具，模型用它把任务派给有独立上下文的子代理：单个、并行、串联或后台运行。还登记 `send_message` 工具，用来继续一个已结束的子代理或给运行中的子代理插话。

- **工厂函数**：`createSubagentsExtension(options?)`，返回扩展。
- **主要选项**：`createAgent` 是宿主提供的“怎么建一个子 Agent”的函数，**不给它子代理就不可用**。用标准组合时由 `createAssembly({ subagents: {} })` 自动提供。其他选项：`toolName`（默认 `"subagent"`）、`sendMessage`（默认 `true`）、`persist`（默认 `true`：把子代理的消息存到会话文件旁边，恢复会话后还能继续它们。实际存盘还需要三个条件：宿主触发了 `session_start`、提供了文件系统、会话本身存成了文件；内存里的会话不会存）、`isolate`（为要求隔离的子代理准备独立的工作目录）、`directories`（子代理定义文件的查找位置）。
- **定义的事件**：`subagent_start`、`subagent_stop`。
- **环境**：纯 ES。子代理的定义文件通过 `ctx.capabilities.fs` 读取。
- **详情**：子代理的定义文件格式和四种派法见 [CLI 的子代理](../cli/subagents.md)。

## @yophon/tau-ext-output

结构化输出：宿主给一个 JSON Schema，提问结束时拿到通过校验的值。

- **工厂函数**：`createStructuredOutput()`，没有选项，返回 `{ extension, request }`。`extension` 装进注册表；宿主用 `request(agent, input, { schema, … })` 代替 `agent.prompt()` 来提问，每次可以用不同的格式。
- **登记的工具**：`final_output`，只在 `request()` 期间存在，模型用它交出答案。
- **同一个包里的另外两个导出**：`outputTool()` 给没有扩展的轻量循环用；`compileSchema()` 是单独的校验器。
- **顺序**：没有要求。
- **详情**：[结构化输出](../embed/structured-output.md)。

## @yophon/tau-ext-loop-detection

同一个工具调用（名字和参数都相同）连续出现 5 次，或者一组 2 到 5 个调用循环出现 5 次时，判定为循环。达到次数的那一次调用和这次运行里此后的调用都被拦下，并带上“结束运行”的要求。连续 3 次时先给模型发一条提醒。

计数的细节：同一条回复里重复的相同调用只算一次（那是模型在并行调用）；由别的工具发起的嵌套调用不计。“结束运行”要这一批工具结果全都这样要求才生效，同一批里还有别的工具正常返回时，模型会再被请求一次，看到拦截的原因。

- **工厂函数**：`createLoopDetectionExtension(options?)`，返回扩展。
- **主要选项**：`repetitions`（判定为循环的重复次数，默认 5）、`warnAfter`（提醒前的连续次数，默认 3，设为 0 不提醒）、`disabled`（初始关闭，也可以是函数，每次调用时读）。
- **订阅的事件**：`tool_call`。宿主提供斜杠命令时还会登记 `/loop-detection on|off|status`。

## @yophon/tau-ext-checkpoint

文件检查点。每次由用户消息开始的运行建立一个检查点（`backendFor` 返回了后端才建）；声明了会改哪些文件（`effects.paths`）的工具（`write`、`edit`、`apply_patch`，也包括你自己写的）第一次改动某个文件之前，先保存它的原样。恢复一个检查点会把此后改过的文件全部还原。通过 `bash` 或 tau 之外做的改动不在记录范围内。

- **工厂函数**：`createCheckpointExtension({ backendFor })`，返回扩展。`backendFor(sessionId, workspace)` 返回这个会话的存储后端，返回 `undefined` 表示不做检查点。
- **现成的后端**：`createFileBackupBackend({ workspace, store })`，两个参数都是 tau 的文件系统接口：`workspace` 是项目文件，`store` 是放备份的地方。后端的 `list()` 列出检查点，`restore(id)` 执行恢复，由宿主调用。
- **订阅的事件**：`agent_start`、`tool_call`。

## @yophon/tau-ext-memory

长期记忆。给模型三个工具（`memory_write`、`memory_edit`、`memory_read`），并把记忆文件的开头部分（前 200 行或 25 KB，先到为准）放进系统提示词。记忆分两层：关于用户本人的，和关于当前项目的。

- **工厂函数**：`createMemoryExtension({ store, getScope })`，返回扩展。
- **主要选项**：`store` 是宿主提供的异步存储（`read`、`write`、`list` 三个方法），可以用 `fileSystemMemoryStore(fs)` 从一个文件系统接口得到；`getScope()` 返回这次对话用哪些记忆文件，返回 `undefined` 表示这里没有记忆。
- **订阅的事件**：`session_start`、`before_agent_start`。宿主提供斜杠命令时还会登记 `/remember` 和 `/memory`。
- **详情**：[CLI 的记忆](../cli/memory.md)。

## @yophon/tau-ext-resources

技能和提示词模板。从约定目录和配置的路径里读取技能（`SKILL.md`）和提示词模板，把技能清单加进系统提示词。

- **工厂函数**：`createResourcesExtension(options?)`，返回扩展。
- **主要选项**：`skillPaths`、`promptPaths`（额外的路径，数组或返回数组的函数）；`includeDefaults: false` 不读约定目录；`noSkills`、`noPrompts` 设为 `true` 时（布尔值，或返回布尔值的函数）只加载显式给出的路径。
- **项目目录要先被信任**：项目目录下的技能和模板只有在 `ctx.isProjectTrusted?.()` 返回 `true` 时才读取。这个方法由宿主提供（CLI 在用户确认信任项目后返回 `true`）；宿主没有提供时，项目目录下的内容不会加载，用户目录和显式给出的路径不受影响。
- **定义的事件**：`resources_discover`，其他扩展订阅它来贡献自己的技能目录和模板目录。
- **环境**：纯 ES。文件通过 `ctx.capabilities.fs` 读取，宿主没有提供文件系统时什么也加载不到。宿主提供斜杠命令时，每个技能和模板各登记一个命令。
- **注意**：同一个注册表里装两份时，第二份不做任何事。
- **详情**：[技能与指令文件](../cli/skills.md)。

## @yophon/tau-ext-web

两个联网工具。`web_fetch` 抓取一个网页并转成 Markdown，始终登记；`web_search` 调用搜索服务，配置了搜索服务才登记。

- **工厂函数**：`createWebExtension(options?)`，返回扩展。
- **主要选项**：`search: { provider, apiKey?, baseUrl? }`，`provider` 是 `"brave"`、`"tavily"`、`"exa"` 或 `"searxng"`，密钥由你自己提供；`timeoutMs`（每次请求的超时，默认 30 秒）；`userAgent`。
- **环境**：纯 ES，网络请求走平台的 `fetch`。在浏览器里受跨域限制。
- **风险标记**：`web_fetch` 是 `medium`（网址可能带出数据），`web_search` 是 `low`。装了审批时前者默认需要确认。

## @yophon/tau-ext-tool-search

工具很多时（比如连了几个 MCP 服务器），不必把它们全部声明给模型。这靠工具上的 `exposure` 字段和“激活”两个概念：

- 请求里声明给模型的是**已激活**的工具。`api.setActiveTools(名字列表)` 设置这个集合。
- `exposure` 不写时是 `"direct"`：工具一登记就激活，模型可以直接调用。
- `exposure` 是 `"deferred"` 或 `"codemode"` 的工具登记后不激活，模型在请求里看不到它们，也就不能直接调用；但别的工具可以用 `ctx.executeTool()` 调用它们（`codemode` 的脚本就是这样调用的）。

`tool_search` 让模型按关键词搜索这些没有激活的工具，并把搜到的激活，于是从下一次请求起模型可以直接调用它们。

- **工厂函数**：`createToolSearchExtension()`，返回扩展，没有选项。
- **注意**：`tool_search` 自己一登记就激活，它搜索的那些延后的工具不激活。宿主用 `setActiveTools()` 指定激活的工具时，要保留它就把 `tool_search` 写进列表。

## @yophon/tau-ext-codemode

`codemode` 工具：模型写一段 JavaScript，脚本在沙箱里运行并调用其他工具，只有脚本的输出返回给模型。脚本发起的每个工具调用照常经过校验、处理器和审批。

- **工厂函数**：主入口的 `createCodemodeExtension({ sandbox, … })` 需要你提供沙箱实现；`@yophon/tau-ext-codemode/node` 的 `createNodeCodemodeExtension(options?)` 自带基于 QuickJS 的沙箱。
- **主要选项**：`getMode()` 返回 `"on"`（默认）或 `"only"`；`getInlineBudget()` 是工具描述里内联声明其他工具的预算。
- **环境**：主入口纯 ES；`/node` 入口需要 Node。
- **注意**：和 `tool_search` 一样，一登记就激活。

## @yophon/tau-ext-mcp-http

通过 Streamable HTTP 连接 MCP 服务器，把服务器的工具登记成 tau 的工具，名字的基本形式是 `mcp__<服务器名>__<工具名>`。字母、数字、下划线以外的字符会被换成下划线；超过 64 个字符或者换完之后和别的工具重名时，名字会被截短并加上一段哈希后缀。不依赖 Node。

- **工厂函数**：`createHttpMcpExtension({ servers, platform, onStatus?, serverNotifications?, protocolNegotiation? })`，返回 `{ extension, connect }`。
- **主要选项**：`servers` 的每一项是 `{ name, url, headers?, timeoutMs?, exposure?, toolExposure?, riskFromAnnotations?, description? }`；`platform` 必须显式传入，所有网络请求都走它；`serverNotifications`（默认关）为每个服务器保持一条接收通知的长连接；`protocolNegotiation` 设为 `"auto"` 时先探测 MCP `2026-07-28`，默认 `"legacy"` 只握手，只支持新版本的服务器连不上。
- **连接时机**：`session_start` 时自动连接。宿主不触发 `session_start` 时，在注册表加载之后调用一次 `connect()`。连不上的服务器通过 `onStatus` 报告，不抛错。

## @yophon/tau-ext-mcp

在上面那个包的基础上增加本地子进程（stdio）方式，Node 宿主用这个。配置里有 `command` 的服务器作为子进程启动，有 `url` 的走 HTTP。

- **工厂函数**：`createMcpExtension({ servers, … })`，返回扩展。
- **主要选项**：`servers` 的每一项在 HTTP 的字段之外还可以有 `command`、`args`、`cwd`、`env`、`inheritEnv`、`toolRisk`、`auth`；`startupWaitMs`（第一次提问最多等多久，默认 10000 毫秒；只等那些工具直接声明给模型、并且还在连接中的服务器）；`cwd`（告诉服务器的工作目录）；`elicit`（回答服务器向用户提问的请求）；`protocolNegotiation`（默认 `"auto"`：先尝试新版协议，失败再用初始化握手；`"legacy"` 只用握手）。
- **连接时机**：`session_start` 时在后台并行连接，所以宿主要触发 `session_start`，见[生命周期](lifecycle.md)。
- **环境**：Node。
- **详情**：配置文件写法、登录和排错见[连接外部服务](../cli/connectors.md)。

## @yophon/tau-ext-lsp

语言服务器支持：`edit`、`write` 工具成功改动文件后收集诊断信息，在那一轮结束时作为一条消息追加进会话交给模型；并登记 `lsp` 导航工具。通过 `apply_patch` 或 `bash` 做的改动不触发诊断。

- **工厂函数**：`createLspExtension({ servers, spawn, … })`，返回 `{ extension, addServers, status, handles, hasPendingDiagnostics, shutdown, moveTo }`。
- **主要选项**：`servers` 是服务器名到配置的映射，每项至少有 `command` 和 `extensionToLanguage`（文件扩展名到语言标识）；`spawn` 是启动服务器进程的函数，Node 下用 `@yophon/tau-ext-lsp/node` 的 `nodeLspSpawn()`；`cwd`；`diagnosticsDebounceMs`、`diagnosticsTimeoutMs`（默认 150 和 5000 毫秒）。
- **需要的能力**：`ctx.capabilities.fs`（建 Agent 时的 `capabilities.fs`）。宿主没有提供文件系统时不会启动任何语言服务器。
- **订阅的事件**：`session_start`、`tool_result`、`turn_end`、`before_agent_start`、`session_shutdown`。没有工具结果的那一轮不交诊断，留到下一次提问开始时再交。
- **关闭**：服务器在 `session_shutdown` 时关闭；扩展被卸载或注册表关闭（`registry.close()`）时也会关闭。两者都没发生时，调用返回对象上的 `shutdown()`。
- **环境**：主入口纯 ES；启动进程需要 `/node` 入口。

## @yophon/tau-host-ext

这个包不是扩展，是给**有界面的宿主**用的扩展点。装上之后，每个扩展的 `api` 多出登记斜杠命令、快捷键、渲染器、状态栏项等方法，处理器的 `ctx` 多出 `ctx.ui`（确认框、输入框、通知）。上面几个内置扩展登记的斜杠命令都依赖它；宿主没有装它时，这些扩展照常工作，只是没有命令。

- **工厂函数**：`createUiHost()`，返回 `UiHost`。把 `uiHost.points` 传给 `ExtensionRegistry.load(extensions, { host: uiHost.points })`；建 Agent 时用 `hostContext: hostUiContext(ui, uiHost)` 把你的界面实现交给扩展。
- **宿主拿回什么**：`uiHost.commands` 等只读表是扩展登记的内容；`uiHost.runCommand(name, args, ctx)` 运行一个斜杠命令。
- **定义的事件**：`user_bash`、`ui_prompt_start`、`ui_prompt_end`、`project_trust`、`command_prompt`、`thinking_level_select`。
- **对扩展作者**：用到 `api.registerCommand` 或 `ctx.ui` 的扩展只能在装了这个包的宿主里完整工作。想让扩展在任何宿主里都能加载，就把这两样当作可能不存在来写。
- **详情**：[注册工具和命令](tools-and-commands.md)。

## 相关

- [第一个扩展](first-extension.md)
- [事件一览](events.md)
- [标准组合](../embed/standard-assembly.md)
- [包索引](../reference/packages.md)
- [支持表](../platforms/support.md)
