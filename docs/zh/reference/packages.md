# 包索引

tau 拆成 28 个包，都在 `@yophon` 这个命名空间下。这一页一行一个地列出它们：做什么、能在哪些环境里运行、依赖哪些别的 tau 包、有哪些子路径入口。拿不准某个功能在哪个包、或者要决定装哪些包时查这一页。

“适用环境”一列的写法：

- **纯 ES**：只用 ECMAScript 语言本身和内核的 `Platform` 接口，不碰任何宿主 API。Node、浏览器、React Native、微信小程序、裸 QuickJS 里都能跑。个别包有例外，在表里注明。
- **需要文件系统等能力**：代码本身是纯 ES，但要宿主传入一个能力实现（比如 `FileSystem`、`Shell`）才有用。能力的实现来自宿主适配器包，或者自己写。
- **Node**：用了 `node:` 模块，只能在 Node 里跑。

各环境验证到了哪一层，见[平台支持](../platforms/support.md)。

## 内核

| 包 | 用途 | 适用环境 | 依赖的 tau 包 | 子路径入口 |
|---|---|---|---|---|
| `@yophon/tau-kernel` | Agent 循环、会话日志、扩展注册表、工具调度和 `Platform` 接口。不认识任何模型协议，不带任何工具 | 纯 ES | 无 | `.`、`./loop`、`./loop/tools`、`./testing`、`./compose`、`./standard` |

“子路径入口”一列是包对外提供的引入路径，不是文件路径：`.` 表示包名本身，`./loop` 表示在包名后面接 `/loop`。比如 `import { Agent } from "@yophon/tau-kernel"` 和 `import { runLoop } from "@yophon/tau-kernel/loop"`。分开入口是为了让打包产物只包含用到的部分。

内核的六个入口：

| 入口 | 内容 |
|---|---|
| `@yophon/tau-kernel` | `Agent`、消息和事件类型、`ExtensionRegistry`、会话存储接口和内存实现、`defaultPlatform()`、错误类 |
| `@yophon/tau-kernel/loop` | 轻量循环 `runLoop()` 和 `inspectHistory()`：宿主自己保存消息，没有 Agent 对象、会话日志和扩展 |
| `@yophon/tau-kernel/loop/tools` | `fixedTools()`：给轻量循环一组固定的工具 |
| `@yophon/tau-kernel/testing` | `scriptedTransport()`：按脚本回答的模型通道，测试宿主和扩展时不需要密钥 |
| `@yophon/tau-kernel/compose` | `AgentCore` 和各部件的接口：用自己的循环、会话日志或工具执行器组装 Agent |
| `@yophon/tau-kernel/standard` | 标准循环和标准工具执行器，供上一个入口按需取用 |

## 模型协议

| 包 | 用途 | 适用环境 | 依赖的 tau 包 | 子路径入口 |
|---|---|---|---|---|
| `@yophon/tau-providers` | 四种模型协议的模型通道：OpenAI 兼容的 Chat Completions、Anthropic Messages、OpenAI Responses、Gemini；还有失败分类（是否可重试、是否上下文超限、失败原因）、按价格计费、对话之外的单次请求 | 纯 ES | `tau-kernel` | `.` |

## 工具

| 包 | 用途 | 适用环境 | 依赖的 tau 包 | 子路径入口 |
|---|---|---|---|---|
| `@yophon/tau-tools` | 编码工具：`read`、`write`、`edit`、`apply_patch`、`grep`、`find`、`ls`、`bash`、`powershell`、`task_stop`。`createCodingTools()` 按宿主给的能力决定有哪些工具：有 `fs` 才有文件工具，有 `shell` 才有 `bash`；`powershell` 和 `task_stop` 还要同时有 `shell`，单给后台命令能力或 PowerShell 会抛 `invalid_options`；`readOnly` 时只剩读和搜索类工具 | 纯 ES，需要 `FileSystem`、`Shell` 等能力 | `tau-kernel` | `.` |

## 会话

| 包 | 用途 | 适用环境 | 依赖的 tau 包 | 子路径入口 |
|---|---|---|---|---|
| `@yophon/tau-sessions` | 会话仓库：把会话存成 JSONL 文件，列出、新建、打开、删除、分叉会话；会话树里的跳转 | 纯 ES，需要 `FileSystem` 能力 | `tau-kernel` | `.` |

## 权限与装配

| 包 | 用途 | 适用环境 | 依赖的 tau 包 | 子路径入口 |
|---|---|---|---|---|
| `@yophon/tau-permissions` | 审批：权限档位、默认策略、允许/询问/拒绝规则、Shell 命令解析、审批步骤本身 | 纯 ES | `tau-kernel`、`tau-tools`、`tau-host-ext` | `.` |
| `@yophon/tau-assembly` | 标准组合：按正确的顺序把内核之外的常用部分装进一个扩展注册表。默认装压缩、模型请求事件、会话树跳转、审批、重试；子代理要给 `subagents` 选项，工具结果图片处理要给 `images` 选项，计费要在创建 Agent 时给 `pricing` | 纯 ES | `tau-kernel`、`tau-providers`、`tau-tools`、`tau-sessions`、`tau-permissions`、`tau-ext-compaction`、`tau-ext-retry`、`tau-ext-subagents` | `.` |

内核自己不做审批。装了 `tau-permissions` 这个包并不等于有了审批，要有审批得走完三步：用 `createToolPermissions({ policy, ask })` 得到审批扩展，把它加载进注册表，把注册表交给 `Agent`。没有这一步时，模型发起的工具调用不经询问直接执行（别的扩展仍然可以用 `tool_call` 处理器拦截）。用 `createAssembly()` 时这三步默认已经做了，策略是 `supervised` 档位：低风险的调用直接执行，其余的要询问；既没有给 `ask` 也没有界面可问时，需要询问的调用被拒绝。见[审批](../embed/approvals.md)。

## 扩展包

| 包 | 用途 | 适用环境 | 依赖的 tau 包 | 子路径入口 |
|---|---|---|---|---|
| `@yophon/tau-ext-retry` | 可重试的请求失败后等待并重跑这一轮；配置了备用模型时，没能靠重试恢复、又还没有任何输出的运行可以切换到下一个模型，关掉重试时也一样（`createFallbackChain()` 也在这个包里） | 纯 ES，需要 `Platform.sleep` | `tau-kernel`、`tau-providers` | `.` |
| `@yophon/tau-ext-compaction` | 上下文压缩：接近上限时自动压缩、超限后压缩并重试、手动压缩、分支摘要 | 纯 ES | `tau-kernel`、`tau-providers`、`tau-sessions`、`tau-tools` | `.` |
| `@yophon/tau-ext-subagents` | 子代理：`subagent` 和 `send_message` 工具，把任务交给有独立上下文的子 Agent。单独使用时要给 `createAgent` 选项告诉它怎么创建子 Agent，否则工具调用得到 `Subagents are not available in this host.`；标准组合会替你给 | 纯 ES，但后台运行和 `send_message` 续接用到全局的 `AbortController`，没有它的裸引擎里这两项会失败 | `tau-kernel`、`tau-permissions`、`tau-host-ext` | `.` |
| `@yophon/tau-ext-mcp-http` | MCP 客户端和扩展核心，走 Streamable HTTP 传输 | 纯 ES | `tau-kernel`、`tau-host-ext` | `.` |
| `@yophon/tau-ext-mcp` | 在上一个包的基础上加 stdio 传输（启动本地 MCP 服务进程）和 OAuth 登录 | Node | `tau-kernel`、`tau-ext-mcp-http` | `.` |
| `@yophon/tau-ext-resources` | 技能（`SKILL.md`）和提示词模板：发现并校验两者；把允许模型调用的技能列进系统提示词；把技能和模板注册成斜杠命令（模板只能通过命令使用） | 纯 ES，需要 `FileSystem` 能力 | `tau-kernel`、`tau-host-ext` | `.` |
| `@yophon/tau-ext-memory` | 长期记忆：`memory_write`、`memory_edit`、`memory_read` 工具和 `/remember`、`/memory` 命令 | 纯 ES，需要宿主提供存储 | `tau-kernel`、`tau-host-ext` | `.` |
| `@yophon/tau-ext-web` | `web_fetch`（把网页读成 Markdown）和 `web_search`（用你自己的搜索服务：Brave、Tavily、Exa 要密钥，SearXNG 要实例地址）。没有配置搜索服务时只有 `web_fetch` | 纯 ES；浏览器里受跨域限制 | `tau-kernel` | `.` |
| `@yophon/tau-ext-checkpoint` | 检查点：每次提问开一个检查点，`write`、`edit`、`apply_patch` 第一次改动某个文件之前记下它原来的内容，之后可以整体恢复。通过 `bash` 等其他途径的改动不记录。要有会话，并且宿主的 `backendFor` 选项为这个会话给出了存储后端 | 纯 ES，需要 `FileSystem` 能力 | `tau-kernel`、`tau-tools` | `.` |
| `@yophon/tau-ext-tool-search` | `tool_search` 工具：在还没有激活、且 `exposure` 是 `codemode` 或 `deferred` 的工具里按关键词检索，并激活命中的工具。这个工具自己注册后就是激活的 | 纯 ES | `tau-kernel` | `.` |
| `@yophon/tau-ext-codemode` | `codemode` 工具：模型写一段 JavaScript 来调用其他工具，脚本在 QuickJS 沙箱里执行。这个工具自己注册后就是激活的 | `.` 是纯 ES（沙箱由宿主传入）；`./node` 需要 Node | `tau-kernel`、`tau-ext-tool-search` | `.`、`./node` |
| `@yophon/tau-ext-output` | 结构化输出：让一次提问返回符合 JSON Schema 的值，不合格时让模型重答。含给轻量循环用的 `outputTool()` 和单独的校验器 `compileSchema()` | 纯 ES | `tau-kernel` | `.` |
| `@yophon/tau-ext-loop-detection` | 循环检测：模型连续发出同样的工具调用，第 3 次时提醒模型一次，第 5 次时拦下调用并结束运行（两个次数是默认值；同一条回复里重复的调用只算一次） | 纯 ES | `tau-kernel`、`tau-host-ext` | `.` |
| `@yophon/tau-ext-lsp` | 语言服务器：`edit`、`write` 成功后把诊断信息带给模型，以及 `lsp` 导航工具 | `.` 是纯 ES；`./node` 负责启动语言服务器进程，需要 Node | `tau-kernel`、`tau-tools`、`tau-host-ext` | `.`、`./node` |

关于“激活”：注册一个工具只是让内核知道它；每次请求只把**激活的**工具声明给模型，模型只能直接调用声明过的工具。工具的 `exposure` 决定注册时是否自动激活：不写时是 `direct`，自动激活；`codemode` 和 `deferred` 不自动激活，等 `codemode` 脚本去调用，或者被 `tool_search` 找到后激活。`tool_search` 和 `codemode` 这两个工具本身是自动激活的。CLI 是例外：它内置了这两个工具但默认不开，用 `--tools +tool_search` 这样的写法打开，或者在 MCP 服务器需要时自动打开。见[注册工具和命令](../extensions/tools-and-commands.md)。

## 宿主适配器

| 包 | 用途 | 适用环境 | 依赖的 tau 包 | 子路径入口 |
|---|---|---|---|---|
| `@yophon/tau-host-node` | Node 的能力实现：文件系统、Shell、后台命令、图片处理、从目录加载扩展 | Node | `tau-kernel` | `.` |
| `@yophon/tau-host-browser` | 浏览器的能力实现：基于 OPFS 的文件系统、内存文件系统、会话仓库 | 浏览器。内存文件系统不用 OPFS，但读二进制和计算文件大小用到全局的 `TextEncoder`，所以也不是纯 ES | `tau-kernel`、`tau-sessions` | `.` |
| `@yophon/tau-host-rn` | React Native 的 `Platform` 适配器 | React Native（Expo） | `tau-kernel` | `.` |
| `@yophon/tau-host-weapp` | 微信小程序的 `Platform` 适配器，基于 `wx.request` | 微信小程序 | `tau-kernel` | `.` |
| `@yophon/tau-host-ext` | 带界面的宿主提供给扩展的接入点：对话框（`ctx.ui`）、斜杠命令、快捷键、渲染器、状态栏项等，以及相应的事件 | 纯 ES | `tau-kernel` | `.`、`./ui`、`./commands` |

`tau-host-ext` 和其他四个不同：它不适配某个运行环境，而是定义“有界面的宿主”和扩展之间的约定。只读 `ctx.ui` 的包从 `./ui` 引入类型，只注册命令的包从 `./commands` 引入，这样不必依赖完整的接入点。

## CLI 与界面

| 包 | 用途 | 适用环境 | 依赖的 tau 包 | 子路径入口 |
|---|---|---|---|---|
| `@yophon/tau-cli` | 终端里的编码 Agent，命令是 `tau`。包含终端界面、无界面模式、常驻服务、编辑器接入 | Node 22.19 及以上（仓库整体也是这个要求） | 其余 26 个包里的 22 个：不含三个非 Node 的适配器（`tau-host-browser`、`tau-host-rn`、`tau-host-weapp`），`tau-ext-mcp-http` 经 `tau-ext-mcp` 间接依赖 | `.` |
| `@yophon/tau-web` | 网页客户端：手机等设备连到常驻的 tau。发布的是构建好的静态文件，由 CLI 提供服务 | 浏览器 | 无（构建时用 `tau-protocol`） | 无代码入口 |

## 协议

| 包 | 用途 | 适用环境 | 依赖的 tau 包 | 子路径入口 |
|---|---|---|---|---|
| `@yophon/tau-protocol` | tau 客户端协议（`tau/1`）：类型定义、JSON-RPC 收发、传输层和带类型的客户端 `TauClient` | 纯 ES | 无 | `.` |

## 我该装哪些包

内核不带模型协议，所以要请求真实的模型服务，至少要 `tau-kernel` 和 `tau-providers` 两个包（或者自己写模型通道）。两种情况例外：测试时用内核自带的 `scriptedTransport()` 当模型，只要 `tau-kernel`；只写连接常驻 tau 的客户端，只要 `tau-protocol`。

| 用法 | 需要的包 | 说明 |
|---|---|---|
| 只跑一次问答 | `tau-kernel`、`tau-providers` | 用 `runLoop()` 或 `new Agent()`。Node 和浏览器里 `defaultPlatform()` 就够，不需要适配器包 |
| 带工具的 Agent | 上面两个，加 `tau-permissions`（审批）、`tau-sessions` 和 `tau-host-node`（把会话存成文件）、`tau-ext-retry`（失败重试） | 自定义工具不需要额外的包。后三项按需要取 |
| 自定义工具加标准组合 | `tau-kernel`、`tau-providers`、`tau-assembly`；把会话存成文件再加 `tau-sessions` 和 `tau-host-node` | 自定义工具只用 `tau-kernel`。`tau-assembly` 依赖审批、重试、压缩等包，装它时它们会一起装上；但它不重新导出这些包的内容。代码里直接从某个包导入的，比如 `tau-permissions` 的 `ApprovalHandler`、`createToolPermissions`，`tau-ext-retry` 的 `RetryEvent`，要把那个包也写进自己的 `dependencies` |
| 完整的编码 Agent | `tau-kernel`、`tau-providers`、`tau-tools`、`tau-host-node`、`tau-sessions`、`tau-assembly` | `tau-assembly` 默认带上审批、压缩、重试；子代理要给 `subagents` 选项。再按需要加 `tau-ext-mcp`、`tau-ext-resources`、`tau-ext-web`、`tau-ext-memory` 等。不想自己组装就直接用 `tau-cli` |
| 浏览器里 | `tau-kernel`、`tau-providers`；要文件系统或存会话加 `tau-host-browser`，要文件工具再加 `tau-tools`，要连 MCP 服务加 `tau-ext-mcp-http` | 只做问答时 `defaultPlatform()` 就够。见[浏览器](../platforms/browser.md)，要先解决跨域 |
| 微信小程序里 | `tau-kernel`、`tau-providers`、`tau-host-weapp`；扩展包只能用纯 ES 的 | 扩展要静态引入。见[微信小程序](../platforms/weapp.md) |
| 裸 QuickJS 这类引擎里 | `tau-kernel`、`tau-providers`，`Platform` 自己写 | 见[裸 QuickJS](../platforms/quickjs.md) |

### 从哪里装

仓库里 28 个包用同一个版本号，互相之间按兼容范围依赖（`^0.2.0`）。npm 上已有的 `0.2.0` 和仓库里的版本号相同，但代码比本文档描述的旧：它只发布了其中 10 个包，没有 `tau-providers`，`tau-kernel` 也只有主入口。要用本文档描述的接口，从仓库源码使用（需要 Node 22.19 或更高版本）：

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
```

仓库是 npm 工作区，里面的代码可以直接按包名引入这些包。`examples/` 下 `loop`、`embed`、`extension` 三组示例是 Node 脚本和测试，用 `node`（测试文件用 `node --test`）运行，不需要密钥；`examples/browser` 是网页，用 `npm run demo:browser` 打包并起一个本地服务，再在浏览器里打开。见[快速开始](../guide/quickstart.md)。

## 相关

- [三种入口怎么选](../guide/entry-points.md)
- [标准组合](../embed/standard-assembly.md)
- [内置扩展包一览](../extensions/built-in.md)
- [平台支持](../platforms/support.md)
- [协议支持一览](protocols.md)
