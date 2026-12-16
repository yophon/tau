# Phase 121：安全问题修复与后台结果送达 规格书

> 状态：已完成（2026-12-16）。确认于 2026-12-16（用户：「按你建议来」：第二部分用方案 A；清队列时扩展消息写进会话，下一次运行时模型看到）
> 对应 roadmap 阶段：Phase 121（技术债 #61–#66）

## 目标

P119 写文档、P120 复测时，对着代码查出了几处安全问题，文档只能如实写上“有这个坑，这样绕”。本阶段把它们修掉，删掉文档里的提醒。

第二部分处理扩展的后台结果怎么可靠地送回会话。现在一个后台扩展要写约 25 行样板代码（每个结果带回执，发出后不删记录，下次运行前扫日志，见到回执才删，见不到且队列为空才补送）才能不丢结果，而且宿主一侧还会把它排队的消息悄悄扔掉。完成后，扩展作者照最直接的写法写，结果不会悄悄丢失；会丢的情况扩展能知道。

## 参照

| 来源 | 读后结论 |
|---|---|
| Claude Code 的项目信任 | 拒绝信任不记住，下次启动再问。tau 现在把“没法问”也当成拒绝记下，之后再也不问 |
| Claude Code 的 PreToolUse 钩子 | 钩子返回 allow 绕过权限询问，deny 规则仍然生效。tau 的 `permissions/src/extension.ts` 注释写明照此实现（P37a），是有意的设计 |
| pi 的 `agent-session-runtime.ts` | 换会话时由宿主明确编排：先中止当前响应、发 shutdown、释放旧运行时。tau 复用扩展实例，不能照搬销毁流程，但“宿主明确编排、事件有保证”值得借鉴 |
| Astra 6.3 对后台送达的分析（2026-12-15） | 把“任务完成”“取得写权限”“结果保存”分开；最小方案是加一个不抛错、返回投递状态的写入方法，保证 `ctx.writer` 身份稳定，补一个异步取会话标识的方法，先不做任务路由 |
| P119、P120 的发现（技术债 #61–#66、#75） | 每一条的代码位置和实测见下文 |

## 第一部分：安全问题（不需要设计选择，按下面修）

### 1. CLI 把一个服务的密钥发给另一个地址（#61）

**现状**（`packages/cli/src/endpoint.ts:182-187`）：地址按 `--base-url` → `TAU_BASE_URL` → `OPENAI_BASE_URL` 取，密钥按 `--api-key` → `TAU_API_KEY` → `OPENAI_API_KEY` 取，两条链各自独立。设了 `TAU_BASE_URL` 但没设 `TAU_API_KEY` 的用户，环境里的 `OPENAI_API_KEY` 会被发到 `TAU_BASE_URL` 指向的第三方服务；只给 `--base-url` 不给 `--api-key` 时同理。

**改成**：密钥只发给和它来自同一处配置的地址。

| 地址来自 | 密钥只能来自 |
|---|---|
| `--base-url` | `--api-key`；没给时，若 `TAU_BASE_URL` 没设或和 `--base-url` 相同，再取 `TAU_API_KEY` |
| `TAU_BASE_URL` | `--api-key`、`TAU_API_KEY` |
| `OPENAI_BASE_URL`（及 `ANTHROPIC_BASE_URL`） | `--api-key`、同一厂商的 `*_API_KEY` |
| 厂商默认地址（anthropic、google 不给地址时） | `--api-key`、同一厂商的 `*_API_KEY` |

取不到密钥时照现在的规则处理（openai 兼容协议可以没有密钥，其余报 `requires an API key`）。地址和密钥来自不同来源而被拒用时，启动时打印一行说明，告诉用户该设哪个变量。

### 2. 常驻服务里权限档位跨会话串用（#62）

**现状**：`workspace.setPermissionMode()` 对“打开时没指定档位”的工作区写的是进程共享的 `run.permissionMode`（`workspace.ts:865-868`）；常驻服务打开会话时，项目设置里的 `permissions.defaultMode` 也经它写进共享状态（`server/thread.ts:223`）。结果：一个会话里 `/mode bypass` 之后，新开的、没指定档位的会话直接以 `bypass` 开始，不分目录；一个项目的 `defaultMode` 会成为别的目录的起始档位。同一连接上已实测。

**改成**：档位只属于会话。

- 每个工作区打开时就定下自己的档位：`--permission-mode` 或客户端在打开会话时传的档位 → 项目设置的 `defaultMode` → 用户设置的 `defaultMode` → `supervised`。之后 `/mode` 只改这一个会话。工作区不再写 `run.permissionMode`。
- “新开会话沿用当前档位”由客户端决定：TUI 在 `/new`、`/resume` 时把自己当前的档位传给服务（协议里打开会话的请求已有 `permissionMode`）。这样同一个 TUI 里换会话的体验不变，别的客户端不受影响。
- 删掉 `docs/{zh,en}/cli/daemon.md`、`permissions.md` 里关于串用的提醒和规避办法。

### 3. 常驻服务里 worktree 记录全进程共用（#63）

**现状**：`enter_worktree`、`exit_worktree` 读写的是进程共享的 `run.worktreeSession`（`workspace.ts:256-267`），一个会话带 `remove` 退出时，可能删掉另一个会话所在的 worktree。另外 `moveTo` 调 `process.chdir()`（`workspace.ts:628`），在常驻服务里会改掉整个进程的工作目录。目前只读过代码，没有实跑。

**改成**：

- 先实跑确认：两个会话、各进一个 worktree、一个带 `remove` 退出，看另一个的目录和未提交的改动是否还在。
- worktree 记录放进工作区自己；`run.worktreeSession` 只作为 `--worktree` 启动参数交给第一个工作区的初值。
- 常驻服务里 `moveTo` 不调 `process.chdir()`；先查清楚哪些代码依赖 `process.cwd()`（子进程默认工作目录、钩子、相对路径解析），改成显式传工作区的目录。TUI 自己进程里运行时保持现在的行为。
- 删掉 `docs/{zh,en}/cli/worktrees.md` 里的提醒小节和排错表里对应的一行。

### 4. 符号链接的扩展不计入信任摘要（#64）

**现状**：信任记录里存的是项目扩展目录的内容摘要，内容变了要重新确认。`digestDirectory` 只算普通文件、跳过符号链接（`host-node/src/digest.ts:27-32`），`listExtensionFiles` 却会加载指向普通文件的符号链接（`extension-loader.ts:31-37`）。符号链接指向的文件改了，摘要不变，不会重新确认。

**改成**：摘要和加载用同一套规则。摘要跟随符号链接，把“链接的相对路径 + 目标文件的内容”算进去（指向目录的链接也跟随，带环检测）；悬空的链接按路径计入、内容记为缺失。指向目录外的链接照样跟随并计入内容，因为加载时就是这样。

这一条改了摘要算法，已有的信任记录里的摘要会对不上，下次启动要重新确认一次。启动时那行“项目资源变了，重新确认”的提示照常出现即可，不做迁移。

**不在范围内**：扩展文件用相对路径引入目录外的模块（`import "../../lib.ts"`），那些文件的变化同样不会被发现。这是摘要只覆盖扩展目录的固有限制，在 `cli/skills.md` 的“项目信任”里写明。

### 5. 几处放行过宽或记录出错（#65）

| 问题 | 结论 | 改法 |
|---|---|---|
| `PreToolUse` 钩子返回 `allow` 会跳过按风险的询问，在 `ci` 档位下还能放行本该拒绝的调用（`permissions/src/extension.ts:193-212`） | **有意的设计**，照 Claude Code，代码注释写明（P37a）。钩子是用户自己配置的，项目里的钩子要先信任项目才加载 | 不改代码。在 `cli/hooks.md`、`cli/permissions.md` 写明：钩子的 `allow` 盖过 `ci` 档位的拒绝和保护路径的询问，只有 `deny`、`ask` 规则拦得住 |
| `apply_patch` 的 `Edit(…)` 允许规则命中补丁里的一个文件就放行整个补丁（`permission-rules.ts:289-291`，路径类工具一律用 `some`） | 缺陷 | 允许规则对路径类工具要求**每个**目标路径都被某条允许规则覆盖，和 shell 命令“每个子命令都要允许”同一个思路；拒绝、询问规则仍是命中任意一个就生效 |
| 项目信任在客户端答不了确认时被记成“不信任”，之后再也不问（ACP 客户端没声明表单征询、自写客户端不处理 `ui/request`、RPC 的标准输入已关）（`project-trust.ts:144-150`） | 缺陷 | 启动时的确认只记住“信任”，不记住“不信任”（照 Claude Code）。不信任照样生效到这次进程结束，下次启动再问。想永久拒绝用 `/trust`，或由扩展的 `project_trust` 事件决定 |
| `settings.json` 不是合法 JSON 时，`/settings`、`/statusline off`、`tau serve remote on|off` 等写入把它整个覆盖成只剩新键（`settings.ts:468-476`）；`trust.json` 同样，读不出来时当空的，下一次写入抹掉所有信任记录 | 缺陷 | 写入前检查文件：存在但读不出来时不写，报错说明是哪个文件、哪里坏了，让用户先修（和权限规则的写入一样，`permissions.ts:339`）。`trust.json` 读不出来时本次只在内存里记，不写盘，并提示一次 |

## 第二部分：后台结果送达（#66，要用户先选）

### 现在的问题（都已实测或读代码确认）

1. `ctx.writer.sendMessage()` 返回 `void`，只是排进写入队列。存储写失败时，错误在宿主下一次（无关的）`prompt()` 或 `flush()` 里抛出，那次提问因此失败；扩展的 `catch` 收不到。
2. CLI 的 REPL 每轮结束都清空队列，扩展排队的消息也一起丢掉，只打印一行 `[dropped queued message: …]`（`modes/repl.ts:297`）；常驻服务取消一轮时的 `clearQueue` 也一样。运行中途完成的后台任务，结果就这样丢了。
3. 换会话时内核不发任何事件。`session_start`、`session_shutdown` 只在宿主调用注册表的方法时发出，全仓只有 CLI 调；标准组合不替宿主发。扩展不知道会话已经换走。
4. `ctx.sessionManager.getSessionId()` 在会话装入之前（`flush()` 之前、第一次写入之前）返回空串。扩展分不出“会话还没装入”和“全新的空会话”。
5. `registry.unload(name)` 不取消这个扩展登记的后台任务。
6. `finish()` 返回 `true` 只表示“这个任务第一次完成且没被取消”，不表示之后还能写进会话；写入仍可能抛 `stale_extension`。
7. `sendMessage({ triggerTurn: true })` 在宿主没提供 `resumeTurn` 时悄悄不生效。

### 两种方案

**方案 A：最小改动，让扩展知道发生了什么（推荐）**

内核：

- `SessionWriter.trySendMessage(message, options?)`：参数和 `sendMessage` 相同，不抛 `stale_extension`，同步返回投递结果：

  ```ts
  type Delivery =
  	| { status: "queued"; recorded: Promise<void> } // recorded: 写进日志后兑现，存储失败时以那个错误拒绝
  	| { status: "switching" } // 宿主正在交接，这次没有受理
  	| { status: "stale" }; // 这个写入端已经不属于当前的 Agent
  ```

  通过它受理的消息，存储失败只让 `recorded` 拒绝，并交给错误接收器，**不再**让宿主下一次无关的 `prompt()` 抛出。`sendMessage` 保持现状（抛错、返回 `void`）。
- 写明并保证：同一个 Agent 上，`ctx.writer` 对象的身份稳定，扩展可以用 `WeakMap<SessionWriter, …>` 按会话存状态（现在的实现已经满足，补测试锁住）。
- `ctx.sessionManager.ready(): Promise<{ id: string }>`：会话装入后兑现，`id` 永不为空。`getSessionId()` 保持同步，文档写明装入前是空串。
- `registry.unload(name)` 取消这个扩展登记的任务，和 `close()` 一样等它们停下（带期限）。
- `triggerTurn: true` 而宿主没有 `resumeTurn` 时，报告给错误接收器（`no_host`）。

CLI：

- REPL 和常驻服务清队列时，只丢弃用户自己输入的插话和后续消息；扩展发来的自定义消息（`role: "custom"`）不丢，原样写进会话，在下一次运行时被模型看到。

文档和示例：`background-tasks.md` 的稳妥写法从约 25 行回执样板缩成“`trySendMessage`，不是 `queued` 或 `recorded` 拒绝时自己存下来，`session_start` 时补送”；`build-watch.ts` 跟着改。

**方案 B：A 加上内核保证会话事件**

在 A 的基础上，内核保证每个 Agent 第一次运行之前 `session_start` 已经发过（宿主没发就由内核补发，原因记为 `startup`），`registry.close()` 时没发过 `session_shutdown` 的补发一次；`handover` 成功后由内核发 `session_start`（原因 `switch`）。宿主不用再记着自己调，扩展的 `session_start` 一定会被调用。

代价：宿主现在手动发这两个事件的地方（CLI、文档里的示例）要改，以免发两次；交接失败回滚时要确保不发；子代理扩展收到 `session_shutdown` 会取消全部任务，换会话时发不发、发什么原因要逐个扩展核对。Astra 的意见是先不做，等确有需要。

**我的建议是 A。** 它解决了“悄悄丢”这件事：要么送到，要么扩展知道没送到。B 解决的是“宿主忘了发事件”，这是宿主一侧可以靠文档和标准组合解决的问题；而且 B 改变现有事件的语义，影响面大。A 做完以后如果还有宿主忘发事件的实际问题，再单独做 B。

### 用户的选择（2026-12-16）

按建议：方案 A；清队列时扩展的消息原样写进会话，下一次运行时模型看到。

### 当时要用户选的两处

1. **方案 A 还是 B。**
2. **清队列时扩展消息的去向。** A 里写的是“原样写进会话，下一次运行时模型看到”。另一种是“写进会话但不触发模型，只在宿主界面上显示”。前者和运行中送达时的行为一致，推荐前者。

## 范围内

- 第一部分 1–5 的代码修改、测试，以及删掉或改写文档里相应的提醒（中英文同步）。
- 第二部分按用户选定的方案实现，加测试；`background-tasks.md`、`session-writes.md`、`lifecycle.md` 和示例跟着改（中英文同步）。
- 路线图技术债 #61–#66 还清的删行；#75 里和本阶段相关的（扩展分不出会话是否装入）一起还。

## 范围外（明确不做，防蔓延）

- 技术债 #67–#75 的其余条目。
- 密钥拦截按命令文字匹配导致的误拦（`credentials.json` 同名文件被拦），这是误报不是漏洞，留在 #74。
- 扩展引入目录外模块时信任摘要覆盖不到的问题，只写进文档。
- 发 0.3.0。
- 任务路由（后台结果由内核按来源会话自动转存）：Astra 和 P107 的记录都认为现在不需要。

## 验收清单

- [x] 第 1 条：设了 `TAU_BASE_URL` 和 `OPENAI_API_KEY`、没设 `TAU_API_KEY` 时，请求不带 `OPENAI_API_KEY`；表格里每一行各有一条测试（对本机假服务检查请求头）
- [x] 第 2 条：常驻服务里，会话甲 `/mode bypass` 后新开的会话乙以 `supervised` 开始；项目甲的 `defaultMode` 不影响目录乙的会话；同一个 TUI 里 `/new` 仍沿用当前档位
- [x] 第 3 条：两个会话各进一个 worktree，一个带 `remove` 退出，另一个的目录和未提交的改动都还在；常驻服务进程的工作目录不随会话移动
- [x] 第 4 条：把扩展目录里的符号链接指向的文件改一个字节，下次启动要求重新确认
- [x] 第 5 条：`apply_patch` 同时改一个允许的文件和一个不允许的文件时要询问；客户端答不了确认时不写 `trust.json`；`settings.json`、`trust.json` 坏掉时写入报错且文件不变；钩子 `allow` 的行为写进文档
- [x] 第二部分：按选定方案，扩展用最直接的写法在下面四种情况下要么结果写进会话、要么自己知道没写进：正常、运行中途完成（REPL 清队列）、存储写失败、换会话
- [x] 文档里关于这些坑的提醒和绕法已删或改写，中英文同步，`npm run check` 通过
- [x] DoD 通用项（见 development.md）

## 风险与开放问题

- **gopan 嵌着 tau。** 第二部分给内核加的是新方法，不改现有方法的行为，除了“通过 `trySendMessage` 受理的消息写失败时不再让下一次 `prompt()` 抛出”；`sendMessage` 的行为不变。动工前查一遍 gopan 对 `sendMessage`、`clearQueue`、`getSessionId` 的用法。
- **第 3 条的 `process.chdir`。** 常驻服务里去掉它之后，凡是依赖进程工作目录的代码都会换一个目录跑。要先列全再改，测试覆盖钩子、后台命令、语言服务器的工作目录。
- **第 4 条会让每个已信任、带符号链接扩展的项目重新确认一次。** 本机和 CI 上影响有限（项目扩展目录里用符号链接的很少），不做迁移。
- **第 5 条的“启动确认不记住拒绝”** 会让拒绝过的项目每次启动都问一次。这和 Claude Code 一致；觉得烦的用户可以 `/trust` 记下拒绝。
- 第二部分方案 A 里 `trySendMessage` 和 `sendMessage` 并存，接口上多一个方法。没发布、不留兼容层的规矩下，也可以直接把 `sendMessage` 改成返回投递结果、不再抛错；但那会改变所有现有调用方的错误处理，影响 gopan 和内置扩展，所以先选并存。

## 实施记录

完成于 2026-12-16。第一部分第 1、4、5 条，第 2、3 条，第二部分各由一个子代理实现（文件互不重叠），每处修复都先写出在修之前失败的测试；两处 TUI 的收尾和归档由主代理完成。

### 第一部分

- **第 1 条**：`endpoint.ts` 新增 `adHocCredentials()`，按规格书的表给地址配密钥；被拒用的密钥启动时打印一行，说明该设哪个变量。测试 `endpoint-credentials.test.ts` 7 条，前 6 条起真 CLI、对本机假服务检查实际收到的认证头；“厂商默认地址”一行直接测函数（默认地址是真实服务）。修之前 6 条失败。
- **第 2 条**：工作区打开时自己定档（客户端传的或 `--permission-mode` → `permissions.defaultMode` → `supervised`），之后只改自己；`RunState` 的档位和 worktree 改成只读初值。删掉 `HubHost.applyDefaultMode`。TUI 的 `/new`、`/resume` 把当前档位传给服务。修之前在进程内的中枢上复现了串用。
- **第 3 条**：实跑确认了问题，比规格书预计的严重：会话甲进 worktree alpha 后测试进程的工作目录变成 alpha；会话乙 `exit_worktree` 带 `remove` 和 `discard_changes` 删掉了 alpha 连同甲没提交的文件；甲随后 `bash` 报 `spawn … ENOENT`。worktree 记录放进工作区；`tau serve` 和 `--mode acp`（`sharedProcess`）不再调 `process.chdir()`。逐个查了依赖 `process.cwd()` 的代码：文件系统、shell、后台命令、钩子、语言服务器、git 调用本来就显式传目录；**stdio MCP 服务器**没配 `cwd` 时继承进程目录，改成默认工作区目录；**密钥守卫**原来用会话最初的目录解析相对路径，进 worktree 后用相对路径能读出 `models.json` 里的密钥原文（单进程 TUI 也有），改成用会话当前的目录。为了腾出行数，`workspace.ts` 里的独立函数挪到 `workspace-agents.ts`（997 → 891 行）。测试 `resident-session-isolation.test.ts` 7 条。
- **第 4 条**：`digestDirectory` 跟随符号链接（文件和目录，环只按路径记一次，悬空链接按路径计入）。没有链接的目录摘要和原来相同，只有带链接的项目要重新确认一次。
- **第 5 条**：路径类工具的允许规则要求每个目标都被覆盖；启动时的信任确认只把“信任”写盘，“否”和答不了只在本进程内存里，绑定当时 `trust.json` 的那条记录（别的进程用 `/trust` 改了文件以文件为准，否则常驻服务会一直无视 `/trust`）；`trust.json` 的写入改成写前重读、只改当前目录那一条；`settings.json`、`trust.json` 读不出来时不写并报错。钩子 `allow` 不改代码，`hooks.md`、`permissions.md` 写明它盖过什么、什么拦得住（核实时补上了 `read-only` 档位）。
- **两处 TUI 收尾**（主代理）：`/model` 设为默认时设置文件写不进去，原来抛错后不再切换模型，现在显示错误并照样切换；`/trust` 的决定没能写进 `trust.json` 时，原来仍显示“Trusted”，现在 `saveProjectTrust` 交回原因、TUI 显示“Not saved.”。`tui-commands.test.ts` 加 2 条，确认修之前失败。

### 第二部分（方案 A）

- **`trySendMessage`**：发消息的路由从 `agent-core.ts` 挪到新文件 `message-delivery.ts`。每条受理的消息登记一个 `recorded`，在它真正进入日志的四个地方兑现（空闲写入、导航结束后补写、运行中的循环提交、宿主用 `appendMessage()` 写回）。原来写失败会“毒化”下一次调用，是因为 `SessionCoordinator.background()` 把失败记进 `writeFailure`；受理的消息不走这条路，失败只拒绝自己的 `recorded` 并报给错误接收器。日志和内存不会不一致：失败的追加不移动叶子、不刷新投影。`switching`、`stale` 在写入端按绑定判断。
- **`ctx.writer` 身份稳定**：现有实现已满足，类型注释写明，加测试锁住。
- **`sessionManager.ready()`**：等第一次装入完成（失败就地重试一次），再取 id。不传 `session` 的 Agent 的私有内存会话在构造时就有 id，`ready()` 立刻给出。存储报告空 id 时以 `no_session` 拒绝（这个错误码以前没有抛出点）。
- **`registry.unload(name, { drainDeadline? })`**：任务记下是哪个扩展登记的（处理器收到的 ctx 换成归属这个扩展的副本，只有 `tasks.register` 不同；工具经 `toolContext` 新增的第 4 个参数找到所属扩展），卸载时取消并等待，期限到照 `close()` 的做法报告。局限：宿主自己用 `agent.extensionContext()` 拿到的 ctx 登记的任务不归属任何扩展，只在 `close()` 时取消，文档写明。
- **`triggerTurn` 缺 `resumeTurn`**：`sendMessage` 和 `trySendMessage` 都报 `no_host`，消息照常写入。这是 `sendMessage` 唯一的行为变化。
- **CLI**：新文件 `queued-messages.ts`，REPL 和常驻服务清队列时只取出用户的消息，扩展的消息空闲时用 `appendMessage()` 写进会话，还在运行时留给这次运行。
- **示例和文档**：`build-watch.ts` 换成新写法（`trySendMessage`，没受理或 `recorded` 被拒绝就留着记录，`session_start` 里 `await ready()` 后补送），原来的回执、扫日志、`onDispose` 里取消任务都去掉；新测试 `build-watch.test.ts` 4 条覆盖验收的四种情况（正常、运行中途完成后清队列、存储写失败、换会话）。`background-tasks.md` 整页重写，`session-writes.md`、`lifecycle.md`、`tools-and-commands.md`、`reference/errors.md`、`reference/events.md`、`embed/control.md`、`embed/sessions.md` 相应改写，中英文同步。
- **体积**：默认 `Agent` 74,534 → 77,189 字节（+2,655，约 +3.6%），gzip 23,006 → 23,842；轻量循环 22,707 字节不变（投递的挂钩最初放在 `loop-commit.ts`，超了轻量循环的上限，挪到只属于 Agent 的 `loop-ports.ts`）。
- **gopan**：只读检查。gopan 用的是 tau 提交 `e6bcfd1` 的编译快照，它自己的代码没有用到 `sendMessage`、`clearQueue`、`getSessionId`、`unload`、`ctx.tasks`、`handover`、`setErrorSink`；重新同步 tau 后它依赖的行为也不变。

### 和规格书不一致的地方

- **第 1 条，厂商默认地址一行多放行了 `TAU_API_KEY`**：`TAU_PROVIDER` 指定了这个协议、又没设 `TAU_BASE_URL` 时，`TAU_API_KEY` 发往该厂商的官方地址。文档一直推荐 `TAU_PROVIDER=anthropic` 加 `TAU_API_KEY` 的用法，密钥发往的是用户自己选的协议的官方地址，不是第三方（主代理同意）。空串的环境变量当作没设。
- **第 2 条**：项目 `defaultMode` 串到别的目录这一点，旧代码里确实存在，但测试宿主当时没开 `applyDefaultMode`，没能单独复现；修复后那个开关删掉了，测试锁住新行为。另外，本进程 TUI 换会话时如果没能复用原来的工作区（少见），原来会重新套用设置的 `defaultMode`，现在沿用 TUI 当前的档位。
- **第 3 条**：`--worktree` 的初值交给“在 `--worktree` 路径上打开的工作区”，不是“第一个工作区”（带 `-c` 时中枢会先为列会话开一个工作区）。`worktrees.md` 里“会话在常驻服务里运行时”一段保留了“自定义状态栏收不到 `worktree` 字段”这句，它仍然成立；排错表那一行在 `worktrees.md` 自己的表里，`troubleshooting.md` 里没有。
- **第二部分超出规格书的几处**，都是为了做到“要么送到、要么扩展知道”：`agent.clearQueue(take?)` 新增筛选参数（常驻服务在运行中取回插话时要把扩展的消息留在队列里）；被宿主取走又没在下一次操作前写回的受理消息以 `cancelled` 拒绝，被 `clearSteeringQueue`/`clearFollowUpQueue` 清掉的立即拒绝；交接成功后旧 Agent 队列里还没写入的受理消息以 `stale_extension` 拒绝（`bindAgent` 多一个 `onReplaced` 回调）；`ToolExecutionHost.toolContext` 多一个可选参数。
- **第 4 条“下次启动要求重新确认”**没有单独写起 CLI 的端到端测试，摘要变了之后要求重新确认由现有的 e2e 测试覆盖。

### 另外发现、没有处理的

- 协议的 `thread/fork`、`thread/import` 没有 `permissionMode` 字段。多数情况会复用原工作区、档位不变；只有被别的客户端同时持有时新开工作区，从设置的默认档位开始。
- 用户的 `!` 命令所用的 shell 不随 worktree 移动，进 worktree 后 `!pwd` 还是原目录（TUI 也一样）。
- `ext-lsp` 用 `ctx.cwd` 解析相对路径，在移动发生的那一轮里是旧目录，和密钥守卫原来的问题同一个原因。
- 第三方扩展自己调 `process.cwd()` 时，在常驻服务里拿到的是服务的目录。
- `/trust` 在常驻服务模式下，“只记在内存里”的决定在 TUI 进程里，到不了服务进程（`trust.json` 能写时不受影响）。

这几条登记为技术债 #76。

### 验证

本机（Windows，Node 24.18.1）：

- `npm run check` 通过：格式与静态检查 735 个文件；类型检查 30 个工程；纯度；结构（335 个源文件在行数上限内，`extensions.ts` 1292/1300、`agent-core.ts` 983/1000）；文档链接 2,523 个、带标记的代码块 360 个、双语 60 页结构一致；依赖钉死；shrinkwrap。
- `npm test`：2,326 项，2,322 通过，4 跳过，0 失败。
- `smoke:examples`（27 个入口）、`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:weapp`、`smoke:pack`、`smoke:browser:runtime`（Edge）、`smoke:site-playground`（Edge）通过。
- 全程没有向真实模型发请求。
