# Tau 第二轮内核复审

对照 ffa8562。先读 [P106 设计提案](kernel-design-p106.md)，验证步骤见 [实验记录](kernel-lab-p104.md)。本轮实验放在 scripts/review，生产代码仍是 P101。本文的“实测”专指可重跑的局部实验。

## P102 主要发现

| 优先级 | 证据 | 对宿主的影响 |
| --- | --- | --- |
| 高 | [绑定](../../../packages/kernel/src/extensions.ts#L692) 共用一份 hostActions。新绑定令旧 Agent 的部分控制操作失效，但工厂保存的 api.sendMessage 仍查当前动作。ownership C1、C4 实测 | 先建 A、B 再让 A 跑，A 的 turn_end 写到了从未运行的 B。A 留下的回调在重绑后也会写 B，dispose 后才报错。只证明公用同一表时成立，不能据此推断独立 CLI 工作区串写 |
| 高 | [运行接口](../../../packages/kernel/src/loop-ports.ts#L100) 直接交出注册表，类型只选了 [12 个方法](../../../packages/kernel/src/loop-contract.ts#L124)。自定义两次推理的 Loop 只触发了监听列表里的 agent_settled，标准循环还有 input、turn_start | 类型收窄无法保证运行时的对象边界。驱动可替换也意味着插件有机会等不到它依赖的事件。宿主要在装配时检查驱动承诺 |
| 中 | [装配](../../../packages/assembly/src/plan.ts) 只认扩展名，[服务](../../../packages/kernel/src/services.ts) 认对象键。services 2、4 实测了有名无服务、替换空档和恢复失败 | 只有声明 requires 才能阻止提供者卸载。闭包持有的旧服务值不会跟着替换，自动重启无法从按需查询推断 |
| 中 | [请求预览](../../../packages/kernel/src/agent-core.ts#L749) 复制外层数组，有表时 [runContext](../../../packages/kernel/src/extensions.ts#L975) 再做 JSON 深拷贝。实测空表和无表的嵌套对象身份不同 | 优化前先确定只读语义和调用方依赖。预览也会运行 context 处理器，写入型副作用可能重复发生 |
| 中 | [CLI 装配](../../../packages/cli/src/workspace.ts#L813) 把导航、提供商事件、重试、压缩和权限附加到 Agent，提示还要另绑当前 Agent | 前五项有明确的宿主所有者。提示需要实际声明给模型的工具，getAllTools 不能代替。noToolExecution 下可见工具目录但请求声明为空，compose 1 实测 |

### 当前依赖关系

```mermaid
flowchart TB
    T[tau-tui / ACP] --> P[协议] --> H[CLI 工作区]
    H --> A[Agent 默认入口]
    H --> R[扩展注册表]
    A --> C[AgentCore]
    A --> S[标准 Loop / SessionLog / 批处理]
    E[嵌入宿主] --> C
    E --> F[三个工厂]
    S --> F
    C --> F
    C --> L[运行控制 / 提交 / 消息投影]
    C -->|可选| R
    R --> O[插件作用域 / 服务表]
    C --> M[注入的模型与传输]
```

**最小化。** [默认入口](../../../packages/kernel/src/agent.ts#L14) 已把标准三件套集中装配，compose 不要求标准循环或批处理。保留运行互斥、日志提交和终态通知。下一步缩小实际传给驱动的对象，优先于拆包。预检和嵌套工具记账仍需共用，不交给多个可选插件争夺。

**扩展和组合。** 实测公开入口足以完成无工具问答、分两次请求的驱动和跨实例恢复会话。默认 Agent 仍只要求 model 和 transport。重型宿主可显式组装三个工厂。第三方目前要理解哪些事件由驱动派发、何时有宿主动作、哪些值能缓存，文档和装配诊断应直接回答这些问题。手写驱动与标准驱动不会自动有相同的行为。

### 建议的状态归属

```mermaid
flowchart LR
    D[共享的只读定义] --> A[实例 A]
    D --> B[实例 B]
    W[工作区资源池] -->|借用| A
    W -->|借用| B
    A --> RA[独立注册表 A]
    B --> RB[独立注册表 B]
    A --> SA[会话绑定 A] --> UA[一次运行]
    B --> SB[会话绑定 B] --> UB[一次运行]
```

| 生命周期 | 持有 | 结束条件 |
| --- | --- | --- |
| 定义 | 工厂、契约键、工具声明 | 允许跨实例复用，模块级可变值仍然共享，C3 有反例 |
| 工作区或租户 | 身份、配置、审批锁、调度器，明确可共享的连接 | 拒绝新请求，等借用者结束，再由拥有者关闭 |
| 插件实例 | 订阅、工具闭包、服务值和清理函数 | 发布失败、卸载或整表关闭 |
| Agent 与会话绑定 | 模型、队列、日志写入端、目标会话及代次 | 切换时旧写入端失效。持久日志由宿主管理，可由新实例重新打开 |
| Run | 取消信号、临时响应、固定版本的引用 | 成功、取消、异常、提前停止迭代均要归还 |

## P103 对照依据

| 参考 | 读到的机制 | 对 Tau 的选择 |
| --- | --- | --- |
| DeepSeek DSH 0.2.2-rc.5，dsh-agent/src/index.ts 377、dsh-agent-loop/src/index.ts 95、335 | 注册工厂，释放时收回活跃 Agent。接口包使用 AsyncLocalStorage | 保留按实例装配。跨平台显式传递来源，不在内核引入 Node 隐式上下文 |
| [pi 1.4.0](https://github.com/earendil-works/pi/blob/4a080252/packages/agent/src/agent-loop.ts#L188) | 外层 follow-up，内层工具与 steering | 队列顺序归标准驱动。自定义驱动应声明能处理的输入 |
| [OpenCode](https://github.com/anomalyco/opencode/blob/c4e2265c8a/packages/core/src/plugin.ts#L104) | activate 重载失败会尝试重新装旧扩展，恢复也可能失败 | 新建候选优先。独占资源只能先停时，恢复失败要显式上报 |
| FreeHand 04437cb，src/freehand/runtime/agent.py 1452–1476 | 替换前检查摘要长度和原文变更，保留归档 | 借鉴写入前重新核对会话版本。Tau 保留追加式分支日志，实验性上下文编辑继续暂停 |
| [Hermes Agent a988e963 的注册记录](https://github.com/NousResearch/hermes-agent/blob/a988e963/hermes_cli/plugins.py#L357) 和 [卸载](https://github.com/NousResearch/hermes-agent/blob/a988e963/hermes_cli/plugins_ledger.py#L260) | 每个插件登记自己的资源，全局还维护释放顺序。跨配置档共用的注册要检查身份 | 继续让作用域拥有登记。旧清理回调只能撤销自己那一次的登记，避免引入进程级共享目录 |
| [Hermes 插件宿主](https://github.com/NousResearch/hermes-agent/blob/a988e963/hermes_cli/plugin_host.py#L1) | 按配置档开进程，调用链携带 origin，自主任务用配置档上下文。子进程退出后旧代理失效，重启有预算 | 分开处理请求回调与主动后台任务。协议需要租户、代次与取消。进程策略归宿主 |
| [Hermes 上下文接口](https://github.com/NousResearch/hermes-agent/blob/a988e963/agent/context_engine.py#L68) | 一个引擎负责压缩，可以先低成本裁剪 | 仅给提交操作确定唯一所有者。保留多个只读变换，不照搬签名反射与整表替换 |
| [VS Code](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/api/common/extHostExtensionService.ts#L409) | 扩展宿主管理停用和订阅清理 | 宿主负责执行位置，核心跟踪受管资源。扩展停用仍要释放订阅 |
| [OSGi Core 8 §5](https://docs.osgi.org/specification/osgi.core/8.0.0/framework.service.html) | 服务注销通知与使用计数分开 | 普通值按需查找。只有需要延后回收的连接才记录在用者，避免所有服务代理化 |
| [Effect Layer](https://github.com/Effect-TS/effect/blob/main/packages/effect/src/Layer.ts#L246) | MemoMap 中记录层实例和观察者 | 共享的建立和关闭放进资源池，明确指定共享边界 |
| [Tokio TaskTracker](https://github.com/tokio-rs/tokio/blob/master/tokio-util/src/task/task_tracker.rs#L22) | 取消通知与等待任务结束分开，关闭且为空才算完成 | 先禁止新借用，再等待最后一次归还。取消请求不能视为已退出 |
| [OTP 监督策略](https://github.com/erlang/otp/blob/master/system/doc/design_principles/sup_princ.md#L54) | 区分局部与关联重启，并限制时间窗内重启次数 | 仅宿主显式选择可恢复任务，限定次数，失败后暴露降级状态 |

上述外部项目仅做源码或规范分析。移动分支链接用于定位，未把外部运行时或源文件引入 Tau。
