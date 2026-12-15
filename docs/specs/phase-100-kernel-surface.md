# Phase 100 公开入口与跨平台验收

> 2026-12-14，已授权连续实施。见 [微内核设计](../archive/2026-12-15/microkernel.md) 和 [路线图](../roadmap.md)。

## 目标与接口

保留默认 Agent 入口，公开可用的静态组合出口，移除旧路径，发布物可安装和替换。

## 参照和范围

参照 [设计对照](../archive/2026-12-15/microkernel.md) 中 DSH 的生命周期、pi 的独立记录和 OpenCode 的批量发布。保留纯 ECMAScript、零运行时依赖及宿主静态装配。会话持久化格式不变。暂不引入文件监听、动态服务自动重启或多版本热切换。

## 验收清单

包体与 P94 对比，裸消费者类型及运行检查，纯度、QuickJS 两代、浏览器、小程序及完整 CI。 同时执行 [开发指南](../zh/internals/development.md) 的通用检查。

## 风险

兼容性按未发布内核处理。默认入口行为变化必须有回归测试和迁移说明。跨阶段依赖统一验收。

## 实施记录（入口与包体）

2026-12-14 实施。本节只记录入口和包体，全局验收另行补全。

**入口。** `packages/kernel/package.json` 的 exports 增加两个子路径，发布时由 release-lib 映射到 `dist/*.js` 和 `dist/*.d.ts`。根入口 `.` 不变，仍导出默认 `Agent`。

- `./compose`（src/compose.ts）导出：
  - `AgentCore`，构造签名为 `(options, parts)`
  - 组合契约：`AgentParts`、`AgentLog`、`SessionFactory`、`ToolExecution*`
  - 驱动契约：`LoopDriver`、`LoopFactory`、`LoopPorts`、各端口类型、`RequestTools`、`LoopHooks`
  - 实现与辅助：`createSessionLog`、`SessionCoordinator`、`noToolExecution`、`NO_TOOLS_TEXT`、`pullResponse`，以及 `ToolBatch` 和 `ToolOutcome` 类型
- `./standard`（src/standard.ts）导出 `createTurnLoop`、`batchToolExecution`、`PreflightLock` 和 `ToolScheduling`。

compose.ts 到 turn-loop.ts、tool-batch.ts、tool-scheduling.ts、batch-tools.ts、agent.ts、index.ts 都没有值依赖路径，测试按静态导入图检查。

**收窄驱动端口。** 驱动属于宿主可信代码，不提供沙箱，但对外接口按微内核文档收窄：

- 工具端口：`computeLoadout()` 只返回声明（无 `execute`），`requestTools()` 返回冻结的不透明视图，只有 `has` 和 `executionMode`。批次只接受本端口生成的视图，伪造视图会同步抛出 `invalid_state`。
- 会话端口：`appendEntry(write)` 换成 `appendCustom(customType, data)`，驱动拿不到可写的 SessionRecorder。
- 钩子端口：类型收窄为循环实际调用的 12 个注册表方法。
- turn-stream 的 `TurnStreamHost` 只要求 `notifyMessageUpdate`。

**清理的旧路径。** 删除了以下内容：

- turn-loop.ts 对 `TurnLoopSettings` 的再导出
- tool-batch.ts 中的 `normalizeToolOutcome`
- barrel.test.ts INTERNAL 中已不存在的 turn-recovery.ts 三项

barrel 测试跳过 compose.ts 和 standard.ts 两个入口，它们由 P100 测试逐名核对。

**门禁。** check-kernel-purity.mjs 现在按各纯包 `exports` 中指向 src 的入口打包，`skip` 列表照旧生效，内核的 compose 与 standard 也在中立平台打包检查之内。smoke-pack.mjs 新增两项：

- `COMPOSE_MJS`：在安装后的 tarball 中，分别用自写驱动、标准 Loop 加无工具、标准三件组合运行，并验证拒绝与执行。
- `CONSUMER_TS`：对 compose 和 standard 的 d.ts 做类型检查。

本机按发布清单单独打包内核，安装到裸消费者后，这两项均通过。完整 smoke:pack 未运行。

**包体。** 2026-12-14 在 Windows 上测量，Node v24.18.1，esbuild 0.28.2，参数同 P94 基线（neutral、ESM、es2020、minify），单位为字节。工作树包含 P95、P98 的同期改动，增量不能全部归于本阶段。

| 组合 | 压缩 ESM | gzip 9 | turn-loop | tool-batch | tool-scheduling |
|---|---:|---:|---:|---:|---:|
| `Agent`（根入口） | 68,761 | 21,170 | 9,403 | 7,215 | 3,355 |
| `ExtensionRegistry` | 22,955 | 7,502 | 0 | 0 | 0 |
| `Agent` 与 `ExtensionRegistry` | 88,881 | 26,931 | 9,403 | 7,216 | 3,355 |
| compose：标准三件 | 67,558 | 20,652 | 9,393 | 7,215 | 3,355 |
| compose：标准 Loop 加无工具 | 55,666 | 17,158 | 9,396 | 0 | 0 |
| MiniAgent（自写驱动加无工具） | 49,021 | 15,172 | 0 | 0 | 0 |

对照 P94：Agent 66,057 字节，MiniAgent 58,066 字节，当时 MiniAgent 仍带工具批次。现在无工具组合不再包含批次与调度代码，MiniAgent 减少 9,045 字节。

**测试。** `test/p100-kernel-surface.test.ts` 共 6 项：

- exports 与发布映射
- 两个入口逐名导出
- compose 值依赖图
- 自写驱动经 compose 完成问答，且工具视图与声明不含可执行对象
- 伪造视图被拒绝
- 三档包体的大小顺序和 metafile 断言

**来源。** 子路径入口和静态组合依据微内核文档第 3 节和 P94 的结构约束。发布映射沿用 release-lib 的 `publishSubpathExports`。

## 整体验收

2026-12-14，Windows、Node 24.18.1。完整检查通过，含类型、纯度、结构、依赖固定和 shrinkwrap。按根脚本的全部测试入口运行，文件并发限制为 3。共 1,956 项，1,952 通过、4 跳过、0 失败。

- 两代 QuickJS、QuickJS MCP、浏览器打包与实际运行、小程序打包、Web 客户端和发布包安装检查通过。裸消费者从已安装的包替换循环与工具执行器。
- WSL 下通过全屏与内联两套 TUI 验收。移动端只覆盖适配器测试和小程序打包，未做真机验收。
- 本轮保留标准入口，精简路径可去除标准循环和批量调度。没有新增运行时依赖。极端并发和吞吐目标未作基准验收。
- 仅支持空闲时切换，限制见 [P99](phase-99-idle-reload.md)。跨平台 CI 以本次提交的 GitHub Actions 记录为准。
