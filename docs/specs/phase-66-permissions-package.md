# Phase 66：权限搬出内核，成为独立包 `@yophon/tau-permissions` 规格书

> 状态：已完成（2026-12-09），已提交 `1d69272`（用户：「push」），push 后 CI 全绿。已确认（2026-12-09）。用户：「可以，按你建议来，直接开干」（对象是整套搬家方案：顺序"权限 → 压缩 → 工具"，P66 权限、P67 压缩、P68 工具）。此前定下的：内核缺省权限「直接全放行，用户想要权限就用分出去的权限包或自己搞」；「2独立拆包」（独立新包，不用 kernel 的子路径入口）；档位整个搬进权限包（「可以，那就按你的建议来」）。同阶段先做 D65（不受 pi 限制，好的照样拿来，只改文档）。
> 对应 roadmap 阶段：Phase 66。起因：2026-12-09 用户决定精简内核，"搬家"：只有 CLI 用的东西搬出 `@yophon/tau-kernel`。

## 目标

内核现在自带一整套权限：六个档位 × 三级风险的表、照 Claude Code 的权限规则、bash/PowerShell 命令拆分、保护路径与危险命令、ci 档"要问就拒绝"、子代理取父子更严的档（`policy.ts`、`permission-rules.ts`、`shell-tokens.ts`、`powershell-command.ts`，约 1,500 行，只引入 `Agent` 的打包里约 20 KB）。真正在用这套规则的只有 CLI：gopan 自己实现 `ToolPolicy`、`assess(call)` 不看档位（`gopan/web/src/assistant/agent.ts:194`），tau-freehand 用 bypass。

做完以后：

1. 内核只留**机制**：`ToolPolicy` 接口（`assess(call)` 给出放行/询问/拒绝）与审批通道（要问就交给 `onApproval` / `ui.confirm`，都没有就拒绝）。内核不再有"档位"这个概念；不传策略时全部放行。
2. **策略**在独立包 `@yophon/tau-permissions`（纯 ES、进纯度门禁、只用内核的公开导出）：档位、档位×风险的表、规则、保护路径、危险命令、accept-edits 的目录判断、ci、子代理取更严的档、切档。
3. CLI 装上权限包，用户看到的行为一字不变。
4. 只引入 `Agent` 的打包不再带上权限那一块。

## 参照

| 来源 | 读后结论 |
|---|---|
| pi v1.7.0 `packages/agent`（pi-agent-core） | 核心循环没有权限系统，审批留给上层（pi 的哲学，D20 当年记过）。tau 现在也这样分：内核只留审批通道 |
| 本仓库 `docs/specs/phase-68-tools-package.md` | 搬家的做法（独立包、只用公开导出、测试跟着搬、清单逐项改）照它 |

## 接口草案

### 内核（`packages/kernel/src/policy.ts` 只剩接口）

```ts
export type RiskLevel = "low" | "medium" | "high";          // 工具的元数据（registerTool(tool, { risk })），内核只透传
export type PolicyAction = "allow" | "ask" | "deny";
export interface PolicyDecision {
	risk: RiskLevel;
	action: PolicyAction;
	reason?: string;
	rule?: { kind: PolicyAction; text: string; source?: string };
	protectedPath?: string;
	/** 没有 reason 时拒绝文案里怎么称呼这次调用；缺省 `${risk}-risk tool call`（权限包：`… in supervised mode`）。 */
	riskText?: string;
}
export interface ToolPolicyCall { toolName; args; declaredRisk?; cwd?; toolCallId? }   // 不变
export interface ToolPolicy {
	assess(call: ToolPolicyCall): PolicyDecision;             // 不再收 mode
	deniesTool?(toolName: string): boolean;                    // 不变
	/** 返回原因时，凡是要问的调用（策略、ask 规则、钩子要求的 ask）都改为拒绝（ci）。 */
	deniesAsks?(): string | undefined;
	/** 子 agent 在 spawn 没给策略时用的策略（缺省共用这一个）；有状态的策略借它把档位定格在 spawn 那一刻。 */
	forChild?(): ToolPolicy;
}
export interface ApprovalRequest { … }                         // 不变（rule.kind 的类型改成 PolicyAction）
```

- `AgentOptions.permissionMode`、`Agent.getPermissionMode()`/`setPermissionMode()` 删掉；`AgentOptions.policy` 缺省是"全部放行"（风险取工具声明的，没有就 medium）。
- `AgentSpawnOptions.permissionMode` 换成 `policy?: (parent: ToolPolicy) => ToolPolicy`（只许收紧）。子 agent 的策略：给了就用它算，否则 `parent.forChild?.() ?? parent`。
- 工具批次（`tool-batch.ts`）：拒绝文案 `reason ?? riskText ?? "${risk}-risk tool call"`；ci 那条改问 `policy.deniesAsks?.()`，文案照旧 `Denied by policy: approval required (…), and ci mode never asks`。
- `createCodingTools` 的 `options.mode`（只用来判 read-only）改成 `readOnly?: boolean`（原计划 P68 做，`PermissionMode` 本阶段就离开内核，提前）。

### 权限包 `@yophon/tau-permissions`

从内核原样搬来：`permission-rules.ts`（规则解析与匹配）、`shell-tokens.ts`、`powershell-command.ts`，`policy.ts` 的缺省策略部分。新增与改动：

```ts
export type PermissionMode = "read-only" | "supervised" | "ci" | "accept-edits" | "autonomous" | "bypass";
export function stricterMode(a: PermissionMode, b: PermissionMode | undefined): PermissionMode;
export function resolvePolicyAction(mode: PermissionMode, risk: RiskLevel): PolicyAction;

export interface DefaultPolicyOptions {
	mode?: PermissionMode;                // 新：起始档位，缺省 supervised
	protectedPaths?; dangerousPatterns?; rules?; workingDirectories?; home?;   // 不变
	/** 新：每次判定之后（CLI 的审计在这里记规则放行与拒绝，替代原来包一层的 auditedPolicy）。 */
	onDecision?(call: ToolPolicyCall, decision: PolicyDecision): void;
}
export interface PermissionPolicy extends ToolPolicy {
	mode(): PermissionMode;
	setMode(mode: PermissionMode): void;            // 下一次工具调用起生效（原 Agent.setPermissionMode）
	forChild(mode?: PermissionMode): PermissionPolicy;   // 同样的规则，档位 = 更严的那个，定格在此刻
	deniesAsks(): string | undefined;               // ci → "ci mode never asks"
}
export function createDefaultPolicy(options?: DefaultPolicyOptions): PermissionPolicy;
export function isPermissionPolicy(policy: ToolPolicy): policy is PermissionPolicy;
/** 子 agent 定义里的档位：父策略是权限包的就 forChild(mode)；别人的策略就和一个该档位的缺省策略取更严的判定。 */
export function childPolicy(parent: ToolPolicy, mode: PermissionMode): ToolPolicy;
```

- 判定逻辑、表、规则、保护路径、危险命令、accept-edits 与 ci 的目录放行、拒绝文案都原样。
- `escapeRegExp`（3 行）在权限包里放一份本地的；`patchTargets` 暂时从内核引（P68 改从 tools 包引）。

### CLI

- `workspace.ts`：每个 `Agent` 一个 `createDefaultPolicy({ mode, rules, workingDirectories, home, onDecision })`；`agent-permissions.ts`（新，很小）用 WeakMap 记 Agent → 策略，给 `headless.ts`、`server/native.ts`、`workspace.ts` 读写档位（替代 `agent.get/setPermissionMode`）。
- `audit.ts`：`auditedPolicy` 换成给 `onDecision` 用的 `auditDecision(log)`；内置工具风险分类用 `createDefaultPolicy({ mode: "supervised" })`。
- 其余 `PermissionMode` 与规则函数的 import 改从 `@yophon/tau-permissions`；CLI 加依赖。

### ext-subagents

- agent 定义的 `mode` 原来经 `AgentSpawnOptions.permissionMode` 交内核取更严；改成 `policy: (parent) => childPolicy(parent, mode)`。`PermissionMode` 改从权限包引，加依赖。

## 数据/格式

不变：设置文件、`permissions.json`、会话、审计记录、协议（`thread/setPermissionMode` 的 mode 本来就是字符串）。

## 范围内

- D65 文档（先做）；新建 `packages/permissions`，搬入上面的文件与它们的测试；内核按接口草案收窄；CLI、ext-subagents 跟着改。
- 内核测试里只为免审批才设 `permissionMode: "autonomous"` 的改成不设（缺省全放行）；借档位测内核机制的（嵌套调用、只读、ci）改用权限包的策略（相对路径引入，仓库有先例）。
- 根 `package.json` 的 check:types 与 test 列表、纯度门禁、发版清单、CLI 的 shrinkwrap、README 包表。
- 体积：只引入 Agent、gopan 那样引入两个入口，搬家前后记数。
- 文档：architecture（不变量 #6、代码地图、术语表）、permissions.md、decisions D66、roadmap（P66 行与排定的 P67、P68）、CHANGELOG。

## 范围外（明确不做，防蔓延）

- 改任何权限判定、文案、档位的含义；改 CLI 的切档界面。
- 工具与压缩（P67、P68）；`createCodingTools` 除 `mode` → `readOnly` 外的签名。
- gopan、tau-freehand 两个仓库（只写说明，见下）。
- 发 npm（技术债 #13 照旧）。

## 验收清单

- [x] `packages/kernel/src` 里没有 `PermissionMode`、档位名、权限规则、命令分词；`policy.ts` 只剩接口。
- [x] 不传策略的 `Agent` 对高风险调用也直接执行（新内核单测）。
- [x] 权限包的测试（原内核的 policy、permissions、permission-rules 三个测试文件与 p40/p53/p55 里的相关用例）原样通过；ci 的拒绝文案、嵌套调用里"high-risk tool call in supervised mode"的文案不变。
- [x] 子 agent：父 supervised、定义 read-only → 子只读；父 read-only、定义 autonomous → 子仍只读；父切档不影响已在跑的子 agent（定格）。
- [x] CLI：现有 CLI 测试全过（模式切换、`/mode`、ACP/RPC 切档、审计、钩子里的 permission_mode、状态栏）。
- [x] e2e：真 CLI 加 mock 模型，supervised 下 bash 要审批（无界面时拒绝）、`--permission-mode read-only` 时写被拒、bypass 时直接执行。
- [x] 体积数字记进实施记录。
- [x] DoD 通用项（见 development.md）：都已满足（见实施记录）；push 后 CI run 48274638434 全绿：三路 gate、smoke（含 `smoke:pack`）、dialects。

## 嵌入方要怎么改（说明，本阶段不改它们）

- **gopan**：`assess(call)` 本来就不看第二个参数，兼容；下次同步时 `ToolPolicy` 类型不变。不用权限包。
- **tau-freehand**：`packages/core/src/harness.ts:265` 的 `permissionMode: "bypass"` 要删掉（内核不再有这个选项；缺省全放行，行为不变）。

## 风险与开放问题

- 内核缺省从 autonomous 加内置检查变成全放行：不传策略的嵌入方失去危险命令与保护路径的检查。这是用户的决定（见状态行）；README 与 permissions.md 写明"要权限就装权限包"。
- 子 agent 的定格：原来子 agent 的档位在 spawn 时算定，现在靠 `forChild()` 保持；外来策略没有 `forChild` 时子 agent 与父共用（随父切档），这是外来策略自己的语义。
- CLI 每个 Agent 一个策略对象：工作区里换会话会建新 Agent，新策略取工作区当前档位，与原来 `workspaceMode ?? run.permissionMode` 一致。

## 实施记录（2026-12-09）

- **D65 先做**（只改文档和删一个脚本）：CLAUDE.md、decisions.md（D65；D7、D11、D23、D51 标取代）、architecture.md 不变量 #5 与扩展系统两处链接、development.md（"pi 参照系"一节改成"借鉴来源"、硬规则 2、规格流程、归档清单、代码风格；TUI 测试的说明挪到测试模式）、TEMPLATE.md 的「参照（可选）」、README 两处链接、`agent.ts` 一处注释；`pi-parity.md` 归档到 `docs/archive/2026-12-09/`（加了归档说明），`scripts/check-pi-parity.mjs` 删除。
- **新包** `packages/permissions`：`permission-rules.ts`、`shell-tokens.ts`、`powershell-command.ts` 用 git mv 原样搬来（规则模块只改了 import：`patchTargets` 从 `@yophon/tau-kernel` 引，`escapeRegExp` 放一份本地的 3 行函数）；`policy.ts` 是内核原 `policy.ts` 的缺省策略部分，判定逻辑与文案原样，加了 `mode`、`onDecision` 选项与 `PermissionPolicy`、`isPermissionPolicy`、`childPolicy`。出口 29 个名字。进纯度门禁、发版清单（排在 kernel 之后）、根 package.json 的类型检查与测试列表。
- **内核**：`policy.ts` 只剩接口与 `ALLOW_ALL_POLICY`；`agent.ts` 去掉档位与 `get/setPermissionMode`，缺省策略换成全放行；`tool-batch.ts` 的拒绝文案改取 `reason ?? riskText ?? "${risk}-risk tool call"`，ci 改问 `policy.deniesAsks?.()`；`subagent-spawn.ts` 的子策略 = `options.policy?.(父) ?? 父.forChild?.() ?? 父`；`AgentSpawnOptions.permissionMode` → `policy`；`createCodingTools` 的 `mode` → `readOnly`。公开导出 427 → 402（搬走 26 个，新增 `ALLOW_ALL_POLICY`）；`packages/kernel/src` 16,776 → 15,138 行。
- **CLI**：新文件 `agent-permissions.ts`（WeakMap 记 Agent → 策略）；`workspace.ts` 每个 Agent 建一个 `createDefaultPolicy({ mode, rules, workingDirectories, home, onDecision })`，`WorkspacePermissions` 的 accept-edits 与当前档位、`headless.ts`、`server/native.ts` 经 `agent-permissions.ts` 读写；`audit.ts` 的 `auditedPolicy` 换成 `auditDecision(log)`；14 个源文件的 `PermissionMode` 与规则函数改从权限包引；`package.json` 加依赖、shrinkwrap 重生成。ext-subagents：定义的 `mode` 经 `childPolicy`，加依赖。`scripts/bench-long-session.mjs` 去掉已不存在的 `permissionMode` 选项。
- **测试**：内核的 `policy`、`permissions`、`permission-rules` 三个测试文件 git mv 到权限包，只改 import 与接口形状（`permissionMode: X` → `policy: createDefaultPolicy({ mode: X })`，`agent.setPermissionMode` → `policy.setMode`，`{ mode: "read-only" }` → `{ readOnly: true }`）；原来断言"内核缺省 autonomous"的那条改成显式 `mode: "autonomous"`（内核缺省全放行由内核新测试覆盖）。混合了权限用例的内核阶段测试（abort-preflight、loop-steps、nested-calls、p40、p53、p55）留在内核，经相对路径 `../../permissions/src/index.ts` 引权限包（只在测试里；cli、ext-subagents 的测试早有跨包相对引入的先例）。CLI 测试里直接建 Agent 的改用策略；中枢与 TUI 测试夹具经新的测试 helper `cli/test/agent-mode.ts` 建 Agent 并登记策略，读档位改用 `agentPermissionMode`。新增内核 `policy-mode.test.ts`（不传策略全部放行含高风险、riskText 文案、deniesAsks、子策略的三种来源）4 个、权限包 `policy-mode.test.ts`（档位读写与一次性档位、riskText 与 ci、forChild 取更严并定格、外来父策略的 childPolicy、子 agent 定义 read-only/autonomous 两种组合）6 个。
- **DoD**：`npm run check` 通过（biome 格式化了 42 个文件，多是改 import 后的换行）；`npm test` 1485 个，1481 通过、4 跳过、0 失败（P65 后 1475 个）；`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:web`（网页端经常驻服务审批一次写入）通过；`smoke:quickjs:mcp` 的断言全部通过、打印了 passed，但 Windows 上三次里两次在 `process.exit(0)` 时报 libuv 断言（`!(handle->flags & UV_HANDLE_CLOSING)`，退出码 127），记为技术债 #40（断言在 Node 退出时、内核跑在 QuickJS 里，看着与本阶段无关，但没在改动前的代码上复现确认；CI 只在 Ubuntu 跑它）。
- **e2e**（真 CLI + mock 模型，`-p`，临时 HOME，脚本不入库）：supervised 下 bash 被拒「Denied by policy: approval required (medium-risk tool call in supervised mode), but no approval handler is available」（与改前同一句）；ci 下「… in ci mode), and ci mode never asks」；bypass 下命令执行、文件写出；read-only 下请求里没有 write（模型硬调得到 Unknown tool）；accept-edits 下工作目录里的 write 直接执行。
- **体积**（esbuild `platform: "neutral"`、minify、`target: es2022`）：只引入 Agent 143.4 → 124.4 KB；gopan 那样（Agent + createCodingTools 等）174.2 → 155.3 KB；加上权限包的 `createDefaultPolicy`（CLI 的形态）143.4 KB，与搬家前只引入 Agent 时相同。
- **和规格的偏差**：
  - `PermissionPolicy.assess(call, mode?)` 多了可选的第二个参数：按给定档位判一次、不改当前档位。搬过来的测试与 CLI 审计的内置工具风险分类本来就按档位调 `assess`，这样它们原样能用；内核只调一个参数的形式。
  - 内核的缺省策略导出为 `ALLOW_ALL_POLICY`（规格只说"全部放行"）。
  - 权限包每个判定都带 `riskText`（`${risk}-risk tool call in ${mode} mode`），内核只在没有 `reason` 时用它，拒绝文案与改前一字不差。
  - development.md 归档清单里的 pi-parity 一项已随 D65 删掉，本阶段不再有这一步。
