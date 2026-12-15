# Phase 115：真实宿主贯通 规格书

> 状态：已完成（2026-12-15）
> 对应 roadmap 阶段：Phase 115

## 目标

同一组行为场景在每个宿主环境里实际跑一遍，两种主要用法（轻量循环、默认 `Agent`）都覆盖。现在各环境的冒烟脚本各测各的：QuickJS 跑两轮循环，浏览器跑 demo，小程序只检查打包产物里没有 Node API。这个阶段之后，"能在哪跑"由同一份场景的运行记录说明。

## 参照

| 来源 | 读后结论 |
|---|---|
| tau 现有 `scripts/smoke-*.mjs`、`test-fixtures/quickjs/`、`packages/host-rn/test/rn-e2e.test.ts` | 已有各环境的载体和泵微任务的方法，缺的是共用场景 |
| [kernel-review-p100.md](../archive/2026-12-15/kernel-review-p100.md)、[phase-100-kernel-surface.md](phase-100-kernel-surface.md) | 移动端只做过适配器测试和打包检查，真机未验 |

## 接口草案

不新增公开接口。新增一份纯 ECMAScript 的场景模块（放 `test-fixtures/scenarios/`），只依赖内核公开入口和调用方注入的模型通道：

| 场景 | 轻量循环 | 默认 Agent |
|---|---|---|
| 流式问答 | ✓ | ✓ |
| 一次工具调用加后续回答 | ✓ | ✓ |
| 运行中取消 | ✓ | ✓ |
| 用已有历史续接 | ✓ | ✓（恢复会话） |

每个场景返回可比较的摘要（请求数、消息角色序列、事件类型序列），各环境的结果与 Node 的结果逐项相等。

实现时定下的形状（细节见文末「实施记录」）：

- 场景模块 `test-fixtures/scenarios/scenarios.ts` 只 import `@yophon/tau-kernel`、`@yophon/tau-kernel/loop`、`@yophon/tau-kernel/loop/tools`。调用方给它一个 `ScenarioHost`：`platform`（给默认 `Agent`）和 `open(replies)`。`open` 按脚本开一条模型通道，返回 `transport`、`requests()`（模型端收到的请求数）和 `onHold(listener)`（到达挂起点时调用）。
- 摘要除了规格列的三项，还有：每次请求带的消息角色、流出的文本、最后一条回复的停止原因、`agent_settled.aborted`、工具收到的参数、工具结果文本、落盘内容（循环是 `append` 收到的角色和 `final` 标记，Agent 是会话条目）。不含时间戳和 id。
- 基准不入库：冒烟脚本和 RN 测试每次先在 Node 上用内存通道跑一遍，再和本环境的摘要逐项比。摘要该是什么由内核测试 `host-scenarios.test.ts` 写死。

## 范围内

- Node：内核测试直接跑场景模块。
- 两代 QuickJS：`smoke:quickjs`、`smoke:quickjs:legacy` 打包场景模块并运行。
- 浏览器：`smoke:browser:runtime` 在 headless Chromium 里运行场景模块。
- 微信小程序：`smoke:weapp` 除了扫描 Node API，再把打包产物放进裸 QuickJS、用假的 `wx` 请求对象跑一遍场景。
- React Native：`rn-e2e.test.ts` 用 host-rn 的平台适配器跑场景。
- CLI/Hub：会话交接、审批、后台任务已有回归测试，这次只核对它们在 P113、P114 之后仍然通过，并补一条 Hub 在 `/fork` 后继续问答的端到端用例（如已有则不加）。
- CI 的 smoke 任务包含以上全部。

## 范围外（明确不做，防蔓延）

- RN 和小程序的真机运行：由用户有空时验，不作为本阶段完成条件。规格书的实施记录里明确写"真机未验"。
- 真实模型端点：仍由 `smoke:dialects` 按凭据可选运行。
- 不新增宿主适配器，不动 gopan、tau-freehand。

## 验收清单

- [x] 场景模块在 Node、两代 QuickJS、headless Chromium、小程序打包产物、RN 适配器下的摘要逐项相等。
- [x] 任一环境失败时冒烟脚本以非零退出。
- [x] CLI/Hub 相关既有回归全部通过。
- [x] DoD 通用项（见 development.md）。

## 风险与开放问题

- 旧 QuickJS 缺少部分语法或内建对象，场景模块要守住和内核相同的语言子集（沿用 `test-fixtures/quickjs/polyfills.ts`）。
- 取消场景依赖时序，各环境的微任务泵不同。对策：用模型通道里的显式挂起点触发取消，不用计时器。

## 实施记录

2026-12-15，本机 Windows 11 + Node 24.18.1。**RN 和小程序真机未验**：两者只跑到适配器和打包产物这一层（见下表），expo/fetch、Hermes、真实 `wx.request` 和小程序基础库都没有参与。

### 文件

| 文件 | 内容 |
|---|---|
| `test-fixtures/scenarios/scenarios.ts` | 场景模块。四个场景各用 `runLoop` 和默认 `Agent` 跑一遍，返回摘要 |
| `test-fixtures/scenarios/wire.ts` | 脚本化模型的宿主侧，同样是纯 ECMAScript：把回复写成 OpenAI 兼容的 SSE 帧、内存里的 `fetch`、HTTP 服务的客户端、`scenarioHost(platform, wire)`（在给定的 `Platform` 上套 `@yophon/tau-providers` 的 OpenAI 兼容 transport） |
| `test-fixtures/scenarios/http-wire.ts` | 同一份脚本的 node:http 服务（`/scenario/...`），给做真实 HTTP 的环境用 |
| `test-fixtures/scenarios/vm-entry.ts`、`vm-entry-legacy.ts` | 两代 QuickJS 的入口；旧引擎那份前置已有的 `test-fixtures/quickjs/polyfills.ts` |
| `test-fixtures/scenarios/weapp-entry.ts` | 脚本化的 `wx.request`（分块模式）和经 `createWeappPlatform` 跑场景的入口 |
| `scripts/scenario-matrix.mjs` | 冒烟脚本共用：Node 基准、逐项比较、在 QuickJS 里跑一段代码并泵微任务 |

### 各环境的运行结果

| 环境 | 命令 | 平台与通道 | 结果 |
|---|---|---|---|
| Node | `node --test packages/kernel/test/host-scenarios.test.ts` | 内存通道，内核自带的纯 ES 解码器 | 4 条用例通过，摘要内容逐字段断言 |
| QuickJS（quickjs-emscripten 0.32.0） | `npm run smoke:quickjs` | 同上；入口先确认 VM 里没有 fetch、定时器、AbortController、TextDecoder、crypto | 通过，摘要与 Node 相等 |
| 旧 QuickJS（2021-03-27，0.23.0） | `npm run smoke:quickjs:legacy` | 同上，target es2020，带 polyfills | 通过，摘要与 Node 相等 |
| headless Chromium（本机 Edge 159） | `BROWSER_BIN=… npm run smoke:browser:runtime` | `defaultPlatform()`：浏览器自己的 fetch、TextDecoder、AbortController，请求发到脚本起的本地 HTTP 服务 | 通过，摘要与 Node 相等 |
| 小程序打包产物 | `npm run smoke:weapp` | 扫描过 Node API 的那一份 CJS 产物放进裸 QuickJS，`createWeappPlatform` 接脚本化的 `wx.request` | 通过，摘要与 Node 相等；两次取消各调到一次 `RequestTask.abort()`，结束时没有残留定时器 |
| React Native 适配器 | `node --test packages/host-rn/test/rn-e2e.test.ts` | `createRnPlatform` 接 Node 的原生 fetch，真实流式 HTTP | 通过，摘要与 Node 相等 |

比较不是空转：把不带 polyfill 的入口放到旧引擎上，四个场景的事件序列、文本和停止原因全部和 Node 不同（内核热路径的 `.at()` 缺失，回复变成 error），比较函数逐项报出。这一条是手工验证，没有写进冒烟脚本。

本阶段没有发现内核问题，没有改内核。

### 取消场景

脚本里的一条回复可以带 `hold`：它的帧不含结束标记，发完之后流保持打开。「到达挂起点」在 `Platform` 这一层按字节数判断：挂起点之前的字节全部读完、下一次 `read()` 已经发出时触发取消。这样取消发生时适配器里确实有一个等待中的读，各适配器「abort 后等待中的读必须拒绝」（硬规则 8）被实际走到；判断不依赖分块方式，也没有计时器。循环这边用 `AbortHandle` 的信号取消，Agent 这边调 `agent.abort()`。

### 与规格的偏差

- **基准是每次现跑的 Node 摘要，不是入库的期望文件。** 入库文件在内核事件序列有意变化时要多维护一处；现在摘要的内容由内核测试断言，其余环境只管和 Node 相等。
- **浏览器和 RN 走真实 HTTP，QuickJS 和小程序走内存通道。** 前两者的平台本来就是原生 fetch，接假 fetch 会绕开要验的东西；后两者没有网络栈。
- **小程序那次运行给裸 QuickJS 补了 `setTimeout` / `clearTimeout`。** 适配器的 `sleep` 用它们，transport 的停滞看门狗（120 秒）每次请求和读取都会起一个。补的定时器从不触发，脚本检查结束时全部被清掉。规格只写了「假的 `wx` 请求对象」。
- **小程序产物比原来多打进了场景夹具。** 扫描 Node API 和运行场景用的是同一份文件，所以产物里除了内核、host-weapp、providers 和示例扩展，还有 `test-fixtures/scenarios` 的三个模块（整份产物约 28 万字节）。
- **模型通道用的是 `@yophon/tau-providers` 的 OpenAI 兼容 transport。** 场景模块自己不依赖它，由各环境的入口经 `wire.ts` 注入；这样每个环境的 `Platform.fetch`、解码器和信号桥接都在请求路径上。

### CLI/Hub

既有覆盖（P113、P114 之后重跑通过）：

- 会话交接：`packages/kernel/test/registry-handover.test.ts`、`packages/cli/test/reload-handover.test.ts`、`idle-reload.test.ts`，以及 `hub-native-clients.test.ts` 的「/new and /resume hand the extensions over…」。
- 审批：`packages/cli/test/hub-shared-session.test.ts` 的「an approval goes to every client…」「an approval waits while nobody is connected…」，`packages/permissions/test/*`。
- 后台任务：`packages/kernel/test/extension-tasks.test.ts`、`reload-handover.test.ts` 的「background notices across a /reload candidate」、`hub-native-clients.test.ts` 的「one job at a time…」。

Hub 在 `/fork` 之后继续问答原来没有用例：`hub-native-clients.test.ts` 的 `/fork` 用例只检查复制出来的消息，`e2e.test.ts` 的「/fork branches into a new file and the two branches evolve independently」走的是 REPL，不经过 Hub。补了一条：`hub-native-clients.test.ts`「a forked session answers the next question over the copied history; the source keeps its own」。

### CI

没有改 `.github/workflows/ci.yml`。smoke 任务已经跑 `smoke:weapp`、`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:browser:runtime`，场景加在这些脚本里面；Node、RN 和 Hub 的用例在 gate 的 `npm test` 里。冒烟脚本现在从 `.mjs` 直接 import `test-fixtures/scenarios/*.ts`，依赖 Node 的类型擦除（仓库要求 ≥ 22.19，CI 的 Node 22 满足）。本阶段的改动还没有在 CI 上跑过。

### 未做

- DoD 通用项（`npm run check`、全量 `npm test`、push 后的 CI）不在这次实施的范围内，由收尾时统一跑。
- `docs/zh/internals/development.md` 的 smoke 说明、roadmap、architecture 等归档文档未改。

## 收尾验证

2026-12-15，Windows 11，Node 24.18.1。P113、P114、P115 的改动合在一起验证，独立审查的三轮修复都已包含。

- `npm run check` 通过。
- 全量测试 2,138 项：2,134 通过，4 跳过，0 失败（`node --test --test-concurrency=3`，约 7 分钟）。此前一遍在同样的代码上有两项失败，都是满负载下的时序偶发，单独重跑三次全过：`tui-search-and-selection.test.ts` 的双击选词，和 `tracing.test.ts` 里断言未知工具的 span 耗时恰为 0 的一条（时钟跨毫秒时是 1，断言已放宽为 0 或 1）。
- 冒烟：`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`、`smoke:weapp`、`smoke:browser:runtime`（Edge）、`smoke:browser`、`smoke:pack` 全部通过。TUI 两种模式没有在本机跑，由 CI 覆盖。
- 最终体积（`node scripts/review/kernel-size.mjs`，字节 / gzip 9）：默认 Agent 74,387 / 22,942；扩展注册表 31,663 / 10,195；两者一起 101,894 / 30,841；MiniAgent 51,038 / 15,803；标准循环无工具 58,269 / 17,954；自定义循环无工具 46,706 / 14,511；轻量循环无工具 22,721 / 7,785；带固定工具 35,467 / 11,530。
- 独立审查由 gpt-6.3-astra 做了三轮（只读）：第一轮 9 个问题，第二轮确认 9 个都已修好并另外复现 3 个边界问题，第三轮确认其中两个已修、第三个按裁定写进 `ChatTransport` 契约，结论是可以提交。审查另指出的两处没有在本轮处理，登记为技术债 #53、#54。
- push 后的 CI：`f115755`（P113–P115）在 Windows Node 22 上有两项失败，都是 `editable-context-branches.test.ts` 一条断言被随机临时目录名 `tau-p90-rr3z3P` 误伤，与本轮改动无关，Ubuntu 两个版本、smoke、dialects 通过。断言修正后的 `8356e1a`（P116）[CI 运行 49458637577](https://github.com/yophon/tau/actions/runs/49458637577) 五项全绿。
