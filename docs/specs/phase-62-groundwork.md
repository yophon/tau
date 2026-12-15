# Phase 62：全方位打底子 规格书

> 状态：已完成（2026-10-26）；WSL 里人工看缩放、滚动、选择复制列进真机清单。已确认（2026-10-25）。用户：「都按你的建议来，三那个都archive」——门禁上限降到拆后加 200；依赖升级放在本阶段、代码整理之后；搁置的网关、两个渠道、飞书扩展与 Flutter/RN/小程序示例归档；技术债 #18 在 `../pi` 装依赖后用 pi 的实现生成期望值。
> 对应 roadmap 阶段：Phase 62。起因：P61 后讨论下一阶段，用户：「是得打底子了，我们最近进展太猛了」；第一版草稿只有拆文件与合并重复，用户：「感觉这些优化太少，撑不起一个阶段，我们既然要打底子，就要全方位的搞」。

## 目标

不加功能。P21 以来 40 个阶段、平均一天三四个，整理一遍代码、依赖、测试、CI、文档和账目，让后面的阶段站在实处：

1. **减负**：搁置的部分归档出主干，不再跟着维护、测试和升级。
2. **代码**：快撞线的文件腾出地方，重复实现合成一份，死代码、多余导出、吞掉的错误、类型断言清一遍。
3. **依赖**：落后的大版本升上来（Ink 5→8、React 18→19 等），`npm audit` 清零。
4. **测试与 CI**：补覆盖缺口，查清偶发失败，慢测试提速；CI 加 Windows 与 Node 24。
5. **常驻服务这条线自查**：P56–P60 两天写了约 8700 行，逐文件过一遍并发、资源释放、出错路径与对外暴露的安全面。
6. **文档与账目**：文档逐句对照代码复核；技术债表、各规格书的验收清单与实际对上；欠着的真机验收合成一份清单。
7. **基线**：启动、首屏、长会话、常驻服务内存、测试耗时量一次记下来，本阶段前后各量一次。

## 现状（2026-10-25 量的）

**快撞线的文件**（结构门禁上限）：

| 文件 | 行数/上限 | 剩余 |
|---|---|---|
| `kernel/src/agent.ts` | 2499/2500 | 1 |
| `ext-mcp-http/src/servers.ts` | 1145/1150 | 5 |
| `cli/src/tui/controller.ts` | 1495/1500 | 5 |
| `kernel/src/extensions.ts` | 2338/2350 | 12 |
| `cli/src/server/thread.ts` | 975/1000 | 25 |
| `cli/src/hooks.ts` | 1173/1200 | 27 |
| `cli/src/tui/model.ts` | 1022/1050 | 28 |
| `kernel/src/permission-rules.ts` | 1020/1050 | 30 |

（`ext-feishu/src/index.ts` 与 `gateway/src/gateway.ts` 也快到上限，随归档移走。）

**搁置部分与主干的牵连**：CLI 依赖 `@yophon/tau-gateway` 与 `@yophon/tau-channel-weixin`；CLI 有 21 个源文件提到网关，其中多数是「网关保持原样」的开关（钩子按 P44 前、设置按 P40 前、不加 P41 之后的功能等）；CLI 的会话内定时（P44）借用网关的 cron 解析（`gateway/src/time.ts`）；`smoke:quickjs:mcp` 用 Flutter 示例里的 MCP 服务器；`smoke:weapp` 打包小程序示例；根目录开发依赖 `@modelcontextprotocol/sdk` 只给 Flutter 示例的服务器用。

**代码卫生**：同包内同名的重复实现内核 6 组、CLI 约 14 组；约 285 个导出只在本文件里用，其中 3 个连本文件也没用；9 处空 `catch {}`；61 处 `as unknown as`/`as any`。

**依赖**（`npm outdated`）：Ink 5.2.1→8.0.0、React 18.3→19.3、string-width 7→8、wrap-ansi 9→10（dev，`render/wrap.ts` 是它的逐字节移植）、Preact 10→11（网页客户端）、Biome 2.3→2.6、undici 8.10→8.12、esbuild 小版本；`npm audit` 4 个高危，来自飞书 SDK 带的 axios、follow-redirects，和只给 Flutter 示例用的 MCP SDK。

**测试与 CI**：1536 个测试（1531 通过、5 个在 Windows 上跳过），带覆盖率跑 166 秒。覆盖率（按行/分支/函数）92.7%/82.3%/89.8%；最低的非搁置文件：`clipboard.ts` 24%（要真剪贴板）、`exif-orientation.ts` 28%、`qr.ts` 32%、`open-url.ts` 33%、inline 界面的 `tui/app.ts` 44%（smoke 覆盖、不计入）、`tool-commands.ts` 51%、`dirty-repo.ts` 58%、`modes/repl.ts` 71%。最慢的组：网关 e2e 31 秒、P40c 28 秒、P46c 28 秒、P41b 25 秒、P59 20 秒、P58 17 秒，都是起 CLI 子进程的 e2e。CI 只有 Ubuntu + Node 22；本机开发在 Windows + Node 24。偶发：smoke-tui 在 WSL 里 approval 场景偶尔空屏（P60、P61 各一次）、`smoke:browser:runtime` 在 CI 上超时一次（#36）。

**账目**：P35、P37、P39、P40、P41 的验收清单有 14、20、23、24、15 条没勾；真机验收欠 P34–P49 与 P58–P60（#28）；技术债表 13 条。

## 参照

| 参照 | 用到哪里 |
|---|---|
| pi `packages/agent/src/agent-loop.ts` 的 `streamAssistantResponse` | 内核主循环里「拉流、拼 partial、收 `response_end`」这段照它拆成单独的函数 |
| pi `packages/coding-agent/src/core/extensions/types.ts` 与 `runner.ts` | 扩展的类型与注册表分两个文件 |
| pi 的 `buildSessionContext` | 技术债 #18：用 pi 自己的实现生成会话夹具的期望值 |
| P50、P51 的拆法（D53、D54） | 拆出的部分收 `Pick<…>` 窄接口；内核拆出的模块经 `AgentInternals` 读 Agent 的状态 |
| P42 的 `scripts/bench-long-session.mjs` | 基线里的长会话部分 |
| Ink 6/7/8、React 19 的发布说明 | 依赖升级的改动点（见 62h） |
| `docs/archive/<日期>/` 的做法 | 代码归档同样按日期放进 `archive/<日期>/` |

## 设计

各子阶段各自提交、跑完全量测试再进下一个，提交后推送，CI 逐个验。顺序：先量基线；再归档（后面的整理、升级都不用再管搁置部分）；CI 提前加上 Windows（之后每次推送都在 Windows 上验）；然后动代码、补测试、自查；依赖升级在代码整理之后（出问题分得清是谁的）；文档与账目最后（对着最终的代码写）。

### 62a 基线（动手之前量一次，阶段末再量一次）

- 新脚本 `scripts/baseline.mjs`，各项跑几次取中位数，输出一张表：
  - `tau --version`、`tau --help` 的启动耗时；
  - `tau -p` 对着 mock 服务器跑一轮（含一次工具调用）的总耗时；
  - 常驻服务：起服务到可接入、接入一个会话的耗时，空闲时与跑过 10 轮后的内存；
  - 长会话：`bench-long-session.mjs` 的现有指标；
  - 全量 `npm test` 的墙钟时间。
- TUI 从启动到首屏可输入，在 WSL 的 tmux 里量（脚本里的一项，只在 WSL 跑）。
- 结果记进 `docs/zh/internals/baseline.md`（日期、机器、Node 版本、每项数值），阶段末补第二列。不设门槛，不进 CI（机器噪声大，P42 的经验）。

### 62b 归档搁置部分

**移走什么**（放进 `archive/2026-10-25/`，保持原来的目录结构）：

- 包：`packages/gateway`、`packages/channel-weixin`、`packages/channel-feishu`、`packages/ext-feishu`；
- 示例：`examples/flutter`（手机 app 与电脑端 MCP 服务器，P19 的 cloudflared 隧道在里面）、`examples/rn`、`examples/weapp`；
- CLI：`tau gateway` 子命令（`cli/src/gateway.ts`、`args.ts` 的 `parseGatewayArgs`）与网关的测试（`gateway.test.ts`、`gateway-content.test.ts`，其他测试里只测网关的用例）；
- 文档：`docs/gateway.md` 移进 `docs/archive/2026-10-25/`。

**留下什么**：

- `host-weapp`、`host-rn` 两个适配包留在 `packages/`：它们是嵌入内核的库（README「Embedding the kernel」），有单元测试。`smoke:weapp` 改成直接打包内核与 host-weapp，检查不漏 Node API（原先打包的是示例）。
- `examples/browser`、`examples/extensions` 不在搁置之列，留下。
- CLI 会话内定时用的 cron 解析与时区计算，从 `gateway/src/time.ts` 搬进 CLI（`cli/src/cron.ts`，只搬用到的部分），连同对应的测试（DST、Vixie cron 的用例）。
- `smoke:quickjs:mcp`（裸 QuickJS 里的内核调用真 MCP 服务器）换成仓库里自带的一个最小 MCP 服务器（放进 `test-fixtures/`），不再用 Flutter 示例的。
- **安全相关的一律保留**：secret-guard 挡 `~/.tau/gateway/` 下的配置与渠道数据（机器上可能还留着微信令牌）、凭据审计扫 `gateway/config.json`，照旧。
- `tau audit` 照旧能读旧账本里网关写的记录（`host: gateway`、`trigger: chat|schedule`、`chat_owner` 等取值），只是不再有地方写。

**CLI 里网关专用的分支删掉**：只给网关用的 `WorkspaceSpec` 选项与「保持 P4x 之前的样子」的开关（钩子的 legacy 模式、P40 前的设置键、不加 P41 之后功能的那些判断、网关访客的记忆范围、按主人过滤的网关会话搜索等）。删之前逐个确认：别的宿主（TUI、`-p`、REPL、rpc、ACP、常驻服务）都不设这个选项、或只用缺省值，才删；有别的用处的保留。删完这些宿主的行为一点不变。

**依赖与发布清单**：CLI 的 `dependencies` 去掉网关与微信渠道；根目录开发依赖去掉 MCP SDK；`package-lock.json`、CLI 的 shrinkwrap、`check:types`、`npm test` 的文件列表、`scripts/release-lib.mjs` 的包清单、pack smoke（去掉加载飞书渠道插件那一段）、biome 的 includes、结构门禁的 `LIMITS` 一并更新。

**怎么找回**：`archive/README.md` 写明归档的日期、归档前最后一个能跑的提交、每一项是什么，以及找回的做法（`git checkout <提交> -- packages/gateway` 等，找回后要重新接回 workspaces 与 CLI）。

**文档**：README 删掉网关、飞书、三个示例的段落与包表里的行，写一句「已归档，见 archive/README.md」；roadmap 的 Backlog C 改为「已归档」；技术债 #19、#20（网关）随之删行，#13 的未发布包清单去掉归档的四个，#24（飞书 SDK 的 audit）随之销案；新决策 D63 记归档的范围与理由。

### 62c CI

- gate 加 `windows-latest`（check + test），和 Ubuntu 并行；Ubuntu 上再加一个 Node 24 的 test。公开仓库，Actions 分钟数不收费。
- smoke 照旧只在 Ubuntu（tmux、Chrome）。
- 第一次在 Windows 上跑可能暴露现有问题：属测试本身的修测试，属代码的修代码，写进实施记录。

### 62d 代码结构：拆快撞线的文件

每个文件拆出的是成块的职责，不按行数机械切。具体切口实现时按代码定，方向如下：

| 文件 | 拆出 | 去向 | 拆后目标 |
|---|---|---|---|
| `agent.ts` | ① 拉流、拼 partial、算耗时与费用（pi 的 `streamAssistantResponse`）；② 流失败后的恢复：上下文溢出时压缩重跑、自动重试、换下一个模型（返回「重跑这一轮 / 中止 / 出错结束」，循环照旧自己 `continue`/`return`）；③ 压缩操作 `runCompactionOperation` 及其帮手 | 新文件，例如 `turn-stream.ts`、`turn-recovery.ts`、`compaction-run.ts`；需要的 Agent 状态加进 `AgentInternals` | 2250 行以下 |
| `tui/controller.ts` | ① 输入路由：`filterInput`、按键/文字/序列/鼠标的分派、点击目标定位、挂件/列表/审批面板的点击；② 按键命令表 `execute()`（约 300 行） | `tui/input-router.ts`、`tui/key-commands.ts`，各收 `Pick<TuiController, …>` 的 host 类型 | 1000 行以下 |
| `extensions.ts` | 前约 1350 行的类型（事件、上下文、`ExtensionAPI`），注册表留下 | `extension-types.ts`（照 pi 的 types.ts）；超过 1000 行再按「事件」与「API、上下文」分两份 | 1050 行以下 |
| `ext-mcp-http/src/servers.ts` | `createMcpServers` 这个 851 行的闭包里的提示命令、资源工具同步、`wait_for_mcp_servers` 工具 | 已有的 `prompts.ts`、`resources.ts`，新的 `wait-tool.ts`；共享状态收进一个上下文对象 | 1000 行以下 |
| `server/thread.ts` | 服务端请求的路由（`approve`、`ask`、`send`、`pending`）、补全（autocomplete 链、`completion`、`applyCompletion`） | `server/requests.ts`、`server/completion.ts` | 850 行以下 |
| `hooks.ts` | `createHooksExtension`（310 行，把钩子接到扩展事件上；62b 删掉 legacy 模式后会短一些） | `hooks-extension.ts`；`hooks.ts` 留解析与执行 | 900 行以下 |
| `tui/model.ts` | `reduceEvent`（169 行，内核事件进 UI 状态） | `tui/model-events.ts` | 900 行以下 |
| `permission-rules.ts` | shell 分词（`tokenize`、`matchParen` 等，约 250 行） | `shell-tokens.ts` | 800 行以下 |

- **门禁上限**：拆完仍在 1000 行以上的，上限降到「拆后行数 + 200，取整到 50」；降到 1000 以下的从 `LIMITS` 删掉，走缺省的 1000；新文件超过 1000 行的（可能只有扩展类型）单独列上限并写明原因。规则补进 D54。
- 公开接口不变：内核 barrel 的导出、`Agent` 的公开成员、各包入口都不动。新模块的内部名字进 barrel 测试的 INTERNAL。

### 62e 代码卫生

- **重复实现**：同一个包里的，行为一致的合成一份，放进最贴切的已有模块；不一致的先看哪个对——有意的差别（例如 gitignore 与权限规则两种 glob 方言）改成说明差别的名字，漏改的合成正确的那份并写进实施记录。
  - 内核：`globToRegExp`、`escapeRegExp`、`joinPath`、`hostOf`、`messageText`、`throwIfAborted`（进 `abort.ts`）。
  - CLI：`git()` 包装四份（进 `git-paths.ts`）、`readGitBranch`、`samePath` 三份、`canonical`、`isSymlink`、`expandHome`、`firstLine` 三份、`errorText` 五份、`formatShellOutput`、`resultText` 三份、`contentText`。
  - 跨包的（`installExitHook` 三份、`killProcessTree`、`parseFrontmatter`）：看能否放进它们共同依赖的包（host-node 或 kernel）而不新增依赖方向；不能的保留并在实施记录里说明。
  - 同名但不是一回事的局部小函数（`text`、`str`、`normalize`、`runCommand`、`wrapLine`、`unique` 等）不动。
- **死代码与多余导出**：删掉 3 个连本文件也没用的导出（`LISTEN_VALUES`、`builtinCommands`、`isAbortError`）；其余只在本文件里用的导出去掉 `export`，barrel、包入口、测试用到的照旧导出。用脚本找、`tsc` 验，删完再找一遍没人调用的函数与文件。
- **空 `catch {}`**（9 处）：该让人知道的记日志或带出原因；确实该吞的（例如进程已退出时的清理），加一句注释说明为什么。
- **类型断言**（61 处）：能用类型收窄、类型守卫或改签名去掉的去掉；去不掉的（例如外部 SDK 的类型缺口）留一句注释。

### 62f 测试

- **覆盖缺口**：给低覆盖文件补测试：`tool-commands.ts`（`tau credentials` 的 list、从 stdin 读的 set、remove，`tau mcp login/logout`）、`exif-orientation.ts`（各方向的小图）、`qr.ts`、`open-url.ts`（各平台拼出的命令）、`dirty-repo.ts`、`modes/repl.ts` 的命令分支。`clipboard.ts` 要真剪贴板，进真机清单；inline 的 `tui/app.ts` 由 smoke 覆盖，不硬补。阶段末重跑覆盖率，实施记录写前后数字。
- **偶发失败查到根上**：smoke-tui 的 approval 空屏、`smoke:browser:runtime` 的 CI 超时（#36），以及全量测试里出现过的几处。查到原因修掉；查不到的加诊断输出，写进技术债表。
- **慢测试提速**：最慢的十组逐组看——固定的 `sleep`、过宽的超时、每个用例重起子进程的，能改成等条件、共用进程的改掉。不删用例、不改断言。实施记录写全量墙钟时间的前后数字。
- **在 Windows 上跳过的 5 个测试**：62c 之后 Linux 与 Windows 两边的 CI 都跑；development.md 写明：动到信号、文件权限、REPL 的，本地在 WSL 里跑一遍。
- **技术债 #18**：在 `../pi` 装上 pi 的依赖（只在那个目录，用完删掉 `node_modules`），用 pi 的 `buildSessionContext` 跑 `test-fixtures/pi-1.2.0-session.jsonl`，把输出换成 `session-pi.test.ts` 的期望值；对不上的地方就是 tau 与 pi 的真实差别，修 tau（属有意偏离的写明理由）。

### 62g 常驻服务这条线自查（P56–P60）

- 范围：`packages/protocol`、`cli/src/server/*`、`tui-link.ts`、`local-hub.ts`、`daemon.ts`、`tui/session-client.ts`、`modes/acp*.ts`、`acp-hub.ts`、`packages/web`，约 8700 行，我逐文件读。
- 看什么：
  - **资源**：定时器、socket、订阅、等待中的请求在各种结束路径（断线、停服务、会话关闭、交接）上都放掉；
  - **并发**：通知顺序（`turn/started` 先于回复那类）、重连时的补发、同一会话多客户端同时操作；
  - **出错路径**：工作区打不开、模型出错、客户端发坏数据时，服务不崩、客户端拿到明确的错误；
  - **安全面**：配对码的尝试次数与过期、设备令牌只存哈希、`Origin` 校验、远程连接不能做本机才能做的事（起 stdio MCP、管理配对、停服务等，逐个方法核对）、unix socket 权限与 Windows 命名管道的访问控制。
- 查出的问题：先写复现测试再修；属设计取舍、不该改的写进实施记录。不改协议形状。

### 62h 依赖升级

- **选版本的规则**（同 P59）：每个包取发布满两周的最新版。按 2026-10-25：Ink 8.0.0、React 19.3.0（19.3.1 不满两周）、@types/react 19、string-width 8.3.0、wrap-ansi 10.0.2、Preact 11.0.1、Biome 取 10-11 之前的最新、undici、esbuild 取各自满两周的最新。
- **Ink 5→8、React 18→19**：tau 的全屏绘制用着 Ink 的内部（`lastOutput`、`onRender`、`log`），Ink 8 把 `onRender` 改到帧写出之后才调，`<Static>` 也改了多处；Ink 7 改了 Backspace 与 Escape 的语义（tau 自己解析按键，影响应当不大）。先读 Ink 8 的源码对上这几处内部，再改 `tui/app.ts` 与 `fullscreen.ts`；smoke-tui 两种模式整套过，加 WSL 里人工看一遍缩放、滚动、选择复制。改动大到要重写绘制方式时，停下来问用户。
- **wrap-ansi 10**：`render/wrap.ts` 是 wrap-ansi 9 的移植，有逐字节对照测试。对照不过就照 10 的行为更新移植（先看 10 改了什么）。
- **Preact 11**：网页客户端，`smoke:web` 过。
- **Biome 2.6**：新的 recommended 规则报出来的，修掉或按理由关掉（写进 biome.json 的注释）。
- **`npm audit` 清零**：62b 移走飞书 SDK 与 MCP SDK 之后应当已清零；还有的照规则升。
- 不升：highlight.js 10（pi 同版本，有意）、TypeScript 7（原生实现、没有 tsserver，P45 已知）、@types/node（跟 engines 的 Node 22）、quickjs-emscripten-legacy（有意钉老版本测兼容）。
- 每升一组单独提交；全部升完跑全套 smoke 与基线。

### 62i 文档

- **逐句对照代码复核**（P50 的教训：不照旧文档和记忆重写）：`architecture.md`（按 62b、62d 的变化重写代码地图）、README、`development.md`、`settings.md`、`permissions.md`、`hooks.md`、`protocol.md`、`rpc.md`、`connectors.md`、`subagents.md`、`worktrees.md`、`memory.md`、`audit.md`、`statusline.md`。
- **标清未实测的路径**：README 里明写哪些只有 mock 测试、没对过真端点（`web_search`、Gemini 与 OpenAI Responses 两个提供方、Anthropic 官方端点）。
- `docs/zh/internals/baseline.md`（62a）、`archive/README.md`（62b）。

### 62j 账目

- **验收清单对账**：P35、P37、P39、P40、P41 没勾的项逐条核——有测试或这次能实测证明的，勾上并注明证据（测试名或实测方式）；只能真机验的，移进下面的真机清单；做不到或后来改了的，如实标注；属于归档部分的，标「已归档」。
- **真机验收合成一份清单**（#28）：`docs/zh/internals/device-acceptance.md`，P34–P49、P58–P60 所有只能真机验的项，按功能分组（输入与按键、剪贴板与图片、通知、全屏显示、MCP 网页登录、常驻服务与多客户端、手机、编辑器），每组按「最可能出问题」排序，每条写清步骤与预期。用户找时间走一遍；这一阶段不要求走完。
- **技术债表逐条复核**：还清的删行（预计 #18、#19、#20、#24、#25、#27、#31、#32，#36 视 62f 结果），过时的改写，这次新发现的登记。

## 范围内

- 62a–62j 全部。
- 文档归档按 development.md：规格书实施记录、roadmap 一行、architecture.md、CHANGELOG（归档记 Removed；依赖升级与自查修掉的 bug 记 Changed/Fixed；纯整理记一行）、decisions.md（D63 归档；门禁上限的新规则补进 D54）、CLAUDE.md 的决策编号范围。

## 范围外（明确不做，防蔓延）

- 新功能；协议形状的变化；除修 bug 与归档外的行为变化。测试不删、断言不改——例外：随归档移走的网关测试；修 bug 时按新的正确行为改的，实施记录逐条写明。
- 归档部分的任何修改（原样移走）。
- 发布 0.4.0（#13 照旧推迟）。
- 走完真机验收清单（这一阶段只把清单做出来）。
- P39a 被拦下的三项（Backlog C）。

## 验收清单

- [x] 62a：`scripts/baseline.mjs` 可跑，`docs/zh/internals/baseline.md` 有阶段前后两列
- [x] 62b：七项移进 `archive/2026-10-25/`；`tau gateway` 不再存在；CLI 只给网关用的分支删掉，其他宿主行为不变；cron 搬进 CLI 且测试随行；`smoke:weapp`、`smoke:quickjs:mcp` 改完通过；`archive/README.md` 写明找回方法；secret-guard 与凭据审计对网关文件的保护照旧
- [x] 62c：CI 的 Ubuntu Node 22、Ubuntu Node 24、Windows 三路 gate 与 smoke 全绿
- [ ] 62d：8 个文件都在拆后目标以内；`check-structure.mjs` 的上限按规则更新（`extensions.ts` 拆后 1100 行，超目标 50 行，见实施记录 62d 的偏差）
- [x] 62e：列出的重复各自只剩一份或改名说明差别；死代码、多余导出、空 `catch`、类型断言处理完，实施记录有数字
- [x] 62f：补的测试通过；偶发失败各有结论；全量测试墙钟时间前后对比；#18 的期望值来自 pi 的实现
- [x] 62g：自查记录（看了哪些文件、发现什么、怎么处理）写进实施记录；修掉的问题各有测试
- [ ] 62h：依赖按规则升完；`npm audit` 无高危；smoke-tui 两种模式整套、`smoke:web`、pack smoke 通过；WSL 里人工看过缩放、滚动、选择复制（人工看缩放、滚动、选择复制列进真机清单）
- [x] 62i：所列文档逐句核过；README 标明未实测路径
- [x] 62j：五份规格书的清单对完账；`docs/zh/internals/device-acceptance.md` 成稿；技术债表复核完
- [x] 真 DeepSeek 回归：`-p` 带工具调用；从不通的端口降级到 DeepSeek（走拆出去的重试与换模型）；REPL、rpc、ACP 各一轮；WSL 里 TUI 一轮（审批、Ctrl+C、`/compact`、缩放）；常驻服务两端接同一会话；会话内定时（`/loop` 或 `cron_create`，走搬进 CLI 的 cron）（见实施记录「收尾」）
- [x] DoD 通用项（见 development.md）（每个子阶段：check、全量测试；最后一次改代码的提交 e3d4a11 的 CI 三路 gate、smoke、dialects 全绿，之后只改文档）

## 风险

- **体量**：十个子阶段，比 P50 大。按顺序逐个提交，每个子阶段跑完全量测试再进下一个；中途发现某项代价远超收益，停下来问用户，不硬做。
- **归档的牵连**：网关专用的开关散在 CLI 的 21 个文件里，删错一个会改了别的宿主的行为。逐个确认只有网关在用才删；全量测试与 smoke 守住其他宿主。
- **拆主循环**：重试、溢出恢复、换模型那段状态多（`retryAttempt`、`overflowRecoveryAttempted`、`hasMoreToolCalls`、`state.turnIndex`）。拆成返回决定的函数，循环自己决定 `continue`/`return`；现有测试（P40d、P54c、自动重试）覆盖这几条路，再加真 DeepSeek 的降级一次。
- **Ink 8**：内部接口可能已经变了，全屏绘制要跟着改，这是本阶段最可能拖时间的一项。
- **Windows CI**：第一次跑可能红一片，要留出修的时间。

## 实施记录

### 62a 基线（0ddc8d4）

- `scripts/baseline.mjs` 与 `docs/zh/internals/baseline.md`（阶段前一列）。各项见 baseline.md；Windows 上 `tau --version` 406 ms、`-p` 一轮 693 ms、常驻服务空闲 105 MB、全量测试 165 秒。
- **量的时候发现的**：WSL 里的仓库副本（smoke-tui 在那里跑，P48）`tau --version` 要 2.3 秒、TUI 首屏 4.9 秒。原因是 npm 的工作区链接在 Windows 上是 junction，经 rsync 进 WSL 变成指向 `/mnt/d/…` 的绝对链接，按包名的导入仍走 9P。新脚本 `scripts/wsl-copy.sh` 同步后把链接改指副本内部（0.29 秒、0.76 秒），`smoke-tui-wsl.sh` 改用它。smoke-tui 偶发的首屏空白可能与此有关，留给 62f 看。

### 62b 归档

- **移进 `archive/2026-10-25/`**：`packages/gateway`、`channel-weixin`、`channel-feishu`、`ext-feishu`，`examples/flutter`、`rn`、`weapp`，CLI 的 `gateway.ts` 与 `gateway.test.ts`、`gateway-content.test.ts`；`docs/gateway.md` 进 `docs/archive/2026-10-25/`。`archive/README.md` 记下归档前最后一个提交 `0ddc8d4` 与找回的做法。
- **CLI 删掉的网关专用部分**：`WorkspaceSpec` 的 `sessionDir`、`promptNote`、`extensions`、`memory`、`askUser`、`permissionRules`、`backgroundOnTimeout`、`extendedSettings`、`audit` 九个选项（逐个核对过：TUI、`-p`、REPL、rpc、ACP、常驻服务都不设）及其分支；`loadExtensionRegistry` 的 `memory`、`extendedSettings` 参数；内置扩展的 `resources`/`extended` 开关与访客记忆；钩子的 legacy 模式；`withoutP40Keys`；会话搜索的 `ownerOnly`（不再搜 `~/.tau/gateway/sessions`）；`ask_user` 的 `unavailable`；`auditedApproval` 的聊天审批参数；`main.ts`、`args.ts` 里的 `tau gateway`（现在报一句已归档，不再把 "gateway" 当提示词）。
- **留下的**：secret-guard 与凭据审计对 `~/.tau/gateway/` 的保护；审计类型里网关的取值（读旧记录）；各库自己的选项（host-node 的 `moveOnTimeout`、ext-mcp-http 的 `resourceTools` 等、ext-subagents 的 `sendMessage`/`persist`、`ask_user` 的 `freeAnswer`），它们是库的公开选项、有各自的测试，CLI 只是不再传。`backgroundTasksText`（/tasks 的文字版）原先给网关的聊天命令用，现在只有测试用它校验渲染，留给 62e 判断。
- **搬进 CLI**：`cli/src/cron.ts`（网关 `time.ts` 里会话内定时用到的部分）与 `cron.test.ts`（网关的四个 cron 用例）。
- **随归档删掉的测试用例**（都是只测网关的）：审计的聊天审批、`ask_user` 的定时任务无人可答、P44 与 P49 的 legacy 钩子、P40 前的设置键、P53 的一条「网关看不到 continueOnMaxTokens」断言；P46 的「send_message 不在网关里」改成只测正面（内置工具里有它）。会话搜索的测试原先用网关的主人与访客会话当夹具：主人那条换成普通会话，「访客看不到别人的」换成「搜索范围外的目录读不到」，断言的意思不变。
- **smoke**：`smoke:weapp` 改为 `scripts/smoke-weapp.mjs`（内联入口，内核加 host-weapp 加一个静态扩展，检查不漏 Node API）；`smoke:quickjs:mcp` 改连 `test-fixtures/mcp-http-server.mjs`（无 SDK 的最小 Streamable HTTP 服务器），删掉 P19 认证锁定那段（测的是归档服务器自己的功能）；pack smoke 删掉网关加载飞书插件那段。三个都本地跑过。
- **依赖**：少了 120 个包（飞书 SDK、axios、follow-redirects、MCP SDK 等）。`npm audit`：原来 4 个高危消失；新出 undici 8.10.2 一个高危（三条 10 月的公告，8.12.2 起修复），62h 处理，技术债 #24 改写。
- **测试**：1430 个（1426 通过、4 跳过）；原 1536 个里随归档移走 110 个，新增 cron 4 个。第一遍全量有一个失败：子进程里 Node 自带的类型剥离（amaro）编译 WebAssembly 出错（`CompileError: … f32.copysign`），与改动无关，单独重跑与第二遍全量都通过。

### 62c CI

- gate 改成三路矩阵：Ubuntu + Node 22、Ubuntu + Node 24、Windows + Node 22（4071798）。第一次跑 Ubuntu Node 22 绿，另两路红，原因与处理：
  - **8.3 短路径**（Windows 5 个 worktree 测试、TUI 扩展界面测试）：CI 的临时目录是 `C:\Users\RUNNER~1\…`，git 与 `realpathSync.native` 给出长路径 `runneradmin`；测试拿 `realpathSync`（不展开短名）的结果比。测试改用 `realpathSync.native`，TUI 测试台的工作目录也取真实路径（短名下的目录不显示成 `~`，状态栏被挤掉一项）。代码里几份路径比较的实现不一致（`git-paths` 的 `canonical` 用不展开短名的 `realpathSync`，ACP 的 `samePath` 只 `resolve`），合并时统一（62e）。
  - **CI 的 Windows 以管理员运行**：tau 按设计在管理员下不用常驻服务（照 Codex），P58 的四个「用哪个中枢」测试与 P60 的「编辑器接终端的会话」测试在管理员下改为跳过并写明原因（`tui-link.ts` 的 `elevatedOnWindows` 导出给测试用）。
  - **P56 的补发断言是竞态**（Windows 与 Node 24 都出现）：取「看到的最后一条」之后，会话收尾还可能再发一条，补发因此多一条。断言改成：看到的都补发了、补发到的不早于看到的。
- 修好后 CI 三路 gate、smoke、dialects 全绿（run 40264761526）。

### 62d 拆文件

| 文件 | 拆前 | 拆后 | 拆出 |
|---|---|---|---|
| `kernel/src/agent.ts` | 2499 | 2214 | `turn-stream.ts`（拉流，pi 的 `streamAssistantResponse`）、`turn-recovery.ts`（失败后的溢出压缩重跑、重试、换模型，返回「重跑 / 中止 / 出错」，循环自己 `continue`/`return`）、`compaction-run.ts`（一次压缩，`compact()` 与循环共用）；`throwIfAborted` 进 `abort.ts`（内核两份合一，报错文字用参数保留） |
| `cli/src/tui/controller.ts` | 1495 | 939 | `tui/key-commands.ts`（按键命令表，连同连按 Esc、Ctrl+C 两次的计时与 `/btw` 的滚动上限）、`tui/input-router.ts`（按键、粘贴、鼠标与焦点报告的分派，点击目标，挂件、列表、审批面板的点击）；控制器上外部用到的 `filterInput`、`setLayout`、`execute` 等留作一行转调，加了 `repaintAll()` |
| `kernel/src/extensions.ts` | 2338 | 1100 | `extension-events.ts`（事件与结果，连同注册表用的 `HandlerLists`）、`extension-types.ts`（API、上下文、注册类型）；`extensions.ts` 用 `export *` 转出，别处的 import 不变 |
| `ext-mcp-http/src/servers.ts` | 1145 | 986 | `wait-tool.ts`（`wait_for_mcp_servers`）；`prompts.ts` 加 `createPromptCommands`、`resources.ts` 加 `mcpResourceServer`、`mentions.ts` 加 `listMentionResources`；删掉只写不读的 `promptCommandNames` |
| `cli/src/server/thread.ts` | 975 | 847 | `server/requests.ts`（`ThreadRequests`：发给所有客户端、先答为准、撤回、补发，连同审批的参数组装）、`server/completion.ts`（扩展的输入补全链） |
| `cli/src/hooks.ts` | 1173（62b 后 1134） | 712 | `hooks-extension.ts`（把钩子接到扩展事件上、PostToolBatch、PermissionRequest 先答）；导入它们的四个源文件与四个测试改从新文件导入，避免两个模块互相运行时导入 |
| `cli/src/tui/model.ts` | 1022 | 825 | `tui/model-blocks.ts`（实时块怎么变：编号、推入、分组、流式追加、改工具块、可读的错误与 diff） |
| `kernel/src/permission-rules.ts` | 1020 | 688 | `shell-tokens.ts`（shell 分词：引号、运算符、重定向、heredoc、嵌套命令） |

- **与规格的偏差**：
  - `extensions.ts` 拆后 1100 行，比目标 1050 多 50 行：其中约 80 行是事件类型的导入清单（biome 一名一行）。
  - `model.ts` 移出的是实时块的小函数，不是 `reduceEvent`：`reduceEvent` 用到十几个这类小函数，单独移走会让两个模块互相运行时导入。
- **门禁上限**按确认的规则改：拆完仍超 1000 行的 `agent.ts` 2450、`extensions.ts` 1300；其余六个降到 1000 以下，从 `LIMITS` 删掉。`main.ts` 原来的 1000 与缺省相同，一并删去。`commands.ts`、`ext-mcp-http/src/client.ts` 不在这次拆的范围，上限照旧。
- 内核新模块的导出列进 barrel 测试的 INTERNAL；没有行为变化，测试只改了导入路径。

### 62e 代码卫生

- **重复实现**：
  - 合并：CLI 的 `errorText`（四份）、`formatShellOutput`（两份）、`isSymlink`（两份）、`expandHome`（两份，等价）进 `util.ts`；`firstLine` 三份里两份相同、`util.ts` 那份截断后多一个字符，合成「不超过 max 个字符」的一份（`tui/format.ts` 转出 `util.ts` 的，REPL 与 workspace 照旧传 120）；内核的 `escapeRegExp` 两份合一（`search-tools.ts` 导出，权限规则导入）；控制器转调 `git-paths` 的 `readGitBranch` 去掉。
  - 路径比较统一成 `git-paths.ts` 的 `comparablePath`（`realpathSync.native` 加 Windows 下折叠大小写）：`worktree.ts` 的 `samePath`、`worktree-tools.ts` 的 `canonical`、ACP 的 `samePath`（原来只 `resolve`）、`git-paths` 自己的 `canonical`（原来用不展开 8.3 短名的 `realpathSync`、不折叠大小写）都改用它。后两处是**修正**：Windows 上短名、大小写不同的同一路径原来比不上。
  - `permissions.ts` 与 `worktree-tools.ts` 两份「安静的 git」合成 `git-paths.ts` 的 `gitQuiet`（权限那三处照旧 5 秒超时）；另两份行为不同，改名说明：`worktree.ts` 的 `gitOrThrow`（失败带出 stderr）、`git-diff.ts` 的 `gitExit`（异步、退出码 1 也算结果）。
  - 改名不合并（有意的差别）：权限规则的 `ruleGlobToRegExp`（没有 `{}`、`[]`，`**/` 可匹配零层）与 `search-tools` 的 gitignore 式 `globToRegExp`；`search-tools` 的 `joinRelative` 与 `context-files` 的 `joinWithSeparator`；`openai.ts` 的 `authorityOf`（原样的主机加端口）与权限规则的 `hostOf`（小写主机名）；`session.ts` 的 `contentLine` 与 `messages.ts` 的 `messageText`；`hooks-extension` 的 `joinedText`、ACP 的 `textWithPlaceholders`、`server/items` 的 `textAndImageMarks`；导出 HTML 的 `textWithPlaceholders` 与会话树的 `plainText`。
  - 跨包的不合：`installExitHook`、`killProcessTree` 是 Node 进程工具，合到 host-node 要让 ext-mcp、ext-lsp 新依赖它；`parseFrontmatter` 两份返回形状不同，合进内核会多一个为扩展服务的公开接口。
- **死代码与多余导出**：删掉 `LISTEN_VALUES`、`builtinCommands`、`isAbortError`；工作区的 `fs` 选项（P29 经编辑器读写，P60 起没人设）；`tui/runs.ts` 里没人用的 `formatShellOutput` 导出；网关的「今天几轮」统计 `totals`、`totalsText`、`startOfToday`（只剩测试在用，随归档删掉对应断言）。112 个只在本文件里用的函数、常量、类去掉 `export`（都不在包的导出入口里）；类型的 `export` 不动。`backgroundTasksText` 留下：它是 /tasks 的文字版，测试靠它校验渲染。
- **空 `catch`**：9 个文件 12 处都是该吞的（退出时清理已结束的进程、坏 JSON 或坏 URL 走缺省、关已断开的 socket、浏览器存储不可用、列目录时文件被删），各加一句注释。
- **类型断言**：61 处 → 41 处。协议线上的 JSON 与内核类型之间的 28 处收进新文件 `cli/src/wire.ts`（16 个转换函数，在那里说明一次：tau/1 原样携带内核的值，P57）；Node 计时器的 `unref` 两处本来不需要断言，去掉。其余 25 处（校验过的解析结果、WebSocket 与 readline 的运行时对象、结构上是 JSON 的值、Proxy）各加一句注释。**顺带查出**：RPC 与 TUI 把可能缺失的 `params.form` 直接断言成 `UiForm`，缺失时会在读 `title` 时崩；照 ACP 已有的做法补上缺省表单。
- 没改：scripts 里几处 Windows 上用 `shell: true` 跑 `npm.cmd` 并传参数数组，Node 24 报 DEP0190 弃用警告，登记为技术债。
- **漏跑的一步**：62e 提交前没跑 pack smoke。它的 TUI 消费端只拷列出的 CLI 模块，新加的 `wire.ts` 没在单子上，CI 的 smoke 红了一次；`util.ts` 加载时读 `package.json`，于是把它用到的两个文字函数移进新文件 `text.ts`，单子补上 `text.js`、`wire.js`（8bd2a2d）。以后新加 TUI 会导入的 CLI 根目录模块，提交前跑 `npm run smoke:pack`。

### 62f 测试

- **补的测试**（c1835c2）：`cli/test/p62.test.ts` 7 个——`tau credentials` 的 set（从 stdin 读、去掉末尾换行）、list（不打印值、标出用在哪个文件）、remove 与坏名字，`tau mcp logout`，二维码，`openUrlCommand`，未提交文件计数，REPL 的 `/name`、`/sessions`、`/compact` 与 `--no-session` 下的回答；`host-node/test/p62-exif.test.ts` 2 个——手拼 JPEG APP1 与 WebP EXIF 块，八个方向、两种字节序。`clipboard.ts` 要真剪贴板、inline 的 `tui/app.ts` 由 smoke 覆盖，照规格不硬补。
- **顺带修的**：`open-url.ts` 原来在 Windows 上用 `cmd /c start` 打开链接，cmd 把 `&` 当命令分隔符，OAuth 登录地址在第一个 `&` 处被截断；改用 `rundll32 url.dll,FileProtocolHandler`，并只接受 `http(s):` 与 `file:`。`tau credentials` 的帮助里去掉网关。
- **覆盖率**（按行/分支/函数，全量带覆盖率）：92.7/82.3/89.8 → 94.0/83.2/91.5。

  | 文件 | 前 | 后 |
  |---|---|---|
  | `cli/src/tool-commands.ts` | 50.8/50.8/64.7 | 74.5/44.6/73.9 |
  | `host-node/src/image/exif-orientation.ts` | 27.6/13.6/18.2 | 89.7/85.3/100 |
  | `cli/src/qr.ts` | 32.1/100/0 | 100/100/100 |
  | `cli/src/open-url.ts` | 33.3/100/0 | 62.1/100/50（`openUrl` 本身要起浏览器，只测拼出的命令） |
  | `cli/src/dirty-repo.ts` | 58.3/100/50 | 100/100/100 |
  | `cli/src/modes/repl.ts` | 70.5/52.3/53.9 | 81.5/64.7/53.9 |

- **测试数**：1439 个（1435 通过、4 跳过），62b 后的 1430 个加这次的 9 个。
- **偶发失败**：
  - smoke-tui 的 approval 空屏：62a 修了 WSL 副本里指向 `/mnt/d` 的工作区链接之后，在 WSL 里把 smoke-tui 两种模式各完整跑了一遍（各 41 个场景，approval 在内），都通过，没再出现。原因按 62a 的发现推断为启动时经 9P 读文件卡住，跑一遍不算证明，以后再出现照旧记下。
  - `smoke:browser:runtime` 在 CI 上超时（#36）：本地与 CI 都没复现；超时放宽到 40 秒，并在超时报错里带上页面何时发出第一个模型请求，下次出现能看出卡在页面加载还是模型那边。#36 留在技术债表。
  - 本机全量测试里两次（62b、62g 各一次）有一个测试进程没起来：Node 自带的类型剥离（amaro）编译它内置的 WebAssembly 时报错，两次报错的函数与位置都不同。字节是 Node 二进制里的常量，推断是这台机器上 V8 的偶发问题，与 tau 无关；CI 上没出现过，单独跑与整套重跑都通过。不处理，再出现照样整套重跑。
- **慢测试**：最慢的组都是起 CLI 子进程的 e2e（P46c 26 秒、P41b 25 秒、P40c 23 秒、P59 20 秒、P58 17 秒）。这台 Windows 机器上光起一个 Node 进程就要约 330 毫秒（WSL 里约 30 毫秒），`tau --version` 406 毫秒，tau 自己只占约 80 毫秒；剩下的固定等待（P46 worktree 的 2.5 秒分块、ext-subagents 的 800 毫秒）是在排先后顺序，换成等条件要改用例结构，规格不允许。所以没有改，墙钟持平：全量带覆盖率 166 秒 → 164 秒（归档移走 110 个测试，与新增的抵掉）。
- **Windows 上跳过的测试**：62c 起 Linux 与 Windows 两边的 CI 都跑；development.md 写明改了信号、文件权限或 REPL 时，本地在 WSL 里跑对应的测试文件（给了命令，`e2e.test.ts` 在 WSL 里试过）。
- **技术债 #18**：在 `../pi`（v1.4.0）只给 coding-agent 工作区装依赖（`npm ci --ignore-scripts`，227 个包），不编译 dist，用一个解析钩子把 `@earendil-works/*` 指到各包的 `src/index.ts`，跑 pi 的 `buildSessionContext`、`buildSessionProjection`、`getCurrentSystemPrompt`、`getCurrentTools`、`getSessionName`、`getUsageCostBreakdown`。`session-pi.test.ts` 前两个测试的期望值（恢复后的消息、system prompt、工具、会话名、`a4000001` 之前的投影与工具结果、usage 合计 5950）与 pi 的输出逐项一致，tau 不用改；测试头部的说明改成已用 pi 的实现核对。用完删掉了 `../pi/node_modules`。

### 62g 常驻服务这条线自查

- **读了哪些**：逐行读的：`protocol/src` 的 `jsonrpc.ts`、`transport.ts`、`client.ts`；`cli/src/server/` 的 `hub.ts`、`thread.ts`、`requests.ts`、`completion.ts`、`control.ts`、`ui.ts`、`items.ts`、`devices.ts`、`remote.ts`、`serve.ts`；`daemon.ts`、`tui-link.ts`、`local-hub.ts`、`acp-hub.ts`；`web/src/connection.ts`。只读了相关部分的：`tui/session-client.ts`（连接、重连、加入）、`modes/acp.ts`（读入与派发、坏输入）、`web/src` 的链接与登录页（`markdown.ts`、`views.tsx`）。没细读：`protocol/src/types.ts`（只对照字段）、`server/native.ts`、`modes/acp-updates.ts`（数据转换，不碰资源与权限）。
- **查出并修掉的**（`cli/test/p62-resident.test.ts` 9 个测试，修之前各自按预期失败）：

  | 发现 | 后果 | 修法 |
  |---|---|---|
  | 远程端口上被拒的 WebSocket upgrade（路径或 `Origin` 不对），客户端随后发 RST | Node 在 upgrade 之后不再管这个 socket 的错误，`ECONNRESET` 没人接，**进程退出**；不用配对，能连上端口就行 | upgrade 一进来先给 socket 挂错误处理 |
  | 合法 JSON 但不是对象的消息（`5`、`null`、`"x"`） | `JsonRpcPeer` 用 `in` 判断消息种类，抛 TypeError，**进程退出**；WebSocket 上不用配对，本机 socket 与 stdio 同样 | 不是对象（含数组）的消息丢掉，与不是 JSON 的行一样 |
  | `turn/start` 不带 `input` 或形状不对 | 轮在没有请求等着的地方失败，成了没接住的 rejection，**进程退出**，会话的轮也一直开着 | 中枢校验 `input`（文字，或 text、image 块），别的回 `-32602`；`runTurn` 把开始轮的几步也放进 `try`，出什么错都以出错结束这一轮 |
  | `server/shutdown` 不查连接来自哪里 | 配对过的远程设备能停掉服务 | 只接受本机的连接，与管设备一样 |
  | 两个客户端同时打开同一个存档会话：一个 `thread/resume`，一个从别的会话换过来（`previousThreadId`） | 换会话的路径不看「正在打开」的表，开出第二个线程，**两个线程写同一个文件** | `load` 与换会话共用一张认领表：检查与认领之间不 `await`，正在打开的就等那一次 |
  | 客户端加入后立刻离开 | 加入时排在下一轮事件循环里补发的待答请求，照样发给已经离开的它，它的回答也算数 | 补发前看它还在不在 |
  | `tau serve stop` 遇上答不了协议的另一版本的服务 | 直接 SIGKILL，正在跑的轮没有宽限期 | 先 SIGTERM（tau 收到它就优雅退出），等宽限期加 10 秒，还在才强杀 |

- **看过、不改的**：
  - **配对与令牌**：6 位码、10 分钟、同一个码错 5 次作废、一次只有一个码；令牌只存 SHA-256、定长比较；`/pair` 与 `/rpc` 查 `Origin`；`devices.json` 0600、所在目录 0700。与规格一致。别人连错 5 次能把正在等的码作废（只能本机再发一个），不算问题。
  - **本机通道的访问控制**：Unix socket 靠 0700 的目录（`prepareUserDirectory` 拒绝别人的目录与符号链接）。Windows 命名管道由 Node（libuv）按缺省安全描述符建：本用户、管理员、SYSTEM 完全控制，Everyone 只读。只读连上的发不了 `initialize`，服务在 `initialize` 之前什么也不发，所以别的用户驱动不了 tau；与 protocol.md「只有本用户、管理员与 SYSTEM 能写」一致。
  - **远程设备能做什么**：配对过的设备当作用户本人（P59 的设计）——任何目录开会话、`!` 命令（`thread/bash`）、改权限模式、导入任意路径的会话文件，与在终端里一样。只给本机的：管设备、停服务（这次补上）、带 MCP server（P60）。
  - **通知顺序**：`turn/start` 让一轮立刻开始时，`turn/started` 先于应答到达。ACP 适配层与网页客户端都按这个顺序写的，不改；protocol.md 补了一句。
  - **重连**：TUI 的会话客户端重连有总时限、退避到 4 秒，重连后用 `thread/resume` 重新加入；网页客户端退避 1、2、4…30 秒。补发的竞态（P56）62c 已修。
  - **资源**：断线时连接的订阅撤掉、发给它的请求副本撤回；会话停下时待答请求按缺省结算；停服务时连接全关、会话全停、socket 文件与 `daemon.json` 删掉、最多等一秒让连接写完；交接后旧线程不再有订阅者。只有一处一直留着：列会话、读存档用的「目录工作区」（每个问过的目录一个，加载扩展但不起 MCP，扩展收不到 `session_start`，不会起进程），服务活着时不释放，内存随问过的目录数增长。记下不改。
  - **客户端给的宽度没有上限**：扩展组件按它画，极端值可能多占内存；画出错只回错误，不崩。记下不改。
  - **网页客户端**：链接只放行 `http(s):` 与 `mailto:`，登录页链接只取 `http(s)`；令牌存在 `localStorage`（同源，CSP 不许外部脚本）。`initialize` 没有超时：服务接了 WebSocket 却不回时页面停在「连接中」。记下不改。
  - **没有加进程级的 `unhandledRejection` 处理**：常驻服务里没接住的错误仍让进程退出（Node 缺省）。这次把查到的路径都堵上了；全局吞掉会让状态半坏的服务继续跑，还会盖住问题。
  - **`tau serve remote on|off` 重启服务时丢掉上次 `tau serve start` 的参数**：登记为技术债 #38。
- 文档：protocol.md（坏消息丢掉、`input` 校验、`turn/started` 的顺序、`server/shutdown` 只给本机、停另一版本的服务）、architecture.md（中枢、`daemon.ts`、协议包三处）、CHANGELOG（Fixed，连同 62e、62f 里用户看得到的修正）。
- 验证：全量测试 1448 个（1444 通过、4 跳过；第一遍撞上上面那个 amaro 偶发，整套重跑全过）；WSL 里 smoke-tui 默认模式整套 41 个场景通过（中枢换会话的路径改过）。

### 62h 依赖升级

- **版本**（按 2026-10-26，取发布满两周的最新版）：esbuild 0.28.2（4146c19）；Preact 11.0.1（faa52f4，11.0.2 是 10-23 发的）；Biome 2.5.15（20706a2）；Ink 8.0.0 + React 19.3.0 + @types/react 19.3.0 + string-width 8.3.0 + wrap-ansi 10.0.2（a4cfa75）。不升的照规格：highlight.js 10、TypeScript 7、@types/node、quickjs-emscripten-legacy。
- **与规格的偏差**：
  - Biome 规格里写的是 2.6，可 2.6.0 是 10-21 才发的，不满两周，取 2.5.15。新规则报出的：测试里 16 处 `(a?.b as T).c`（`noUnsafeOptionalChaining`，改成 `(a?.b as T | undefined)?.c` 或先取值再判断）；`useHyperlinks`、`useMarkdownTransforms` 被当成 React hook（`useHookAtTopLevel`，其实是设置模块状态的函数，改名 `setHyperlinks`、`setMarkdownTransforms`）；4 处 `!x || x.k !== v` 写成 `x?.k !== v`；格式化规则对「最后一个参数是函数」的调用排法变了（测试大段重排，内容不变）。
  - string-width、wrap-ansi 没有各自单独提交：Ink 8 依赖的正是 string-width ^8.3.0、wrap-ansi ^10.0.2，TUI 量宽与折行要和 Ink 一致，三者与 React 一起作一组。
  - Preact 11 按 `type` 的字面值区分 input 的属性类型，表单对话框的文字框与数字框拆成两个元素。
- **wrap-ansi 10**：几乎重写（222 行到 662 行）：按字素簇断长词、tab 展开到 8 的倍数、文字先 NFC 规范化、换行处关掉并重开全部生效的样式（9 只重开最后一个简单 SGR）、超链接带参数。直接用 wrap-ansi 10 比移植慢约 2.3 倍，所以照 10 重写移植，保留不改变输出的捷径（ASCII 不做规范化、只有一行时不做样式恢复、SGR 参数解析结果缓存）。与 wrap-ansi 10 在 4000 段随机文本与各宽度的样式文字上逐字节一致；按文本类型计时，短的带样式行、纯代码与旧移植持平或更快，长的带样式行与中文段落慢约 25–50%，整体比 wrap-ansi 10 快约 1.7 倍。
- **Ink 8 对上 tau 用的内部**（先读了 Ink 8 的 `ink.js`、`log-update.js`、`Static`、`render.js`）：
  - 全屏：Ink 8 写帧时另外写出同步输出的开头与结尾、光标显隐与定位，Windows 上整屏帧还先写 `homeAndEraseDown`；tau 原来按 Ink 5 的写法解析这些写入，会把它们当成画面。改成 stdout 代理丢掉 Ink 的写入（只放行显示与隐藏光标），每次渲染后（Ink 的 `onRender` 选项）从实例的 `lastOutput` 取这一帧，照旧只重写变了的行。绘制方式（tau 自己按行画）没变，所以没有停下来问。
  - React 19.3 的 reconciler 没有了 legacy root 的同步提交：外部 store 的更新在微任务里才提交，全屏缩放时先画了一帧「旧树、新宽度」的整屏，再出一帧差分，smoke 的「每一帧都是整屏」因此失败。`TuiStore.flush()` 通知完之后经 Ink 的 reconciler（`flushSyncWork`，Ink 自己的 `render` 也这样做）当场提交，由 app 注入。
  - 内联：缩放时的即时重画先冲掉 Ink 8 新加的写入节流，再把 `lastOutputToRender`、`lastOutputHeight` 也清零。Ink 8 在主屏不再重放 `<Static>` 的历史（只在 debug 与备用屏累积 `fullStaticOutput`），重画前清空它的钩子 `setBeforeRedraw` 随之删掉，连同它的测试。
  - `useStdout()` 的类型放宽成任意可写流：新文件 `tui/terminal.ts` 读一次尺寸与颜色。
  - Ink 7 改的 Backspace 与 Escape：tau 自己解析按键；启动对话框（`startup.ts`）用 Ink 的按键，Backspace 与 Delete 本来就同样处理。
  - 测试：`tui-commands` 的 `/usage` 测试等的那句话第一张表里就有，Ink 8 的出帧时机把它暴露出来；改成等带这一轮的那张表。
- **验证**：check、全量测试（1447 个）、WSL 里 smoke-tui 两种模式整套（各 41 个场景）、pack smoke、`smoke:web`、`build:web`、`smoke:weapp`、`smoke:quickjs`、`smoke:quickjs:mcp`、`smoke:browser`、`smoke:browser:runtime` 通过。WSL 里人工看缩放、滚动、选择复制还没做（要用户在真终端里看），列进真机验收。
- **undici 与 `npm audit`**：`npm audit` 剩一个高危，undici 8.10.2 的三条 10 月公告，8.12.2 起修复；8.12.2 是 10-15 发的，不满两周。三条里两条中危碰不到 tau（undici 的 `EventSource`、`fetch` 的 `integrity`，tau 都不用）；高危那条（GHSA-xjj6-f33q-929c）碰得到：tau 用 `undici.install()` 把全局 `fetch` 换成 undici 的，`web_fetch` 抓任意网址也走它。先写复现（`subcommands-and-small-modules.test.ts`「a response with too many content-encodings fails its request and nothing else」：本地服务回 6 个编码、发一点数据就断开），8.10.2 上 `fetch` 被拒之后响应体的流报错没人接，进程退出；用户定作安全例外（「升吧」），升到 8.12.2 后通过，`npm audit` 0 个。选版本的规则连同这条例外写进 development.md。

### 62i 文档

- **怎么核的**：能机械对的用脚本对代码，其余逐句读、遇到具体说法（数字、命令、键名、行为）就去代码里查。逐句读完的：README、README.zh-CN、`development.md`、`settings.md`、`permissions.md`、`hooks.md`、`protocol.md`、`rpc.md`、`connectors.md`、`subagents.md`、`worktrees.md`、`memory.md`、`audit.md`、`statusline.md`、`archive/README.md`、`baseline.md`、`architecture.md`（代码地图另用脚本对源码树）。
- **architecture.md**：源码里 37 个模块在文档里一次也没出现（62d、62e、62h 拆出与新加的，加上一直按目录笼统描述的宿主、OAuth、网页客户端），逐个补进代码地图；网页客户端（`packages/web`）新加一节。提到的文件里有一个已不存在：启动顺序里还写着 `tau gateway` 的管理子命令与 `gateway.ts`、网关为每个对话开工作区（62b 漏改）。发布的包数「十九」改成二十一。数据流图补上 Responses 与 Gemini 的端点。
- **README**：权限档位写的是五个（少了 `ci`）；开头只说 Anthropic 走扩展包；说 TUI 总在自己进程里起中枢（P58 起先连常驻服务）；示例模型名前后不一致。按规格加了「只有 mock 测试、没对过真服务」的一段：`web_search`、OpenAI Responses 与 Gemini 两个 transport、Anthropic 官方端点（只经兼容网关跑过）、React Native 适配器在 Android 上（依据 P54 规格与 10-23 复盘的记录）。
- **README.zh-CN**：照英文版整份重写。它缺「常驻服务」「在手机上」两节、包表里的五个包、未实测的说明，编辑器一节还是 P29 的说法（「读写走编辑器缓冲区」，P60 起直接读写磁盘），模型一节少了三个供应商与几项说明。
- **development.md**：测试模式里「helpers.ts 若尚未抽出」早就抽出了；smoke 清单补上 `smoke:web`、`smoke:quickjs:mcp`；硬规则 11 的上限规则改成 P62 确认的「拆后加 200、取整到 50」。
- **settings.md**：键表用脚本对 `TauSettings`（文档写 JSON 的原始键，代码是归一后的名字，逐个对上映射）与 `USER_ONLY_KEYS`（「项目可设」一列全对）；开头「只认用户设置」的几类漏了常驻服务。
- **permissions.md**：最后一句说规则的决定来源也能在 `/runs` 里看到，`/runs` 是归档的网关的聊天命令（62b 在 audit.md 改过同样的错，这里漏了）。
- **audit.md**：「谁决定的」表缺 `rule_allow`、`rule_deny`、`hook_allow` 三种来源（代码里有，permissions.md 与 hooks.md 也提到它们）。
- **hooks.md**：补一句会话在常驻服务里时钩子在服务里跑、用服务启动时的环境。
- **protocol.md**：62g 已改过；这次补一句几个客户端同时打开同一个存档会话时只开一次。
- 核过没有要改的：`rpc.md`（P60 已改成适配层的说法）、`statusline.md`（300 毫秒合并、刷新间隔至少 1 秒等对过代码）、`worktrees.md`（`--worktree` 不与 rpc/acp 同用，`main.ts` 里拦着）、`memory.md`（`session_search` 也搜设置里的 `sessionDir`，代码里还在）、`subagents.md`（8 个、同时 4 个、压缩窗口范围对过）、`connectors.md`（LSP 的超时、重启次数、诊断等待、推荐对话框的数字对过）、`archive/README.md`；`baseline.md` 的「P62 之后」一列阶段末量。

### 62j 账目

- **验收清单对账**（P35、P37、P39、P40、P41 原来没勾的 96 条）：每条行末注明 P62j 的结论与证据（测试名、smoke 场景、实施记录里的真 DeepSeek、或这次实测）。勾上 78 条；P41 全部勾上。没勾的 18 条：P39a 暂缓的 5 条（标注见实施记录）、网关 1 条（已归档）、只能真机看或缺一部分证据的 8 条（列进真机清单，每条写明缺的是哪一半）、P40 的「表里每个键各有测试」1 条（大部分键有测试，没有逐键核）、分组标题 3 条（P39 一条、P40 两条，它们下面有没勾的）。
- **对账时查出一个漏做的**：P35 定了子代理没有 `ask_user`（照 Claude Code，有疑问写进结果交回主会话），规格也写了「子代理的工具列表排除它」，可代码没排除；子代理的 `ui` 继承自父会话，所以子代理调 `ask_user` 会真的去问用户。先写复现（`modes.test`「a subagent does not get ask_user」，起真 CLI 的 `--mode rpc`，看 mock 收到的子代理那次请求声明的工具），确认失败后把 `ask_user` 加进 CLI 给子代理扩展的 `parentOnlyTools`。subagents.md、CHANGELOG 同步。
- **这次实测的**（scratchpad 的脚本，mock 模型）：`--mode rpc` 下 `ask_user` 的单选、多选分别发成 `select`、`multiselect`；`-p` 声明的工具里没有 `ask_user`。顺带重跑 `check-pi-parity.mjs`：91 个成员通过。
- **真机清单** `docs/zh/internals/device-acceptance.md`（技术债 #28 改写成指向它）：P34–P60 只能真机验的场景，分 11 组——全屏显示与鼠标（P62 换了 Ink 8，排第一）、输入与按键、剪贴板与图片、通知、MCP 网页登录（P62f 改了 Windows 上打开链接的方式）、常驻服务与多客户端、手机、编辑器、会话与命令、真模型、网络；每条写了步骤与预期。各规格书里对应的真机项注明已列进清单。README 的文档列表加上它。
- **技术债表**：还清删行 #18（62f）、#25（62h）、#27（62e）、#31、#32（62d），写进表下的说明；改写 #13（没发过 npm 的包实际是 10 个）、#24（undici 等两周规则）、#28（指向真机清单）、#36（62f 的诊断）；62g 新登记 #38。#9、#10 是设计取舍，照旧。

### 收尾

- **真 DeepSeek 回归**（deepseek-flash，官方端点；脚本在 scratchpad 的 `deepseek-p62.mjs`、`deepseek-p62-cron.mjs`、`p62-tui-deepseek*.sh`）：`-p` 读文件答出暗号；主端点指向不通的端口时 `--fallback-model` 换到 DeepSeek 答对；REPL 管道两句都跑完、退出码 0；`--mode rpc` 读文件答对；`--mode acp`（`--no-daemon`）一轮 `end_turn`；常驻服务上两个客户端接同一会话，另一端看到回复、`tau serve status` 报 2 个客户端；常驻服务上模型用 `cron_create` 定了下一分钟的一次性任务，一分钟后会话空闲时自己开了一轮。WSL 里 TUI（Ink 8）：全屏（自动起常驻服务）与 `--inline --no-daemon` 各读一次文件；全屏 supervised 一轮里批准一次 bash、Ctrl+C 中断 `sleep 40`（工具结果 aborted、■ Interrupted）、`/compact`（保留 2/7 条）、把窗口从 120×40 改成 90×30 后只有一个输入框、对话都在。第一次写的检查有三处条件写错（拿命令本身含的词、对话太短时正确的「Nothing to compact.」当失败），改正后重跑全过；`--mode rpc` 本来就没有 cron 工具（P44：只给 TUI 与 REPL，常驻服务的会话按 REPL 算），定时那一项改在常驻服务上做。
- **冒烟**：smoke-tui 两种模式整套（各 41 个场景，WSL）在 62f 后、Ink 8 升级后各跑过，62g 后跑过全屏；pack smoke、`smoke:web`、`build:web`、`smoke:weapp`、`smoke:quickjs`、`smoke:quickjs:mcp`、`smoke:browser`、`smoke:browser:runtime` 在 62h 跑过。
- **基线**（`docs/zh/internals/baseline.md` 的「P62 之后」）：启动、`-p`、常驻服务、TUI 首屏与 P62 之前持平。变的两项单独核过：全屏首次全部渲染在 2000 条时慢约 12 ms（同一进程里新旧 wrap 移植交替对比，是 wrap-ansi 10 的移植多做的事；10000 条时持平）；全量测试两次 177 s、200 s（测试少了 88 个，这天机器波动大，单独跑时报的耗时是 154–164 s）。
- **没做完的**：WSL 里人工看缩放、滚动、选择复制（列进真机清单第一组）；62d 的 `extensions.ts` 比目标多 50 行（见 62d 的偏差）。
