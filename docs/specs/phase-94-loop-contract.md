# Phase 94 可替换的 Agent Loop

> 已完成（2026-12-14）。见 [路线图](../roadmap.md)、[设计](../archive/2026-12-15/microkernel.md) 和 [原型验证记录](../archive/2026-12-15/p94-validation.md)。

## 目标

让同一套 Agent 运行控制分别驱动今天的标准 Loop 和一个只做单次问答的测试实现。证明替换无需复制运行槽与会话提交逻辑，静态选用后者时产物不包含标准 Loop。若无法同时做到，先修边界，不继续拆包。

## 参照

| 来源 | 选择 |
|---|---|
| DSH 的 dsh-agent 和 dsh-agent-loop | 分开创建契约和具体驱动。tau 从静态工厂起步，工厂无全局注册 |
| pi 的 agent-loop.ts | 保留显式顺序、工具批次和后续输入的边界 |
| OpenCode 的 plugin.ts | 运行期间保持实现稳定。P94 只在构造时选择一次，暂不切换版本 |
| tau D70、D75、D80、D88、D92、D93 | 保留协议注入、权限扩展、默认组合、运行和会话拆分、结果扣留、现有扩展注册契约 |

## 当前耦合和拆分顺序

下表行号基于 `77dc710`，路径相对 `packages/kernel/src`。

| 顺序 | 现有依赖 | 本阶段变更 |
|---|---|---|
| 1 | [agent.ts](https://github.com/yophon/tau/blob/77dc710/packages/kernel/src/agent.ts#L280) 把批次提交接到 this.turns.commitToolResult，Loop 又持有 runner | 先把消息落盘和工具结果提交提取为按 Agent 创建的内部对象。runner 和 Loop 都调用它，构造 runner 时无需回指尚未创建的 Loop |
| 2 | [turn-loop.ts](https://github.com/yophon/tau/blob/77dc710/packages/kernel/src/turn-loop.ts#L780) 合并嵌套用量、记录消息、写 batch 并发出事件 | 正常、截断和取消路径共用提交实现。保留 message_end 改写后的内容、entryId、terminate、耗时和嵌套调用，工具事件与日志逐条对应 |
| 3 | [agent.ts](https://github.com/yophon/tau/blob/77dc710/packages/kernel/src/agent.ts#L335) 直接操作 Loop 的队列，nextRequest 读取 hiddenDeclarations | 将输入接收、队列清空、延后消息和工具隐藏视图放入每 Agent 的状态。Loop 决定消费时机，异步输入失败仍由原运行处理 |
| 4 | [turn-loop.ts](https://github.com/yophon/tau/blob/77dc710/packages/kernel/src/turn-loop.ts#L49) 的 TurnLoopHost 直接依赖具体类 | 用最小方法集合约束每个接口。先在原模块旁定义，允许内部适配已有类。只提供需要的操作，禁止向实现传整个 Agent 或其私有成员 |
| 5 | [agent.ts](https://github.com/yophon/tau/blob/77dc710/packages/kernel/src/agent.ts#L858) 通过 RunLifecycle.run 驱动 prompt/resume | 把创建标准 Loop 的值导入移到默认入口。可定制入口只接收显式工厂。两个入口共享同一个 Agent 主体 |

每步先对照现有测试，再执行下一步。运行槽先于 Loop 开始，清理晚于 Loop 结束。运行控制仍决定何时触发 agent_settled。不得通过把所有类塞进一个通用 Context 来绕过依赖检查。

## 接口草案

下面只展示内部契约的形状。命名可随实现收敛，P94 不发布插件 SDK。

```ts
interface LoopDriver {
  prompt(input: UserContent, signal: TauAbortSignal):
    AsyncGenerator<AgentEvent, ActivityOutcome | undefined>
  resume(signal: TauAbortSignal):
    AsyncGenerator<AgentEvent, ActivityOutcome>
}

type LoopFactory = (ports: LoopPorts, settings: TurnLoopSettings) => LoopDriver
```

| LoopPorts 中的能力 | 调用约束 |
|---|---|
| 输入与运行边界 | 读取、消费输入，标记进入和离开循环，通知取消。不能自行申请或释放运行槽 |
| 会话 | 读当前转录、恢复中断批次、统一提交消息与结果、刷写。不得拿到底层可变数组 |
| 模型 | 读本次运行绑定的 transport、当前 model 与标签，通过现有流处理代码拉取响应 |
| 工具 | 准备请求视图、执行批次、清理嵌套状态。不得导出跳过预检的直接执行入口 |
| 扩展 | 访问本次运行需要的钩子和扩展上下文。无注册表时仍能运行 |

**创建顺序**为会话与输入状态 → 提交对象 → 工具执行与嵌套调用 → 驱动 → 对外绑定。提交对象若需要读取嵌套记录，先创建独立记录存储供双方使用。构造期间不执行插件动作。标准入口可以直接引用标准工厂，定制入口的值依赖图不可经过默认入口。仅在构造参数中写默认工厂通常仍会保留它，必须用产物验证。

**第二个驱动**放在测试夹具里。通过脚本 transport 完成一次真实流式问答，共用消息提交和取消，支持对合法未完成输入 resume。拒绝工具请求、额外回合和不支持的输入模式，返回明确错误，不能悄悄切回标准 Loop。该夹具只验证契约，不作为新产品模式。标准驱动继续支持全部原有功能。

## 数据与范围

不改会话 JSONL、传输协议、事件名称和公开默认构造方式。P94 不改变并发 add 语义，不做运行时换 Loop、插件发现、依赖容器、权限重排或新包发布。现有 D93 嵌套限制待 P95 单独解决。

## 主线合并验收清单

下列结果对应正式实施，实验数据单独列在验证记录中。

- [x] 先用基线提交录制脚本 transport 的标准事件与会话结果，随后在相同脚本下比对。只归一化时间、随机 ID 和耗时，保留引用关系、事件序列、错误、用量与消息内容。
- [x] 普通问答、resume、输入被处理器截获、steer、follow-up、扩展晚到输入、长度截断、模型切换和分支恢复均与基线一致。
- [x] 并行工具反序完成仍按源序写入。取消、截断、嵌套和结果改写异常均不重记或漏记，重开会话能恢复中断批次。
- [x] 消费者提前 return、模型抛错、工具预检期间取消、结算回调触发新运行时，运行槽不泄漏，agent_settled 触发条件和次数与基线一致。
- [x] 同一进程构造两种 Agent，交错提交输入并取消其中一个。两者队列、会话、模型和隐藏工具互不影响。
- [x] 精简入口运行真实问答，打包分析确认标准循环无输出字节，结构检查阻止定制入口对标准 Loop 的值依赖。标准入口运行原 CLI 装配。
- [x] 在本节基线的相同参数下复测。精简入口小于标准入口。标准入口的增长要逐项解释，列出移除模块和新增模块。若只能靠删行为或改混淆选项缩小，验证失败。
- [x] 运行项目 [通用 DoD](../zh/internals/development.md)，覆盖 npm run check、npm test、新老 QuickJS、浏览器打包与实际运行、weapp、RN 适配器测试和 smoke:pack。新老 QuickJS 都加精简入口用例。适配器测试不能代替真机结果。

## 基线与复测方法

2026-12-14 在 Windows 上测量基线源码静态导出。Node v24.18.1，esbuild 0.28.2。每行独立构建一次，数字为字节。只测内核入口，未包含具体 transport、平台适配器和应用。

| 从 packages/kernel/src/index.ts 导出 | 压缩变量后的 ESM | gzip 9 |
|---|---:|---:|
| Agent | 64,147 | 19,526 |
| ExtensionRegistry | 15,260 | 5,149 |
| Agent 和 ExtensionRegistry | 76,820 | 22,959 |

只导出 Agent 时，esbuild 对 turn-loop.ts 归因 11,992 字节、tool-batch.ts 6,313 字节、session-coordinator.ts 6,442 字节。归因不等于拆出后一定能节省的体积，共享代码仍会留下。

在仓库根目录用 Node ESM 执行以下基线脚本，候选实现增加精简入口并保持相同构建参数。

```js
import {build,version} from 'esbuild'
import {gzipSync} from 'node:zlib'
console.log(process.version,version)
for (const [label,names] of [['agent','Agent'],['registry','ExtensionRegistry'],['both','Agent,ExtensionRegistry']]) {
const o=await build({stdin:{contents:"export {"+names+"} from './packages/kernel/src/index.ts'",resolveDir:process.cwd()},bundle:true,write:false,metafile:true,format:'esm',platform:'neutral',target:'es2020',minify:true,legalComments:'none'})
const b=o.outputFiles[0].contents
const i=Object.entries(Object.values(o.metafile.outputs)[0].inputs)
console.log(label,b.length,gzipSync(b,{level:9}).length,i.filter(([n,x])=>x.bytesInOutput>0).length,i.filter(([n])=>/turn-loop|extension-scope|extensions\.ts|tool-batch|session-coordinator/.test(n)))
}
```

实现时另测首次创建、首个模拟响应、反复创建与销毁后的内存。固定同机、同引擎、相同内存 transport 和输入，冷启动分独立进程，热路径先预热，至少 30 次报告中位数和 p95。用资源计数验证无残留，不能单凭一次堆大小下结论。本机测量数据见验证记录。

## 风险与停止条件

- 只换文件位置仍会通过静态导入带入标准 Loop。若精简产物含标准实现，先修依赖方向。
- 结果提交、输入队列或结算出现语义偏差，恢复原顺序并用失败用例定位。未通过前不推进生命周期重构。
- 若第二个驱动必须复刻整套标准循环才能用，记录缺失的最小能力并缩小插件边界。暂时保留内置 Loop，不据此引入动态服务框架。

## 实施记录

P94 采用构造时选择内部驱动的方案，公开入口固定使用标准 Loop。输入属于每个 Agent，工具批次和驱动共用提交对象。运行槽和结算仍由 RunLifecycle 管理。精简驱动仅在测试夹具中使用，未新增运行时依赖。原型中可直接读取注册表和工具对象的接口只适用于受信任的内部驱动。

- 对照 77dc710 录制的 37 个场景逐一复跑，标准 Agent 行为一致。Windows Node 24 全包测试 1,852 通过，4 项按平台跳过，零失败。另复跑 P88 和 P94 的 10 项检查。
- 两代 QuickJS 现在都会独立打包精简入口，验证单次请求、流式内容、会话条目与结算。另通过 MCP 桥接、浏览器 OPFS、Web、小程序打包、RN 适配器测试和发布包安装检查。没有移动设备实测。
- 压缩 ESM 从 64,147 增至 66,057 字节。标准循环减少 2,550 字节，新增提交对象 1,291 字节、输入 1,716 字节，其余净增 1,453 字节来自入口、接口组装及其他模块变化。按 MiniAgent 原名导出为 58,066 字节，标准循环占 0 字节。
- 继承会改变直接枚举 Agent.prototype 的结果。P88 改为检查所有原有公开成员均可通过 Agent.prototype 访问。详见 D94。
