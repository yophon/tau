# 设计决策记录（ADR-lite）

> 每条记录：决策 + 理由 + 影响。推翻某条决策时不删除，标注"已推翻，见 Dx"。

## D1：新起内核 + 按需回植，而不是 fork pi 往下砍

pi 共 11 万行：`ai` 36k（15+ provider/OAuth/模型库）、`coding-agent` 51k（TUI/会话/扩展/RPC/SDK）、`tui` 12k、`agent` 8k。tau 的约束（D2/D3）本身就划掉了其中 90%+。砍比写贵：每一刀都要保持全绿，且残骸仍带 Node 耦合地基。pi 的价值按模块回植（接口设计、JSONL 会话格式、compaction 算法），衍生关系在 LICENSE 注明（pi 为 MIT）。

## D2：BYOK only，不做订阅登录

pi 的订阅登录（Claude Pro / Codex OAuth / Copilot）依赖 node:http 本地回调服务器，且是 `ai` 包体积的主要来源之一。tau 只接受 API key（`Authorization: Bearer`），或无 key 的本地端点。

## D3：只支持 OpenAI 兼容协议

只实现 chat/completions + SSE 流式 + tool_calls。兼容 DeepSeek 风格 `reasoning_content`。多协议（anthropic-messages 等）不做；如将来需要，作为扩展/插件层协议适配，不进内核。

> **P16 补记（2026-07-20，不推翻）**：预留口子已兑现——内核开 `ChatTransport` 注入缝（缺省实现仍是本决策的 OpenAI 兼容客户端，零行为变化），Anthropic Messages 以独立扩展包 `@yophon/tau-ext-provider-anthropic` 落地。内核内置协议仍然 OpenAI-compat only；协议适配的装配方式见 D21。

> **部分推翻，见 D70**（2026-12-09）：内核不再内置任何协议；OpenAI 兼容客户端与另三种协议都在 `@yophon/tau-providers`，内核只留模型通道的接口。

## D4：内核目标 = "WinterTC 假设 + 注入缝隙"（档位 2+）

三档位分析：(a) 严格 ES——一切注入，接口厚；(b) WinterTC 最小公共 API——假设 fetch/TextDecoder 等全局存在；(c) browser-safe（pi 现状）。tau 选 (b) 的体验 + (a) 的可移植性：内核**类型上**只依赖自定义结构化子集（`PlatformFetch`/`PlatformResponse`/`TauAbortSignal`），**运行时**经由单一 `Platform` 对象访问，`defaultPlatform()` 默认取 globalThis。效果：Node/浏览器/Deno/edge 零配置；小程序/RN 注入 `wx.request` 适配器即可，无需 polyfill 全局。

## D5：内核纯度用门禁强制，不靠约定

`scripts/check-kernel-purity.mjs`：esbuild neutral 平台零 external 打包 + 禁用全局逐行扫描，`platform.ts`（缝隙本身）唯一豁免。经验：开发首日即抓到一次真实违规——门禁先于代码立规矩是对的。

## D6：零构建、内核零依赖、可擦除 TS

Node ≥ 22.18 原生 type-stripping 直接跑源码。包间引用 exports 直指 `src/index.ts`（workspace symlink realpath 逃逸 node_modules，stripping 可用）。`erasableSyntaxOnly` + `verbatimModuleSyntax`。内核不引任何 npm 包（含 typebox——JSON Schema 用结构化类型 `Record<string, unknown>`）。

## D7：设计优先照抄 pi（用户明确要求，2026-07-04）

> **被 D65 取代**（2026-12-09）：不再要求照抄 pi 的接口形状；pi 好的做法照样拿来，按 tau 的取舍改写。

pi 是成熟产品，API 形状经过实战打磨。新模块动手前**先读 pi 对应实现**（`../pi`），照抄事件名/对象形状/result 约定/函数签名，只在运行时耦合处（Node API、TUI、typebox、多 provider、session manager）做最小偏离，偏离必须注释原因。实例：扩展系统初版自行发明了 API，按此原则重写为 pi 镜像后明显更优（原地 mutate 改参、input 三态、turn_end 带 toolResults 都是 pi 磨出来的形状）。

## D8：扩展 = 静态值，内核不加载代码

扩展是 `(api: ExtensionAPI) => void` 纯函数。动态发现/加载（`loadExtensionsFromDir` 的 `import()`）是 **Node 宿主便利**，位于 host-node；小程序/RN（禁 eval/动态加载）静态 import 同样的函数传入。这使扩展生态天然可移植，也是与 pi（jiti 运行时加载 .ts，Node-only）的关键偏离点。

**P23c 补记**：扩展也可以写成 `{ name, factory }`（照抄 pi InlineExtension 的 `name`，仍是静态值），名字用于加载错误与冲突告警，host-node 用文件路径。`ExtensionRegistry.load()/add()` 逐个暂存每个扩展的注册，setup 抛错就整体回滚该扩展、记入 `loadErrors` 并继续加载其余扩展（P21 裁定 3，照抄 pi）；不再从 `load()` 抛出。工具与 flag 先注册者胜，命令重名加 `:N`。被替换的 registry 经 `invalidate()` 作废，旧 api/ctx 调用即抛 `stale_extension`。

## D9：不做 pi 插件生态的完全兼容

pi 扩展 API 类型 1638 行，暴露 TUI/typebox/ModelRegistry/session manager 等产品层内部；pi 0.x 锁步版本无稳定性承诺。策略：**文件格式兼容**（skills/prompt templates，Phase 4）+ **概念级镜像**（D7，已使移植成为机械劳动）+ 将来可选 `@tau/pi-compat` 垫片（Node 宿主，覆盖高频 API 子集）。深度依赖 pi TUI 组件/主题/自定义 provider 的扩展永不兼容。

## D10：UI 是能力，headless 必须降级

`UiCapability` 可选。宿主 stdin 非 TTY 时 CLI 不提供 ui，扩展检测 `ctx.ui` 缺失走降级（如直接 block）。此决策来自 e2e 实测：管道模式下 readline 挂死。任何未来的交互能力同理——不可假设可交互。

## D11：pi 参照系锁定为本地快照 v0.80.3

> **锚定机制被 D65 取代**（2026-12-09）：参照不再锁定某个 tag，`../pi` 跟最新的 tag，只作借鉴来源。

> **版本号已推翻，见 D23**（2026-10-15）。「锁定一个快照、升级是显式决策」的机制保留。

pi 是 0.x 移动靶（minor 即 breaking）。tau 所有"照抄 pi"以 `../pi` 本地快照（**v0.80.3**，非 git 仓库）为准，保证任何会话读到的参照一致。升级快照 = 显式决策：在本文件追加记录新版本号，并重新核对 pi-parity.md 全表。

## D12：阶段规格书先行（spec-first）

每个 roadmap 阶段动码前必须产出 `docs/specs/phase-<N>-<slug>.md`（模板 `docs/specs/TEMPLATE.md`），经用户确认后实施；实现偏离规格时先改规格书。理由：跨会话/换人执行时，规格书是比代码 diff 更可靠的意图载体；"先读 pi"的结论也沉淀在规格书里，避免重复考古。流程细节见 development.md，此处只记决策。

## D13：消息形状照抄 pi（推翻 Phase 0 的 wire 镜像设计）（2026-07-04，用户裁决）

Phase 0 曾把消息模型设计成 OpenAI wire 格式的直接镜像（string content + reasoning/toolCalls 平行字段）。P3 规格评审时用户质询，重新用 D7 检验后推翻：**消息形状是纯数据建模，不是运行时耦合，不属于允许偏离的范畴**。现对齐 pi：内容块数组（Text/Thinking/ToolCall/Image，保留交错顺序）、pi 的 Usage 形状（cacheRead/cacheWrite/cost，cost 先填零——无定价库）、StopReason 枚举、消息级 timestamp、api/provider/model 字段。收益：会话文件真正 pi v3 兼容（消除了 P3 规格原有的"永久格式分歧"风险）、P4/P5 的 compaction/分支算法可照搬、多模态不需要 breaking change。教训：对"偏离仅限运行时耦合"要逐字段检验，wire 格式的实现便利不构成偏离理由。

> **P21 补记（2026-10-15，用户裁定，不推翻）**：①P22 照抄 pi 1.2.0 的会话模型——会话日志是 provider 上下文的唯一来源，请求前从日志重建，system prompt 与工具声明以 system 消息进入转录，线格式按协议折叠。②会话兼容收窄为**单向**：tau 能读 pi 会话、条目形状照抄；不保证 pi 能恢复 tau 写出的会话（例如 tau 的 leaf 条目）。格式改动在 P22 做。
>
> **P22 落地（2026-10-16）**：按上两条实施，同时推翻 P4 重审的结论（「会话是记录、内存是事实源」）：Agent 总持有日志，`messages` 是投影，每次请求前核对日志重放（`verifyTranscript`）。偏离 pi 两处：D27；内核只有一个 prompt section。

## D14：失败语义照抄 pi——错误变消息，`prompt()` 不抛 provider 错误（2026-07-15，P11）

> 2026-12-10 P74（D74）补充：出错轮次的 `turn_end` 处理器在失败的回复已移出上下文后，可以要求把这一轮再跑一次（不计预算，先于重试和备用链）；其余失败照旧是硬出口。

流/网络/HTTP/超时失败规范化为 TauError 后**不从 `prompt()` 抛出**，而是变成 `stopReason: "error"/"aborted"` 的 assistant 消息（携带 `errorMessage` 与已收到的部分内容）进入对话与会话，`turn_end`/`agent_end` 照常发出。理由：pi agent-loop 同款（D7）；宿主渲染统一走消息通道；重试机制天然以错误消息为输入（pi `isRetryableAssistantError` 的参数就是 AssistantMessage）。影响：宿主必须渲染 error/aborted 两种终态；嵌入方的 try/catch 只需处理编程性错误（`busy`/`max_turns`）；压缩的 token 估算跳过 error/aborted 消息的 usage（P4 已有）。

> **P23 补记（2026-10-16）**：可抛清单补三类编程性错误——transport 违约（流结束却没有 `response_end`，不转成会被重试的错误消息）、`before_provider_headers` 处理器在主循环里抛错、自定义 transport 未声明 `supportsHeaders` 却有 headers 处理器（`unsupported`）。反过来，循环内压缩的失败与中止、摘要被截断，都不抛：发 `session_compact_failed`，中止时以 `agent_end` 收尾（P23a）。摘要请求里 headers 处理器抛错按摘要失败处理（它跑在摘要 transport 的流内部）。Chat Completions 缺 `finish_reason` 或给出错误类 `finish_reason` 时在 transport 内抛 `stream_error`，按本条变成错误消息并可重试（P21 裁定 8）。

## D15：Platform 可选能力模式——`sleep` 缺失即静默禁用，不做降级模拟（2026-07-15，P11）

`Platform.sleep?` 是缝隙的第一个可选成员：存在则自动重试与停滞看门狗启用；缺失则两者**整体禁用**（绝不做 0 延时忙重试或轮询模拟）。理由：裸引擎（QuickJS/flutter_js）无 timers，强求实现会破坏"内核只依赖语言标准"的主张；与能力可选（fs/shell 缺失就少注册工具）哲学一致，是 D4 的自然延伸。影响：适配器作者实现 `sleep`（一行 setTimeout）即免费获得重试+超时；未来新增缝隙成员默认走同一模式——可选、缺失静默降级、文档写明差异。**P23 补记**：静默降级只用于观察类或体验类能力；会改变线上请求的指令（`before_provider_headers` 的覆盖与删除）遇到不支持的 transport 必须报错（`unsupported`），不能静默丢掉。另：`defaultPlatform()` 顺带承担结构化 signal → 真 AbortSignal 的桥接（原生 fetch 拒收结构子集），自定义适配器对自家传输负有同等桥接义务（债 #7）。

> **补注（D76，2026-12-11）**：P76 起内核不重试，"没有 `sleep` 就不重试、绝不忙等"由 `@yophon/tau-ext-retry` 守（读 `ctx.capabilities.platform.sleep`）；停滞看门狗在 providers 的 `withStallTimeout`，规则不变。

## D16：适配器交付形态——官方独立宿主包 + 内核共享 UTF-8 解码器（2026-07-15，P10，用户裁决）

小程序与 RN 适配器都以独立零依赖包交付（`@tau/host-weapp`、`@tau/host-rn`），即使 host-rn 薄到接近"文档 + 示例"也发包（用户拍板：接口正式、npm install 即用）。三处共需的手写增量 UTF-8 解码器（weapp iOS JSC / Hermes / 裸 QuickJS 均无 TextDecoder）提为内核公开导出 `createIncrementalUtf8Decoder()`（`utf8.ts`）：纯 ECMAScript、零宿主 API、天然过纯度门禁，内核本就定义了 `Utf8Decoder` 接口，配一个纯 ES 参考实现胜过三份复制。代价（已接受）：内核 API 面 +1，且 pi 无对应物（pi 跑 Node 不需要）——这是 tau 原创面，D7"先抄 pi"在此无参照。`defaultPlatform()` 仍优先全局 TextDecoder，行为不变。

## D17：发布走 dist 双轨——开发零构建不变，发布物是 tsc 产物（2026-07-16，P12）

Node 原生 type-stripping **拒绝**处理 `node_modules` 下的 .ts（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），所以"零构建"只能是开发期主张：workspace 内直接跑 src 不变；发布物是 `tsc -p tsconfig.build.json` 出的 dist（ESM JS + d.ts + sourcemap，`rewriteRelativeImportExtensions` 把 .ts 相对导入改写为 .js）。两个实现细节：① npm 不支持 pnpm 式的 `publishConfig.exports` 覆盖，因此仓库内 package.json 保持 src exports，**publish/pack 时临时改写 manifest 为 dist 形态、结束后还原**（scripts/release-lib.mjs 的 `withPublishManifest`）；② tsc 的 rewrite 只改 JS 不改 d.ts，构建脚本后处理 d.ts 把 `.ts` 说明符改写为 `.js`（映射到 .d.ts），否则消费者 tsc 解析不了。验证：`smoke:pack` 把内核 tarball 装进裸消费者项目，运行两轮循环 + 严格模式类型检查，入 CI。

## D18：引擎缺口由宿主层补，内核保持干净 ES2022（2026-07-16，P13）

flutter_js 内置的 QuickJS 版本偏旧，缺若干 ES2022+ 内置方法（P13 真机实测确认缺 `Array.prototype.at`——内核 `openai.ts`/`agent.ts` 的流式组装用它，第二轮流式文本才踩中）。抉择：**改内核去掉 `.at()` 等** vs **宿主 bundle 补 polyfill**。选后者——`.at()` 是 ES2022 标准，内核的目标是"纯 ECMAScript 语言标准"，一个落后的嵌入引擎不该反向拉低内核基线；引擎缺口与 Platform 缺口同性质，都由宿主层补齐（polyfill fixture 在内核加载前 guarded 定义，引擎已有则不覆盖）。这与 D4 注入缝隙哲学一致：宿主负责把运行时垫到内核假设的语言基线。代价（已接受）：① 纯度门禁的 `smoke:quickjs` 用 quickjs-emscripten（较新，有 `.at()`），**不完全代表 flutter_js 的老 QuickJS**——真实引擎差异只能靠真机 e2e 兜底（风险 #1）；② 每个裸引擎宿主需自带匹配其引擎的 polyfill 集。若未来内核大量依赖更新的内置，再考虑收紧内核的语言基线声明。

**P17 补记（2026-07-20）**：风险 #1 已收窄为机械门禁。调研确认 flutter_js 0.8.2 Android 端内嵌 QuickJS 2021-03-27（jitpack `fastdev-jsruntimes-quickjs:0.3.6` 源码证实），而 `quickjs-emscripten@0.23.0` 内嵌同代引擎——`smoke:quickjs:legacy` 以 devDependency alias（`quickjs-emscripten-legacy`）为载体入 CI，三段断言：载体真实性（内置确实缺失，引擎代际漂移即报警）、无 polyfill 预期失败（防门禁空转）、有 polyfill 全绿。polyfill 单源化至 `test-fixtures/quickjs/polyfills.ts`（flutter bundle 与门禁同源引用，grep 断言无副本）。门禁落地时的重要实测发现：裸引擎缺 `.at` **不再表现为崩溃**——P11 的流健壮性改造把流内 TypeError 转成 stopReason error 消息吞掉，症状是 finalText 为空、text_delta 消失的**静默劣化**，比 P13 真机事故时更隐蔽，机械门禁因此更必要。

## D19：token/成本诚实化的三点偏离（2026-07-17，P14）

P14 对 pi 照抄内容做了两处有意偏离、新增一处 pi 无参照的原创面，合并记录：

1. **token 估算偏离 chars/4**：pi 的估算面向英文语料，对 CJK 低估 3–4 倍（主流 BPE 对中日韩约 1 字 1 token），导致 tau 的主要用户（中文场景）压缩触发点严重滞后、上下文静默溢出风险。改为按字符类别加权（CJK 区段 1 token/字，其余保持 chars/4），纯 ES 单遍 charCodeAt 实现（`estimateStringTokens`），纯 ASCII 路径数学等价、行为不变。残余偏差依旧接受（债 #10 降级不销案）；换真 tokenizer 仍属大决策不做。
2. **摘要 prompt 追加标识符保护条款**：pi prompt 逐字照抄之上追加一条规则（opaque identifiers 原样保留，禁止缩写/重构）。参照 yo-agent（源出 OpenClaw IDENTIFIER_PRESERVATION）——摘要失真 UUID/hash/URL 会让 agent 压缩后失忆，这是 pi 没踩过但多家实现踩过并修复的坑。
3. **ModelPricing 注入位**（pi 无对应物——pi 有模型库带定价，tau 因 D2/D3 排除）：`AgentOptions.pricing` 可选单价（USD/百万 token），有则内核在 response_end 填 `usage.cost`，无则维持零值（"unknown"）。**绝不伪造价格**：tau 不带任何定价数据，数据责任在宿主/用户。cache 单价可选且缺省不计（宁少算不多算，用户裁决）。债 #9 半解：机制有了，数据外置。

> **位置改了，见 D77a**（2026-12-11）：第 3 条的计价搬到 `@yophon/tau-providers` 的 `withPricing`（回复出口按实际回答的模型填 cost），内核只照写、累加 usage；"绝不伪造价格、没价格就是 0"不变。

## D20：权限与审批是内核机制，不是可选扩展（2026-07-19，P15）

> **部分推翻，见 D66**（2026-12-09）：审批通道仍在内核；档位、表、规则搬进 `@yophon/tau-permissions`，内核不传策略时全部放行（不再缺省 autonomous）。
> **全部推翻，见 D75**（2026-12-10）：审批也不再是内核机制，内核没有权限概念；"要问的不静默放行"由权限包的 `createToolPermissions` 守。

pi 没有权限/审批系统（grep 全库证毕，仅 `permission_denied` 错误字符串两处提及）——pi 的哲学是把审批留给扩展（tau 的 guard demo 即此模式）。tau 在此**有意偏离 pi**：作为可分发内核，"敢给别人用"的安全底线不能依赖用户记得安装某个扩展。这是继 utf8.ts（D16 语境）、移动宿主（P13）之后的第三块原创面；概念形状参照 yo-agent 的 PolicyEngine/assessRisk（allow/ask/deny 三值裁决、静态风险分级、保护路径/危险命令正则），实现按 tau 哲学纯 ES 重写并简化（无 ToolKind/approval 元数据，按工具名 + 参数探测分级；四档矩阵见 architecture.md）。

关键裁决与理由：

1. **默认档位分层（用户裁决 2026-07-17）**：内核默认 `autonomous`（库消费者升级不破坏行为，安全档位是显式选择）；CLI/TUI 默认 `supervised`（交互产品安全优先——这是破坏性体验变更，老用户经 `TAU_PERMISSION_MODE=autonomous` 调回）。e2e/smoke 基建随之显式声明 autonomous。
2. **扩展工具风险自声明纳入（用户裁决 2026-07-19）**：`registerTool(tool, { risk? })` 一行类型；只对无内置规则的工具生效（扩展覆盖 "bash" 不能把内置分级拉低）——声明是信任扩展作者，但不给降级内核规则开口。
3. **审批门挂在扩展 `tool_call` 钩子之后**：扩展先裁决（block 语义不变，文案 `Tool call blocked:` 与策略 `Denied by policy:` 天然可区分）、策略后裁决，事件全序不变；deny/审批拒绝是普通 isError 工具结果，循环不断、模型可改道。ask 无处理器时降级 deny（D10 同款），永不降级 allow。
4. **静态规则的定位**：危险 bash 正则永远不完备——它是"减少事故"，不是"防御恶意"；深度防御靠档位矩阵而非规则穷举（文档明示）。OS 级沙箱、shadow-git 回滚、LLM 风险标注均范围外（规格书记录）。
5. **同阶段还清三笔安全债**：trust.json 内容 digest（host-node `digestDirectory`，信任决策覆盖"被审过的内容"而非目录名；旧布尔条目首次补算不重问）、工具参数 mini JSON Schema 校验（`validateToolArgs`，宽松子集供模型自纠）、敏感路径保护（写 `.git`/`.ssh`/`.env*`/tau 自身信任与权限存储升 high）。"总是允许"按 `(tool, 规则指纹)` 持久化 `~/.tau/permissions.json`——指纹是规则而非参数字节，一次审批覆盖同类调用。

## D21：协议适配走 AgentOptions.transport 装配注入，不做 registerProvider 扩展事件（2026-07-20，P16）

D3 预留的"扩展层协议适配"口子兑现为内核 `ChatTransport` 注入缝：`AgentOptions.transport?: (TransportRequest) => AsyncGenerator<ChatStreamEvent>`，缺省 `createOpenAICompatTransport(platform, config)`（现客户端的直接包装，零行为变化）。**有意偏离 pi**：pi 扩展可经 `registerProvider` 在运行中注册自定义 provider（配合其模型库与 `/model` 全局切换），tau 不提供对应扩展事件。理由：

1. **协议选择是宿主装配决策，不是运行中可热换的钩子**。会话中途换协议会打断 usage 口径与 prompt cache 语义（Anthropic 的 cache_control 断点、OpenAI 的 cached_tokens 互不相通），thinking signature 也无法跨协议回放——重启生效是刻意约束，不是实现偷懒。
2. **tau 无模型库（D2/D3）**，registerProvider 的价值一半在于挂进 pi 的模型目录/`/model` 选择器；tau 的 `/model` 只换模型名不换协议，两个可变 config 对象（CLI 侧同步 `config.model` 与 `anthropicConfig.model`）已覆盖实际需求。
3. **压缩/分支摘要随 transport 走**（`runCompaction`/`generateBranchSummary`/`completeText` 签名从 `(platform, config)` 改为收 transport，输出上限经 `TransportRequest.maxTokens` 协议中立传递）——"摘要用同一模型"的 D3 约定自然保持，无需第二套协议配置。

配套形状决策：`TransportRequest = { systemPrompt?, messages, tools?, signal?, maxTokens? }`（pi 形状消息进，transport 负责转 wire；失败语义仍 D14——transport 内规范化为 TauError，Agent 转 stopReason error/aborted 消息）；`OpenAICompatConfig` 增可选 `api` 字段供流中 partial 消息带正确 lineage；`ThinkingContent` 补 pi 的 `thinkingSignature`/`redacted` 可选位（D13 方向的收尾——Anthropic thinking 回放需要）。首个适配包 `@yophon/tau-ext-provider-anthropic` 走 ext-mcp-http 的"抄协议不抄 SDK"路线（协议锁 `anthropic-version: 2023-06-01`），纯度门禁随之扩面覆盖纯 Platform 扩展包。

> **P22 补记（2026-10-16，用户确认，改形状不推翻）**：`TransportRequest` 改为 pi TranscriptContext 的形状 `{ messages, signal?, maxTokens? }`。prompt 与工具声明是 `messages` 里的 system 消息，transport 用 `resolveTranscript()` 折叠成自家线格式（两个内置 transport 缺省都折叠，wire 与改形前逐字节相同）。理由：transport 看到的就是转录，P22 的不变式检查只有一个比较对象。注入方式、不热换、摘要随 transport 走三条不变。

> **P28 补记（2026-10-17，用户确认，放开热换）**：「不热换协议」一条撤销，见 D33。transport 仍由宿主装配注入，Agent 新增 `setModel(model, { transport, provider, api, contextWindow })` 在两轮之间替换；跨协议回放沿用两个 transport 已有的 transformMessages 转换。

> **P23 补记（2026-10-16）**：`TransportRequest` 增加四个可选字段——`headers`（`before_provider_headers` 的结果，字符串增改、null 删除，大小写不敏感，排在 transport 自己的 headers 之后）、`cacheRetention: "none"`（摘要请求固定带，Anthropic transport 据此不打 cache_control）、`thinkingLevel`（协议中立下发：OpenAI 兼容写 `reasoning_effort`，Anthropic 映射 adaptive/effort 或 budget）、`model`（`Agent.setModel` 之后的请求模型，transport 缺省回落到自己的配置）。`ChatTransport` 可带 `supportsHeaders: true` 声明自己应用 headers；两个内置 transport 都声明。模型与思考等级从此由 Agent 持有并随请求下发，切换写 `model_change`/`thinking_level_change` 条目；宿主仍可改 config 以影响之后新建的 Agent。不热换协议这一条不变。

> **P77a 补记（2026-12-11）**：这四个字段和 `supportsHeaders`/`supportsProviderEvents` 搬进 providers 的 `ProviderRequest`/`ProviderTransport`；桥是 providers 的 `createProviderEvents().wrap`，内核的 `TransportRequest` 没有协议字段了（D77a）。

> **部分推翻，见 D70**（2026-12-09）：注入缝照旧是 `AgentOptions.transport`，但它现在必传、内核没有缺省实现；`config: OpenAICompatConfig` 换成 `model: ModelInfo`。

## D22：并行工具执行照抄 pi 到默认值与分派语义，写冲突走内核版 mutation queue（2026-07-20，P18）

> **P75 注**（2026-12-10，D75）：第 2 条的"preflight（tool_call/审批）恒串行"现在是"tool_call 与 before_tool_execution 钩子恒串行"——内核没有审批了，权限包的询问在 before_tool_execution 里，照样一次一个。

立项时曾误判"并行工具属 tau 原创偏离"，重读快照证实 pi v0.80.3 本就有 `ToolExecutionMode`（默认 **parallel**）+ per-tool `executionMode` + 双实现——tau 只移植了 sequential 路径，属漏登 parity 缺口。P18 照抄补齐，三个关键裁决：

1. **默认 parallel 一步到位**（用户裁决 2026-07-17）：不做"先 sequential 过渡"。代价是破坏性行为变更（事件序观察者受影响），CHANGELOG 醒目标注，`toolExecution:"sequential"` / `--tool-execution` / `TAU_TOOL_EXECUTION` 三层可回退。
2. **分派语义照抄 pi 实况**（实现前重读修正）：批次内任一工具标 `sequential` → **整批**降级 sequential（pi agent-loop.ts:381-385），并非规格草拟期误读的"sequential 互斥、parallel 不受阻"。preflight（tool_call 钩子/校验/P15 策略与审批）恒按源序串行——审批天然不并发弹窗；执行并发；`tool_execution_end` 完成序；toolResult 消息源序（wire 与会话文件与 sequential 模式不可区分）。
3. **内置工具不标 executionMode，照抄 pi**（用户裁决 2026-07-20）：pi 内置工具（含 bash）全部默认并行，写冲突由独立机制兜——edit/write 执行体包 per-file mutation queue（同文件串行、异文件并行）。tau 在内核以纯 ES 复刻该队列；无宿主 realpath，以词法规范化路径为键，**symlink 别名不去重**（已知偏差，接受）。扩展工具默认并行，需要串行的自行声明 `executionMode`；工具 execute 内部主动调 ctx.ui 的并发安全由扩展作者自负（development.md 明示）。

有意偏离 pi 一处：abort 时 pi 在 preflight 循环内 break（剩余 tool_call 无结果），tau 不 break——每个 tool_call 恒有配对 toolResult（工具经 signal 快速收尾），保持 wire 的 call/result 配对完整性与既有 sequential 语义一致。

## D29：嵌套调用记录为 read/write/edit 保留 path（2026-10-16，P24，用户确认）

> **部分推翻，见 D67**（2026-12-09）：参数被省略时，任何有字符串 `path` 的工具都留下它，内核不再按名字只认 read/write/edit。

pi 的 `NestedCallRecorder` 在参数超过单次 8 KiB 或累计 32 KiB 时只记 `argumentsBytes`、丢掉整份参数。压缩与分支摘要靠这份记录列出脚本碰过的文件（`<read-files>`/`<modified-files>`），于是参数大的 write 会连路径一起丢；累计满 32 KiB 后，后续所有调用都丢参数，脚本越重漏得越多，压缩后 agent 会忘记自己改过的文件。

tau 偏离一处：参数因超限被省略时，read/write/edit 仍记 `arguments: { path }`（path 截 4096 字符），`argumentsBytes` 照记。读者看到 `argumentsBytes` 就知道 `arguments` 不完整。其余上限（256 条、错误截 500 字符、结果从不记录）照抄 pi。

同批另一处小偏离：分支摘要也从 toolResult 条目的 `nestedCalls` 取文件清单（pi 的分支摘要在取文件前就跳过了 toolResult 条目）。

## D30：扩展层运行时依赖 pi 包（2026-10-16，P24，用户确认）

`@yophon/tau-ext-codemode` 的 Node 入口精确钉版依赖 `@earendil-works/pi-codemode`（MIT，唯一依赖 `quickjs-wasi`），不自己维护 QuickJS 沙箱。冻结内置对象、输出硬上限、图片校验、死锁检测、畸形载荷不挂宿主都是安全敏感的 VM 加固，随依赖获得；手工镜像的话上游每修一次都要追。纯 ES 的 `./declarations`、`./source` 子路径可进纯度门禁。

这不是 D1 否决的 fork，也不是 D9 否决的 pi-compat 生态兼容：tau 消费的是一个自述「无 pi 依赖、可独立使用」的库，先例是 P8–P24 的 CLI 精确钉版依赖 `@earendil-works/pi-tui`（P25 起 CLI 改用 Ink，见 D31）。钉版随 D23 重锚的参照版本走，受 `check:pinned-deps` 与 CLI shrinkwrap 门禁约束。pi-mcp 不在此列：它的主入口 import `node:child_process`，裸引擎用不了，tau 抄形状不抄包（P24a）。

## D31：TUI 换用 Ink，界面与架构来自 yo-agent（2026-10-17，P25，用户确认）

P8 的 TUI 基于 pi-tui，消息与工具输出是手拼的 ANSI 字符串，`tui.ts` 里一个 1260 行的闭包包揽事件、按键、渲染和命令。用户反馈难看、错位（截图：第三方日志穿进画面、启动倒出诊断段落、对话里混进状态行、两行调试字段的状态栏、选择器浮层错位）。P25 推倒重写，不再以 pi 的界面为模板：

- **底座换 Ink 5**（加 React 18、string-width），去掉 pi-tui。已完成的区块经 `<Static>` 一次性写进终端回滚，只有进行中的区块和底部区重绘（Claude Code 的做法）；流式 markdown 在段落边界提前提交，重绘区保持很小。代价：已提交的区块改不了（Ctrl+O 只影响之后的输出），没有全屏模式和会话内搜索（用终端自己的回滚和搜索）。
- **架构与视觉照搬 yo-agent**（用户自己的仓库，surface-cli 4.6/4.7）：纯 reducer 折叠事件、纯函数按键路由、渲染为纯函数（StyledLine）、编辑器按字素簇操作；tau 在此之上把 Agent、会话、扩展和对话框收进一个不依赖 Ink 的 controller，Ink 树只订阅状态。界面文字为英文。
- **键位照 yo-agent**，与 pi 一致处不变（Esc 中止、运行中 Enter 引导、Alt+Enter 排队、Ctrl+O 详情）；推理切换从 Ctrl+R 改到 Ctrl+T；Ctrl+C 运行中中止、空闲连按两次退出；Shift+Tab 切权限档位；扩展快捷键撞内置键时内置优先并报告。
- **终端只属于 TUI**：运行期间接管 `console.*` 与 stderr，全部写日志，警告和错误各显示一行。
- **布局字形只用测得 1 格的字符**：⏺ ⏹ ⚠ ⏸ 这类 emoji 区字形 string-width 计 2 格、多数终端画 1 格，会让边框和缩进错位，换成 ● ■ ▲ ↳，并有测试守住。
- **扩展渲染接口不变**（字符串、`{ text, format }` 或 `render(width)` 组件，D9/D10），换底座不影响扩展作者；组件只渲染，`handleInput` 不再调用。
- **交互式终端默认进 TUI**，`--repl` 保留逐行 REPL，非 TTY 仍走 REPL。
- 内核为 Shift+Tab 新增 `Agent.setPermissionMode()`，**不写进会话**：恢复的会话由宿主重新给档位，不会比宿主启动时更宽松（偏离规格书草拟时「写进会话以便恢复」的设想）。
- **P62 补记：升到 Ink 8 + React 19**（依赖规则：发布满两周的最新版）。Ink 8 在主屏不再重放 `<Static>` 的历史，tau 重画前清空它的钩子随之删掉；全屏不再解析 Ink 写出的转义序列（各平台、各版本不同），Ink 的写入丢掉（只放行显示与隐藏光标），每次渲染后从 Ink 实例的 `lastOutput` 取这一帧，照旧只重写变了的行；React 19 的 reconciler 没有了同步提交的 legacy 路径，store 的 `flush()` 之后经 Ink 的 reconciler（`flushSyncWork`）当场提交，重画与缩放仍在一次同步输出里出帧。`render/wrap.ts` 照 wrap-ansi 10 重写（按字素簇断词、tab 展开、换行处关掉并重开全部样式），保留快速路径，与 wrap-ansi 10 逐字节对照。

## D32：补齐 yo-agent 能力的取舍（2026-10-17，P26，用户确认）

yo-agent 不再开新阶段，它的能力收进 tau。五处取舍：

- **grep、find、ls 纯 ES 实现**：参数、输出和上限提示照抄 pi 1.2.0，但不调 rg、fd。编码工具在内核里，只能用注入的 `FileSystem`；纯 ES 遍历加匹配让浏览器 OPFS、小程序、手机宿主都有检索。照 `.gitignore` 过滤（常见写法），跳过 `.git`、`node_modules`、超过 1 MB 的文件。代价是大仓库比 rg 慢；tau 仓库上 grep 约 0.3 s。edit 采用 pi 1.x 的 `edits[]`，保留 0.2 已发布的单对写法；read 读图片经可选的 `FileSystem.readBinaryFile`，不缩放（内核没有图像编解码），超过 5 MB 拒读。
- **子代理照抄 pi 示例的形状，在进程内运行**：单个、并行（最多 8 个、同时 4 个）、串联与 Markdown agent 定义照抄 pi 的 subagent 示例；pi 示例为每个子代理起一个 pi 进程，tau 用 `ctx.runSubagent`，所有宿主可用，审批走父会话的同一个面板。加上 yo-agent 的后台模式（结果作为 follow-up 回注并触发新一轮，审批带 `detached`，父会话一轮结束时不被结清）、只收紧（`stricterMode`）、禁止递归。派生本身 risk low：子代理的每次调用都过同一道闸门。
- **待办采用 todo_write 整表替换**（yo-agent、Claude Code 的形状），不用 pi 示例的增删勾：少调用、模型更熟悉。
- **记忆放在用户目录** `~/.tau/projects/<项目>/MEMORY.md`：不进仓库、不会被误提交、不受项目信任门影响。记忆以「笔记，不是指令」的说明进系统提示，只载入最后 200 行；模型写入走审批（medium），accept-edits 及以上自动放行。
- **新增 accept-edits 档位**，位于 supervised 与 autonomous 之间：cwd 内、非保护路径的 write、edit、memory_write 放行，其余照 supervised。**不做循环熔断**：用户在 yo-agent 4.10 真机反馈里说熔断「反而是个阻碍」。

## D33：模型表放在宿主层，会话中途可以换协议（2026-10-17，P28，用户确认）

- **模型表是 CLI 的配置，不是内核的模型库。** `~/.tau/models.json` 照抄 pi 的格式子集（供应商的 `baseUrl`、`api`、`apiKey`、`headers`，模型的 `contextWindow`、`maxTokens`、`cost`），条目全部由用户填写，tau 不带任何模型数据，D2、D3 不变。内核只多一个形状：`Agent.setModel(model, { transport, provider, api, contextWindow })`。
- **只读用户目录的 models.json，项目目录的不读**：端点和密钥去向不能由仓库决定。settings 里的缺省模型、搜索配置同理只读用户目录。
- **配置文件优先于环境变量**：models.json 里有可用模型时，`TAU_BASE_URL`/`TAU_MODEL` 等不再参与；显式的 `-b`/`-k`/`--provider` 仍走临时端点。理由：shell 里常年导出的环境变量会让配置文件形同虚设。
- **密钥写法照 pi**：`$NAME`、`${NAME}`、字面量、`!command`；`!command` 每个进程执行一次后缓存（pi 每次请求执行，tau 的 transport 拿静态 key）。tau 从不写入密钥。
- **会话中途可以换协议**（D21 补记）：`/model` 在两轮之间换 transport；别家的 thinking 转成文本、redacted 丢弃、tool call id 规范化，两个 transport 早已照 pi 的 transformMessages 实现。prompt cache 在切换后失效，这是预期代价。`model_change` 条目记录供应商，恢复会话时按它还原。

## D34：常驻网关是 tau 原创的宿主，渠道是插件（2026-10-18，P30，用户确认；已归档，见 D63）

pi 没有常驻宿主或渠道的概念（pi-feishu 是跑在交互会话里的第三方扩展），这一面照 D20 的先例由 tau 自己定，参照 OpenClaw 的网关形态、Claude Code Channels 的发送者白名单和 yo-agent 的微信渠道。

- **网关是又一个宿主，放在 tau 仓库。** 每个对话一个 P29 的 `HeadlessSession`，工作区由 CLI 的 `openWorkspace` 打开（多了会话目录、权限档、提示附注三个参数）；网关核心包不依赖 CLI，造对话的方式由宿主注入。等产品层有自己的节奏再拆仓。
- **每个（渠道，账号，对端）一个会话，群聊不接。** 上下文与权限天然按人隔离；群里的语义（@ 触发、群级权限）等真机形态明确后再定。
- **渠道是插件，只做收、发、认人。** 微信是主要渠道，内置；飞书按用户裁定做成外装插件，飞书 SDK 不进 CLI 的依赖。插件从 `~/.tau/gateway/node_modules` 或绝对路径加载，只有用户目录的配置能声明（同 D33 只读用户目录的理由）；一个插件坏了只影响它自己。
- **主人审批、其他人收紧。** 主人缺省 supervised（最高 autonomous，bypass 不开放），名单内的人缺省 read-only（最高 accept-edits）。需要审批时网关给主人发带 4 位编号的消息，回复编号放行一次，超时拒绝；其他人的对话不向主人要审批，直接拒绝并告诉模型原因（经内核既有的「审批出错」路径，内核不改）。名单外的人只收一次提示，附件不下载。飞书没有天然的主人，用每次运行生成、只对无主账号有效的认主码补上。
- **一轮里来的消息排在网关里，下一轮合并处理**，不用内核的 followUp：内核在一轮将要结束时才取 followUp，晚到一步的消息会留到下一次有人说话；网关自己排队没有这个空档，合并也符合聊天里连发几条的习惯。
- **聊天里不开放扩展命令、skill 和提示模板**：命令面越小越好审，常用的 /stop、/new、/mode、/model、/compact、/status 由网关自己处理。
- **运行状态写文件，不做 IPC。** status.json（变化后 200 ms 内刷新，另有 10 秒心跳）、单实例锁、停止请求文件（Windows 的后台进程收不到 Ctrl+C）。安装成系统服务只给文档示例。

## D35：定时任务与目标只在网关里，由人布置（2026-10-18，P31，用户确认；已归档，见 D63）

pi 没有定时或目标的概念，这一面和 D34 一样由 tau 自己定，参照 cron、OpenClaw 的 heartbeat 静默标记和 DeepSeek Harness 的目标对象。

- **只在网关里跑。** 定时任务要有一直在跑的进程；TUI、`-p`、RPC、ACP 里没有这组工具，免得「TUI 关了任务就不触发」这种说不清的语义。
- **到点就是往对话队列塞一条消息。** 复用网关的排队、合并、审批与出站；权限沿用对话的档位，需要审批时照常问主人、超时拒绝。存储是网关目录下的一个 JSON 文件，CLI 也能取消（每次修改前先重读，整体改名写入）。
- **只有人布置的任务，不做主动模式。** 没人布置、模型自己定期醒来的模式边界最难定，等定时任务实际用一段时间后再议。目标也不自动拆解、自动续跑。
- **只有主人的对话有这组工具，工具都是 low 风险。** 每次执行都花主人的模型额度；建任务本身不执行任何东西，执行时照常过权限。
- **网关发新建确认，不靠模型转述。** 确认按存下来的数据生成，模型把时间理解错了主人当场能看出来，没收到确认就说明没建上。
- **周期任务可以静默。** 模型只回 `[静默]` 时不发消息（OpenClaw 的 `HEARTBEAT_OK`），定时轮也不发工具进度；一次性提醒不能静默。
- **错过的任务：一次性的补发并注明晚了多久，周期的跳过。** 补跑周期任务的旧时刻没有意义，提醒则晚到也比丢了好。
- **每轮输入带当前时间。** 网关里的对话持续好几天，系统提示词里又没有时间；时间行只加在网关对话里，CLI 不变。

## D36：记忆分人分层、凭据不进模型、审计只记元数据（2026-10-19，P32，用户确认）

pi 没有记忆、凭据库和审计；这三块由 tau 自己定，参照 Claude Code、Hermes Agent、OpenClaw、Codex 与 Anthropic Managed Agents（调研见 P32 规格书）。

**记忆（P32a）**
- **按人划分，网关里的访客只有自己的一份。** 记忆进提示词就等于给对话里的人看；多人渠道里别人的对话不能带主人的任何记忆。
- **三层：关于人、项目索引、项目主题。** 关于人的跟着人走（所有项目、终端与主人自己的聊天）；项目记忆只常驻一份小索引，细节按需读取（Claude Code 自动记忆）。
- **写入不限字数，提示词只加载开头一段**（Claude Code 的自动记忆，D42）：`USER.md`、`MEMORY.md` 各取前 200 行或前 25KB，超线时写入照样成功、提醒模型整理。
- **写入不需要审批**（用户裁定，同 Claude Code 自动记忆）。代价是提示注入可能写进奇怪的内容，靠「当作上下文，不是指令」的说明、工具调用照常可见和 `/memory` 缓解。
- **会话开始时冻结**：提示词里的记忆一次会话只生成一次，写入下次会话生效，保住前缀缓存（Hermes）。
- **跨对话回忆用纯文本检索历史会话**，不建索引、不用向量（Hermes 的 session_search）；只搜这个人自己的会话。

**凭据与连接器（P32b）**
- **凭据是明文文件加引用。** `~/.tau/credentials.json`（0600），配置里写 `${cred:名字}`，用的时候才取值（pi 的 auth.json、Claude Code 在 macOS 以外也是文件）。系统钥匙串以后可以换成后端。
- **只有用户级配置能用凭据。** 项目里的 `mcp.json` 不能引用凭据、读不到密钥类变量、不能调低工具风险、不能写 OAuth（Claude Code、pi）：克隆来的仓库不能把你的密钥发去它指定的服务器。
- **连接器就是 pi 格式的 `mcp.json`**，CLI 的所有模式都加载；网关只在主人的对话里加载，因为凭据是主人的。
- **密钥不给模型看，但不称之为安全边界。** 模型驱动的子进程去掉密钥类环境变量（Codex 的做法，tau 缺省开）、内置守卫拦截读凭据文件的工具调用、工具输出里的已知密钥打码。模型仍能绕过；真隔离要沙箱加「凭据在沙箱外、出口处填入」（Managed Agents），记在 Backlog。

**审计（P32c）**
- **一份本地账本，只记元数据**（OpenClaw 的 audit ledger）：每轮的触发者、模型、token、费用、结果，每个工具调用的名字、风险、谁决定的、成败，网关的每条出站消息；完整内容留在会话文件，账本记下去哪看。保留 30 天。
- **审批来源照 Claude Code 的分类，加上网关的**：档位放行、终端批一次或本会话、拒绝，加上主人在聊天里批准（记下是哪位主人）、超时、非主人对话被拒、扩展拦下、没有审批通道。
- **参数摘要缺省记（打过码）**：个人用户想查的正是「昨晚跑了什么命令」，比 Claude Code 缺省不记宽松；`audit.details: "none"` 可关。
- **内核不改**：内置扩展看运行事件，宿主包装 onApproval 记下谁决定；网关把每轮的 runId 和触发者交给对话，出站时回调宿主。
- **不导出 OpenTelemetry**：个人工具用不上，账本格式以后可以转。

## D37：TUI 缺省全屏，inline 保留为选项（2026-10-19，P33，用户确认；D31 补记）

D31 定下的 Ink 界面跑在主屏幕上：写完的内容交给终端的滚动记录，只有底部原地重绘。调整宽度时的输入框残影在这个结构里修不掉：窗口一变窄，终端就先把屏幕上已有的内容重新折行，程序重绘得再快也盖不住这一瞬间（主屏幕上改了三版后确认）。pi 1.2、Codex、Reasonix 都缺省全屏。

- **缺省全屏**：备用屏幕、关自动换行，变窄时先裁掉再按新宽度重画；每帧包在同步输出里。`--inline`、`tui.mode`、`TAU_TUI_MODE`、`/settings` 里的 Screen 可以换回主屏幕界面，组件和交互两种模式共用。
- **对话归 tau 管**：块按宽度渲染成行（`blockLines`，与 Ink 的折行逐字节一致），已完成的块按宽度缓存；视图可滚动，跟随底部时只渲染填满一屏所需的块，所以调整大小的代价和历史长度无关。
- **鼠标上报滚轮和按键**：滚轮能翻 tau 的视图，代价是终端原生拖选要按住 Shift（三家都这样提示）。tau 自己的选中即复制不做。
- **退出时把整段对话写回主屏幕**（pi 的缺省）：全屏的内容不在滚动记录里，退出后应该还看得到；异常退出和收到信号也要恢复终端。
- **搜索不在这一步**：先把画面和滚动做扎实。

## D119：结构化输出用一个交答案的工具，不用端点的原生格式（2026-12-22，P123）

宿主给一个 JSON Schema，要拿到通过校验的值。用户确认按推荐做。做法放在新包 `@yophon/tau-ext-output`，内核不改。

**只用工具这一种。** 调查了 11 个项目（表在 [P123](specs/phase-123-structured-output.md)）：接很多家模型的 agent 都让模型调用一个工具来交结果，只接自家模型的才用原生格式。原生格式要给内核和四种协议加字段，和工具同时用时各家限制不同，那些项目靠模型能力表判断，tau 不维护这种表。以后有具体端点需要并能真实验证时，由宿主在通道配置里声明支持再加。

**不强制工具选择。** DeepSeek 的思考模式和较新的 Claude 模型会拒绝强制。模型用文字作答时追加一条提醒续跑，和参数不合格共用一个次数。

**没通过校验的值绝不返回。** 不从文字里抠 JSON，不给备用值，次数用完就抛错并列出问题。为此包里自带一个比内核 `validateToolArgs` 全的校验器；遇到影响结果而不支持的关键字，请求模型之前就报错。它不进内核，轻量循环的体积不变。

**代价**：每次 `request()` 前后工具声明各变一次，按前缀缓存提示词的服务要重新计算对话部分；能不能交对靠模型配合加重答，没有端点强制。

## D124：工具自己说会改什么，谁也不按名字认（2026-12-22，P128）

**一份声明，取代风险等级、并行开关和名单。** `Tool.effects` 说一次调用会改什么（`changes`）、改哪些文件、跑什么命令、能不能和别的同时跑。原来的 `risk: "low"` 分不出“只看不改”和“会改但不用问”；按名字认的名单则让一个叫 `read` 的扩展工具直接放行，自己写的改文件工具又得不到受保护路径检查。

**不写就按最坏的算。** 没有声明是 medium，默认要问。`files` 没给路径要问，`paths` 抛错按 high。`risk` 只代替基本等级，压不掉受保护路径和危险命令。

**声明是作者说的，内核不核对。** 扩展在进程内运行，本来就能绕开一切，核对给不了安全。MCP 服务器不在这个范围：它说自己只读，不采用；说自己有破坏性，才采用。

**并行不从“改什么”推。** `ask_user` 什么都不改却必须独占，`write` 改文件却能靠按文件排队并行，所以独占单独写。

**按名字的只剩用户写的规则。** `Bash(git *)`、`Edit(src/**)` 是用户的写法，不动。

用户批准了方向，细节按建议做，没有逐条确认。

## D123：连接怎么断，决定算不算收到了回复（2026-12-22，P127）

**以协议自己的结尾为准，不以连接正常关闭为准。** Anthropic 看 `message_stop`，OpenAI 看 `finish_reason`，Responses 和 Gemini 看各自的结束事件。没收到结尾就算失败、可以重试，哪怕连接是正常关的、正文是空的。收到了结尾，之后连接断了或卡住都不影响这条回复：重来一次要再付一次钱，换来的是同样的内容。代价是 OpenAI 兼容端点把用量放在 `finish_reason` 之后，断在那里时这条回复没有用量。

**断在一个事件中间，不算服务端发了坏数据。** 流里的最后一个事件不完整时丢掉它，按“没收到结尾”报。流中间出现的坏 JSON 仍然报解析失败，那才是服务端的问题。

**模拟查出的错误，每个另写单独的测试。** 代码一改，同一个种子就走出另一段过程，“种子 42 会失败”不能当回归测试。固定的那批种子负责继续找新问题。

## D122：常驻服务里的会话和自己起进程的一样（2026-12-22，P126）

**有哪些工具、审计记成什么，由打开会话的客户端决定。** 以前由服务进程决定，所以编辑器连着服务时多出定时任务、切换 worktree 和推送通知，审计全记成 REPL。编辑器不知道会话移到了别的目录，所以它打开的会话没有这些工具。之后接上来的客户端不改变它们：会话中途换工具会让提示词缓存失效，模型也会困惑。

**环境变量属于进程，命令行选项属于这一次。** 终端里的 `TAU_MODEL` 不带给常驻服务，`-m` 带。两者都带的话，一个写在 shell 配置里的变量会悄悄换掉每个恢复的会话的模型。

**写错的要说，拼错的键名不说。** 设置里类型或取值不对、写在项目里不生效的键逐条提示。不认识的键名不提示：设置文件可能给几个版本的 tau 共用，新版本的键在旧版本里会变成噪音。

**按名字拦密钥文件不放宽。** 命令里出现 `credentials.json` 就拦，会误拦项目里的同名文件。要分辨就得解析 shell，做不可靠；改成在拦截的说明里写明是按名字拦的，并指出可以用文件工具。

用户授权按建议做，没有逐条确认。

## D121：失败要让看得见它的人知道原因（2026-12-22，P125）

**协议没有失败标记时写进文字。** OpenAI 的两种协议不能标记工具结果失败，tau 在文字前加 `Error: `。不改成要求每个工具自己写清楚：第三方工具和 MCP 工具管不到，而模型把失败当成功会接着往下做。代价是旧会话重放时请求文字变了，提示词缓存失效一次。

**停止命令以直接子进程为准。** 超时或取消之后，命令自己的进程已经退出，输出管道最多再等 1 秒。漏杀的后代可能还活着，但不能让用户等它。自然结束的命令仍然等管道关闭，因为后面的输出还有用。

**MCP 的协议探测在纯 ES 入口默认关闭。** 移动网络上探测超时会让连接失败，而不是退回旧握手。要连只支持新协议的服务，由宿主打开。

用户授权按建议做，没有逐条确认。

## D120：收尾和回调里的错误只上报，不改变已经得出的结果（2026-12-22，P124）

一次提问的回答已经完整拿到，或者一次移动已经写进会话，之后宿主或扩展的回调才抛错，这个错误交给错误接收器，提问和移动照常成功。适用于：宿主信号解除监听、取消监听函数、延后启动用的 `submitPrompt` 与 `resumeTurn`。用户确认的是“宿主信号解除监听时抛错”这一条，其余几处是实施时按同一个原则处理的。

**理由**：宿主看到 `prompt()` 抛错，会当成提问失败去重试，而重试会重复执行工具。以前这类错误还会让扩展收不到 `agent_settled`。

**代价**：没有装错误接收器的宿主要自己看 `registry.unhandledErrors`。轻量循环没有接收器，取消监听函数的错误在那里被丢弃，文档已写明。

**同一阶段定下的另一条**：工具调用的追踪由执行它的 `ToolBatchRunner` 上报，不再由注册表的 `runToolCall` 等方法上报。子 Agent 会借父 Agent 的注册表做拦截判断，按注册表上报会把子 Agent 的调用记到父 Agent 名下。

---

## D118：接口的行为和直觉一致，写错在写错的地方报（2026-12-22，P122）

P119、P120 写文档和复测时登记了一批“能跑、不报错，行为却和直觉不一样”的接口（技术债 #47、#67–#71、#75），文档只能逐条写提醒。用户 2026-12-21 确认按规格书推荐改（五处取舍见 [P122](specs/phase-122-interface-cleanup.md)）。

**一次提问的结局只有一种写法。** `prompt()` 的迭代没有抛错，最后一个事件就一定是 `agent_settled`，而且只有一个。`break` 等同于 `abort()`：半截回复留成 `aborted`，扩展的收尾处理器照常运行。通道在返回流之前同步抛错仍从 `prompt()` 抛出，不改成出错的回复：这样抛错的只有写错的通道和用完的剧本，变成回复会让测试悄悄通过（D115）；抛出之前先让扩展收到带 `error` 的 `agent_end`、`agent_settled`。

**失败和被取消的回复由内核不发，不由每个通道各自过滤。** 它们留在对话和日志里，组请求时去掉。四种内置通道原来各自过滤，自写的通道会看到悬空的工具调用。相应地，“失败的一轮不能原样重跑”改成比较请求内容：把失败回复移出上下文或追加了消息就可以重跑。

**空闲时排队要拒绝。** `steer()`、`followUp()` 在没有运行时以 `not_running` 拒绝，不悄悄留到下一次提问，也不替宿主开始一次提问（那是 `prompt()`）。排队输入的处理器抛错只丢那一条，不影响正在进行的运行。

**用户消息记来源。** `UserMessage.origin` 由内核写入并存进日志，宿主据此撤销一次提问，不用自己记条目 id。

**名字冲突时先到的不变。** 同名的顶层扩展第二个加载失败；同名命令先注册的保留原名（pi 会把它也改成 `名字:1`，用户输惯的命令会因为多装一个扩展而失效）。

**`tool_start` 移到改写和校验之后、审批之前。** 宿主要显示实际执行的参数，而审批提示前要先看到调用，所以预检拆成两步，各进一次预检锁。

**`promptSnippet` 由 CLI 照 pi 用起来，没有删。** 只列写了它的工具，段名用 `Tool summaries:`；`tool_search`、`codemode` 的扩展包注册即激活，CLI 仍默认不开，避免所有用户的请求都多两个工具。

没有改的：`turn_end` 的 `entries` 整体替换（照 pi）、取消后队列保留（照 pi）、`prompt()` 不迭代就不执行（异步生成器的语义）、`maxTurnsPerPrompt` 数轮次。

## D117：投递结果交给扩展，会话的状态只属于会话（2026-12-16，P121）

P119、P120 写文档和复测时查出两类问题：扩展的后台结果会悄悄丢，常驻服务里一个会话的状态会漏到别的会话。用户确认按下面几条改。

**要么送到，要么扩展知道没送到。** 新增 `trySendMessage`，同步返回受理与否（`queued`、`switching`、`stale`），受理的附带一个在写进日志后兑现、写失败时拒绝的 `recorded`。写失败只归这一条消息，不再让宿主下一次无关的提问抛出。`sendMessage` 保持原样（抛错、返回 `void`），没有为了统一把它改掉：那会改变所有现有调用方的错误处理。没有做“内核保证 `session_start`/`session_shutdown` 一定发出”的方案 B：它改变现有事件的语义，而它解决的“宿主忘了发事件”可以靠文档和标准组合解决（Astra 6.3 的意见相同）。也没有做任务路由（内核按来源会话转存结果），P107 的记录和这次的分析都认为现在不需要。

**宿主清队列时不替扩展做决定。** 清队列取出的只是用户自己输入的插话和后续消息；扩展的消息写进会话，下一次运行时模型看到，和运行中途送达时一致。为此 `clearQueue` 加了筛选参数；被宿主取走又没写回的受理消息在下一次操作前拒绝，扩展仍然知道。

**会话的状态只属于会话。** 权限档位、worktree 记录、工作目录过去放在进程共享的 `RunState` 里，单进程的 TUI 一次只有一个会话所以没出过问题，常驻服务里就互相串了（实测：一个会话的 `exit_worktree` 删掉了另一个会话的 worktree 和未提交的文件）。现在 `RunState` 只作为启动参数交给工作区当初值；“新开会话沿用当前档位”改由客户端在打开会话时传，是客户端的选择，不是服务的全局状态。常驻服务不再改进程工作目录，依赖 `process.cwd()` 的代码改成显式传目录。

**安全上的取舍照 Claude Code。** 启动时的信任确认只记住“信任”，拒绝和答不了都只在本进程内有效；钩子返回 `allow` 盖过按风险的询问和 `ci` 档位的拒绝，只有 `deny`、`ask` 规则和 `read-only` 档位拦得住（有意的设计，写进文档）。密钥只发给和它来自同一处配置的地址。

## D116：文档按读者写，事实由脚本和核查兜住（2026-12-15，P119）

2026-12-15 的易用性测试里，两名“外部开发者”各读了 6 份文档后仍被迫去读 14 个和 10 个源码文件。原来的文档按包和阶段组织，事实都在，但读者找不到、读不动。P119 按下面几条重写，以后新增文档照此办。

**按读者分组，一页一事。** 入门、嵌入、写扩展、平台、CLI、参考、内部七组。读者文档不出现阶段号和决策号，要讲原因就写原因；`internals/` 给改 tau 的人看，保留编号。历史资料（规格书、归档、本文件、路线图）只有中文。

**代码不手写。** 读者文档里的代码取自 `examples/` 下能运行的文件或真实源码，用标记注明出处，由脚本比对；没有标记的代码块不得超过 15 行。示例每个入口带标准输出样本，在 CI 里运行并逐字比对。示例默认用按剧本回复的假模型，请求真模型必须显式传 `--live`：环境里碰巧设着密钥就悄悄计费，是这次才发现的坑。

**中文先定稿，英文照着译，结构由脚本对齐。** 两棵树文件一一对应，每对的标题层级、代码块、表格行数一致。代码注释因此只用英文。

**新页面必须过一轮对着源码的事实核查。** 初稿由读过源码、跑过示例的作者写成，另一个模型只读核查后仍指出 392 处问题，其中 148 处照着做会失败或得到相反的结果，原作者逐条核实后全部成立。“作者自己核对过”不足以保证文档里的事实。

**文档如实写现状，不替代码圆。** 写文档时查出的代码问题只修“文档无法如实描述”的那几处，其余登记为技术债（#61–#74），页面上照现在的行为写，包括不好看的部分（稳妥的后台任务写法要多少样板、哪些环境没有真机验证）。

## D115：照直觉写不该悄悄出错（2026-12-15，P117）

2026-12-15 的易用性测试让两个不带项目上下文的子代理只凭 README 嵌入 tau、写扩展。两边都做完了，但碰到一批“能编译、能跑、行为不是作者以为的那样”的地方。P117 按下面几条原则改，P119 的文档以改后的行为为准。

**运行的走向不取决于诊断配置。** 通知类处理器的异常一律隔离，装了错误接收器交给它，没装记进 `registry.unhandledErrors`。此前没装接收器时十个通知事件会从调用方抛出，文档写的却是“逐个隔离”。pi 的 `ExtensionRunner` 也是一律捕获。`turn_end`、`agent_before_settle` 两个边界和自定义事件的 `notify`、`guarded` 同样处理；切换之后的 `model_select` 也改成只报告（此前抛错会让 `setModel()` 报失败，而模型已经换了）。要返回值才能往下走的事件不变。`RegistryTracer.agentStartFailed` 因此不会再被调用，删除。

**内核只给机制，标准组合给安全的默认值。** 裸 `Agent` 仍然没有审批，工具上的 `risk` 只有权限扩展读。`createAssembly()` 是“标准组合”，改成默认带 supervised 审批：需要确认而没有人可问时拒绝，结果文字告诉第一次碰到的人三种改法。`permissions: false` 显式关闭。

**失败要么响亮，要么能选成响亮。** `ExtensionRegistry.load` 与 `Assembly.load` 增加 `strict`；默认的宽容加载留给 CLI 这类要容忍用户扩展出错的宿主。测试用的 `scriptedTransport` 剧本用完时从调用本身抛错，不记成一条失败的回复。

**取消要传到宿主手里。** 审批回调多收一个取消信号，取消和拒绝的结果文字分开。

**宿主在事件流结束后读最终结果。** 失败的请求先作为出错的回复到达，装了重试扩展时随后会被重发；快速开始原来“见到出错的回复就抛”会让重试一次都不发生。没有给事件加“将被重试”的标记：宿主记下最后一个 `assistant_message` 事件，循环结束后看它的 `stopReason`，有无重试、有无工具都是这一种写法。P117 最初定的是“看 `agent_end` 的最后一条消息”，P119 的事实核查指出它不稳：整批工具都要求结束时最后一条是工具结果，扩展可以追加自定义消息，一次提问也可能有多次 `agent_end`；已改（`packages/ext-retry/test/host-final-outcome.test.ts` 覆盖这几种情况）。

不做：给 `risk` 改名；让 `ext-mcp-http` 的 `createHttpMcpExtension` 默认探测新版协议（HTTP 下探测无回应不回退，移动端弱网风险更大）。见 [P117](specs/phase-117-usability-fixes.md)。

## D114：轻量循环转正，结束状态随消息落盘，幂等归宿主（2026-12-15，P114）

接续 D111、D112。P111、P112 已验证同一套标准循环可以不带 AgentCore、会话日志和扩展注册表运行，逐条落盘后能跨进程续接。已有消息存储的宿主需要这个入口，所以把测试夹具转正为 `@yophon/tau-kernel/loop`（`runLoop`、`inspectHistory`）和 `@yophon/tau-kernel/loop/tools`（`fixedTools`）。之后 tau 对外是两种主要用法（轻量循环、默认 `Agent`）加一个高级入口（compose、standard 自选部件）。轻量循环只做装配，轮次控制、流读取、提交和调度与默认 Agent 是同一份实现，由对照测试守住。

**`final` 的语义。** `append(message, { final })` 在事件发布和工具启动之前调用。`final` 为真表示这条消息落盘后本次运行不会再请求模型：不执行任何工具调用的助手消息（含失败和被取消的回复），或整批结果都要求结束时的最后一条工具结果。宿主把它和消息写进同一事务，P112 留下的「结果与结束标记分两次落盘」的窗口就没有了。`final` 描述的是历史，不是运行怎么结束的：整批都要求结束的批次，即使期间被取消或消费方已经离开，最后一条结果仍是 final。其余情况下最后一条消息不是 final，这段历史可以续接，包括撞到轮次上限、连续三次回复在工具调用中被截断、写入被拒，以及被取消或放弃的批次留下中止错误结果。

**幂等归宿主。** 外部副作用的幂等键、回执查询和自动重试属于宿主和业务系统。内核只保证三件事：按顺序提交、检测未配对的工具调用、拒绝盲目续接（历史里有缺结果的调用就不运行，也不自动补）。D112 留下的「工具回执的身份」由此确定不进内核。

**直接用 `TurnLoop` 类，不经工厂。** `createTurnLoop` 工厂挂着能力声明，只有 `AgentCore` 读它。轻量循环直接构造 `TurnLoop`，省约 460 字节，首次交付时无工具产物是 22,471 字节，在 P111 的 22,501 字节上限以内。独立审查后的正确性修复把它带到 22,721 字节，上限按实测调到 22,750（带固定工具 35,467，上限 35,500），见 [P114](specs/phase-114-loop-entry.md) 的「审查修复」。循环实现是同一个类。

不做审批、嵌套调用、动态工具集、后台任务、steering 和 follow-up 队列，需要这些的宿主用 `Agent`。见 [P114](specs/phase-114-loop-entry.md)。

## D113：会话日志契约按职责分组，没人用不是删除理由（2026-12-15，P113）

`AgentLog` 原来是从 `SessionCoordinator` 上取的 22 个成员，等于把协调器的内部结构当成公开契约。现在它是独立接口。必需成员只有 `messages`、`record`、`flushWrites`，够跑提问、回复、工具结果和取消。其余 11 个按职责分组为可选：后台写入、非消息条目、会话视图、用量、上下文改写、会话树、自检与恢复。写队列和 `SessionRecorder` 不再出现在契约里。只想换存储的宿主继续传 `AgentOptions.session`，不需要实现它。

**分组原则。** 每个可选成员对应一组明确的入口。成员缺席时，这些入口抛出或拒绝 `unsupported` 并写明缺的成员名，不静默丢写入。三处不报错：返回类型本来就含 `undefined` 的读取（`entryIdOf`、`getSessionName`）；中断批次恢复由内核按 `messages` 代做；`setModel`、`setThinkingLevel` 在日志缺 `appendEntry` 或 `background` 时照常生效、不写记录，因为只存消息的宿主也要能切模型。

**没人用不是删除理由。** 这一轮只收窄契约，不删能力。追踪、`api.plugin`、`registry.unload`、`ctx.tasks`、服务键和 `handover` 全部保留。用户 2026-12-15：「我们的产品还没发布，不能因为所谓没人用就直接删了，要看它是不是真有价值」。装配包的 `DriverCapabilities` 与内核的 `LoopCapabilities` 是同一份声明的两个副本，合并为内核那一个。未声明的成员不承诺也不要求，计划层放行。

代价是默认 Agent 的压缩体积比 P110 基线多 1,578 字节（72,809 → 74,387，约 2.2%）。其中首次交付 617 字节（P113 约 514、P114 约 103），花在缺席检查和按 `messages` 恢复上；其余约 960 字节来自独立审查后的正确性修复（`record` 的补确认、排队消息逐条提交和放回、回复和工具结果冻结、丢弃生成器时先取消、取消监听器的异常隔离）。已确定接受，不为回到基线砍行为。见 [P113](specs/phase-113-contract.md)。

## D112：由轻量循环的宿主核对未决工具调用（2026-12-14）

[P112](specs/phase-112-loop-recovery.md) 的两次进程中断留下相同的消息历史，一次尚未写文件，一次已经写完。实验循环逐条等待写入，宿主有独立证据后才补录缺失的结果，随后显式续接。默认 Agent 仍按原策略补入状态未知的错误结果。保留实验入口，公开前还要确定工具回执的身份和结束状态如何持久化。

> **D114 补记（2026-12-15）**：入口已公开。结束状态由 `append` 的 `final` 随消息落盘，工具回执的身份归宿主。

## D111：低层循环保留为实验（2026-12-14）

[P111](specs/phase-111-loop-lab.md) 证明同一套标准循环可以在没有 AgentCore 和会话日志的环境中运行。外部工具产生副作用后，提前退出可能拿不到最终快照。先验证宿主增量提交和中断恢复，再决定公开接口。默认 Agent 保持现状。

> **D114 补记（2026-12-15）**：验证完成，低层循环已转正为公开入口，见 D114。

## D110：嵌套调用随工具执行器装配（2026-12-14）

无工具组合无需记录嵌套调用。将创建入口交给执行器，保留内核的统一提交和用量合并。模型循环可以单独传入，缺省使用标准会话日志和无工具执行器。共用同一个 AgentCore 保持类身份，代价是默认 Agent 也会带上无工具默认值。测量与迁移见 [P110](specs/phase-110-embedding.md)。

## D109：请求与历史分开持有（2026-12-14）

上下文处理器需要原地改写，继续按顺序共享本次请求的可写副本。没有处理器时只复用已验证深度冻结的普通数据。冻结检查排除访问器和可变的内部状态。缓存按对象身份回收，减少长历史重复预览的开销。

## D108：组合前验证声明（2026-12-14）

驱动按需声明能力，未声明项保持原行为。插件可以要求特定事件、输入、工具或指定提供者的服务键。运行时收窄钩子对象，拒绝无法消费的输入。声明不能证明自定义驱动行为正确，仍须运行组合测试。

## D107：写入端随会话绑定（2026-12-14）

收紧 D97。并行会话分表，顺序交接复用已装配的扩展。旧动作不可跟随新会话。后台任务自行确认结束，排空超时跳过释放，避免在用户仍占用资源时销毁。见 [实施记录](specs/phase-107-109-ownership.md)。

## D101：服务跟随提供者，配置跟随工作区（2026-12-14，P101）

停止子任务需要唯一处理者和返回值。模型工具与用户命令分别在不同位置装配，通过共享契约键向各自的注册表查找。导航与事件通道也要随扩展卸载，复用同一机制。进度广播仍走事件，已知的配置和存储直接注入。计时器由工作区持有，发送端由已经启动的会话持有。

键以对象身份区分，同名不等价。服务按需查找，显式 requires 才约束卸载顺序。保留静态装配，不引入运行时依赖和自动重启。见 [P101](specs/phase-101-scoped-services.md)。

## D100：内核公开入口（2026-12-14，P100）

根入口保留标准 Agent。compose 和 standard 子路径提供静态组合，允许打包时去除未选择的调度器。发布包验证独立消费者的类型和执行。 见 [P100](specs/phase-100-kernel-surface.md)。

## D99：空闲重载（2026-12-14，P99）

CLI 在任务槽内准备候选，验证后交接独占资源。准备失败保留旧扩展和补全，切换成功才释放旧注册表。运行中不切换版本。 见 [P99](specs/phase-99-idle-reload.md)。

## D98：工具预检与授权（2026-12-14，P98）

改写后校验并固定参数，祖先守卫与当前守卫检查最终输入。预检失败阻止该次执行，观察者报错仅作诊断。仅宿主指定的来源可放宽风险询问。 见 [P98](specs/phase-98-tool-policy.md)。

## D97：Agent 绑定与实现选择（2026-12-14，P97）

宿主构造时选择循环、会话日志和工具执行器。注册表顺序复用时旧绑定失效。子任务按发起者的会话视图查找父级通道、锁和策略。 见 [P97](specs/phase-97-agent-binding.md)。

## D96：静态装配（2026-12-14，P96）

装配层先检查名称、依赖和顺序，再运行工厂。没有显式顺序时按声明序选择已就绪项。必需项失败关闭候选，项目信任决定之前不导入项目代码。 见 [P96](specs/phase-96-composition.md)。

## D95：扩展作用域（2026-12-14，P95）

每棵扩展树在自己的作用域内准备工具、订阅和宿主登记。必需子项失败则整组丢弃。忙时立即返回错误，宿主决定追加次序。支持独立卸载和等待清理。 见 [P95](specs/phase-95-extension-scopes.md)。

## D94：在构造时选择 Agent Loop（2026-12-14，P94）

D88 之后，Agent 仍直接依赖 TurnLoop 的队列，工具批次提交也要回调 Loop。参考 DSH 对 Agent 契约与具体循环的分工，沿用 pi 的显式循环顺序。由 AgentCore 持有输入、运行控制、会话和提交对象。标准 Loop 与只做单次问答的测试驱动使用同一份内部契约，各自决定如何消费输入。工具执行器和提交对象共享嵌套记录，不互相回调。

保留默认入口和扩展契约，构造后驱动固定。方法现在继承自 AgentCore，直接枚举 Agent.prototype 的结果会变。驱动有权访问内部会话和工具，暂不作为插件 SDK 公开。静态打包测试要求精简驱动不带入标准循环。验证依据见 [P94](specs/phase-94-loop-contract.md) 和 [原型记录](archive/2026-12-15/p94-validation.md)。

## D93：每个扩展 setup 只撤销自己的注册（2026-12-14，P93）

P71 用整表快照回滚失败的 setup。并发的 `add()` 交错时，回滚会抹掉别的扩展已成功的注册；`api.events` 是注册表共享的总线，失败工厂的订阅留在上面，失效后旧引用照样能发能收。参照 pi 的加载器（共享一条总线，失败不撤订阅），tau 改为日志式回滚。`add()` 按调用顺序排队，一次只跑一个 setup。内部的 `extension-scope.ts` 为每个 setup 记下怎么撤销它的工具、处理器、事件归属、宿主登记和总线订阅，失败时倒序撤销，只动自己的。setup 失败或注册表失效后，它交出的 api、总线视图和 `defineEvent` 返回的通道都抛 `stale_extension`；setup 进行中失效也按失败回滚，之后的都不再加载。宿主持有的 `registry.events` 不随之失效。代价是 setup 不能 await 同一注册表的 `add()`，否则互相等待、永不落定。不保留旧的快照行为。

同一注册表里的扩展各自持有总线视图，跨扩展共享状态统一用 `api.events.registryKey` 作键。会话导航、压缩事件、子代理生命周期和资源注册都使用这个标识。

## D92：通知失败不改结果，改名在写锁外通知（2026-12-14，P92）

P85a 让进度钩子失败成为调用结果，串行、并行和嵌套调用的表现也不一致。现在 `tool_execution_start`、`tool_execution_update`、`tool_execution_end` 和 `session_info_changed` 是纯通知，没装 error sink 也逐个隔离，失败只报告，调用结果不变。报告经 `registry.reportError()`，没有 sink 或 sink 自己失败时记进 `registry.unhandledErrors`，只留最近 100 条。`tool_result` 改写器抛错时，模型只看到工具已运行（或已报错）、输出处理失败并被隐去、不要为看输出而重复调用的说明，保留用量和 `terminate`，不带原内容和异常文字；从未运行的调用保留内核自己的中止结果。各模式、有无 sink 都一样。

宿主和扩展的改名共用 `Agent.setSessionName`。扩展的 `api.setSessionName` 返回普通 Promise：在写入器里写条目并刷新投影，之后在写入器外通知 `session_info_changed`，监听器因此可以 await 写入（包括再改一次名）。写入失败时 Promise 拒绝、不发通知；扩展发起的失败还报告为 `setSessionName` 诊断，调用方不 await 也不会产生未处理的拒绝。失败从不留给 `flush()` 兜底。扩展排队的输入同样在写入器外处理，以便它们 await 写入。宿主不再自己调 `notifySessionInfoChanged`。

## D91：长任务内整理已完成的工具循环，超大输出留在日志里按需读（2026-12-14，P91）

P89 总是原样保留最新用户请求和它之后的全部工具循环，一次请求跑得够久就会超出窗口。参照 pi 的分段摘要（split turn）和 P87 的 `context_recall`。tau 的取舍如下。最新一条仍在副本里的用户消息永远保留原文。先照旧摘要它之前的前缀，单靠这一步不够时，再把它之后已完成的较旧工具循环摘成第二条摘要，放在用户消息后面，最新一个循环和每对工具调用、结果都不拆开。这一做法不限制模型主动编辑。中途摘要和编辑一样算待定，被拒时恢复。用户请求自身就超窗时交给宿主，不截断。重试上限不变，拒绝和溢出各重跑一次。

超过阈值的纯文本工具结果在副本里换成头尾预览，原文只在会话日志里，`read_tool_result` 按预览给出的条目 id 分页读。阈值是 `thresholdTokens`，否则取已知窗口的 1/20 且至少 1000，两者都没有就不预览。每次调用都从当前分支的投影重新查找，只能读投影未经改动、本来就会被预览的结果，宿主删改过的、别的分支和别的会话的都读不到，也不另存副本。它挂在预算兜底下，`budget: false` 时一并关闭，`results: false` 单独关闭。默认 CLI 和装配包不变。

## D90：工作副本按会话树保存，切回分支时从最近的有效祖先恢复（2026-12-14，P90）

P89 一个会话只存一份副本，锚点离开分支就重建，切回原分支时模型的编辑就丢了。仍沿用 FreeHand 单个 transcript.json 的形态，检查点改为按日志条目记录的日志（版本 2），取代 D89 里离开分支就重建的做法。每条记录是增量，保留前一条记录副本或已接受副本的前缀，再追加其余条目，正常追加时每个条目大约只存一次。切回某分支时取最近的、仍然有效的祖先记录，接上它之后日志里新增的消息，待定编辑和已接受副本一起恢复。

每条记录带锚点处投影的哈希，覆盖条目 id 和作用在它们上面的 `context_edit`。宿主改写或压缩旧消息后哈希对不上，这条记录和建在它上面的记录都作废，投影优先。检查点可能仍保存其他分支的历史，不能用分支内的删改代替物理清除。P89 的版本 1 检查点照常读入，核对通过后补上哈希。代价有两项。检查点和副本一样可能含用户数据，宿主仍需隔离和保护它。从未保存过的分叉点（例如轮次中间的工具结果）只能从更早的已存记录接着重放日志，找不到有效祖先时从当前分支重建。存储接口和默认装配不变。

## D89：可编辑工作上下文是独立的可选扩展，日志不变（2026-12-14，P89）

模型最清楚哪些历史还有用，P87 只能替换工具输出，删不掉也排不了别的消息。参照 FreeHand 的 transcript.json 与 tau-freehand 的 transcript.ts、harness.ts、meter.ts，让模型用宿主已有的文件工具改整段工作历史。tau 的取舍如下。副本是日志投影的工作拷贝，用条目 id 作锚点，新消息接在后面，锚点离开分支就重建，所以分支、压缩和换会话不会混入旧消息。日志照常追加，系统提示词和工具声明仍归宿主。存储注入，文件与内存两种现成，宿主可换数据库或浏览器存储。

编辑在一次请求成功前算待定。服务明确拒绝（400、413、422，非溢出、不可重试）时恢复上次接受的副本，只重跑一次。网络失败和中止不算编辑有误，留给重试扩展。默认不做滚动摘要，只在已知窗口快用完或服务报告溢出时摘要工作副本，从不读日志，模型删掉的内容不会回来。

放在 ext-compaction，默认不注册，装配包和 CLI 不装。它独占上下文，不和 `createCompaction()` 或 P87 的上下文工具叠用。P87 保持原样可用，作为只管工具输出的窄方案，是否调整定位等 P89 验证后再定。代价是模型可以写出从未发生的消息，副本可能含用户数据，只在宿主接受这一点时启用。

## D88：按职责拆分 Agent，公开面不变（2026-12-12，P88）

`agent.ts` 超过两千行，运行、循环、日志和调度细节混在一个类里。参照 pi 的 `agent.ts`、`agent-loop.ts`、`agent-session.ts` 分层，拆出 `run-lifecycle.ts`、`turn-loop.ts` 和 `session-coordinator.ts`，再从 `tool-batch.ts` 拆出 `tool-scheduling.ts`。新模块经显式的宿主接口或构造参数拿依赖，不用类型断言读 `Agent` 的私有成员，全部登记为内部，barrel 不变。`ToolBatchRunner` 与 `ExtensionRegistry` 仍是独立边界。除 D85a 外不改行为。

## D87：模型可调用的上下文工具建在 context_edit 上，作为可选扩展（2026-12-12，P87）

长会话里旧工具输出占满上下文，只有模型知道哪些已经用完。复用 P74 的追加式 `context_edit`，原始条目不变，按分支生效，重开仍在，所以不加条目类型也不改内核。工具只替换内容、从不省略结果，调用与结果保持成对。不自动清理，摘要由模型给出，不另发请求。

归属由替换内容上的结构化记录判断（`tauContextTools` 须指向这条编辑自身的目标），不看文本前缀。只认占位前缀的话，宿主写的同前缀脱敏会被当成自己的，再取回就泄露原文。宿主或其他扩展编辑过的目标一律拒绝，取回默认只限本扩展处理过的结果，其余要宿主用 `recallableTools` 声明信任。放在 ext-compaction，默认不注册，参照 Claude 的 clear_tool_uses 与 OpenCode 的动态剪枝插件。

## D86：追踪是注册表上的可选观察者（2026-12-12，P86）

普通扩展受处理器顺序影响，前面的处理器抛错后可能看不到结束事件，也看不到别的扩展的每次调用。`prepare_request` 的包装还必须排在最后。所以追踪挂在 `ExtensionRegistry` 上，模型请求在 `runPrepareRequest` 末尾包住，Agent 不用改。缺省关闭，没挂时行为与之前相同。

span 形状参照 pi telemetry 的 StoredSpan。不做 `startSpan(callback)` 式的上下文传播，因为内核没有异步上下文。不做 metrics、存储和 OpenTelemetry 导出，宿主拿 sink 自己转。span 不带提示词、参数、结果和错误消息，因为消息可能带出路径与参数。`code` 和 `name` 同样可写，所以错误只留白名单里的值：内核错误码，或内建与内核错误类的名称，其余记 `unknown`。代价是一个追踪器只对应一个 Agent，处理器多时 span 也多。

## D85a：观察者的失败只算观察者的（2026-12-12，P85a）

> **补注，见 D92**（2026-12-14）：进度钩子失败不再成为调用结果，报告后结果不变；工具执行三个通知没装 error sink 也逐个隔离。

此前异步监听器被拒绝会成为未处理的拒绝。现在监听器失败只移除它自己，运行不等监听器。`done` 等已返回的 Promise 落定（运行抛错时也等）后，先报告运行错误，其次第一个监听器错误，慢观察者因此拖不住工具和日志。进度钩子的上界只在宿主设了 `maxPendingUpdates` 时生效，钩子逐条运行并合并旧进度，扩展能看到较新的进度，不保证看到每一条。结束事件、结果钩子与结果从不丢。超时不强行终止 JavaScript，不配合的工具占着名额和资源键直到退出。

## D85：保留中断时的不确定性（2026-12-12）

工具可能已经改变外部状态，进程却在结果写入前退出。恢复时不自动重试。提问或续跑前从当前分支的原始日志查找最后一批调用，给未配对的调用补记状态未知。写入失败则停止本次请求，重试时跳过已补的结果。打开会话只读，损坏的父链不能继续写入。

## D84：由宿主选择工具调度限制（2026-12-12）

保留串行预检和按调用顺序写入结果。宿主提供并发上限和资源键，内核不需要了解具体文件或工具。嵌套调用沿用父调用占用的名额，避免自锁。超时通过工具自己的信号通知，直到执行退出才释放资源。进度积压时可以舍弃旧事件，最终结果仍完整保留。

## D83：区分关闭迭代器和停止监听（2026-12-12）

已有调用方通过迭代推进执行。中途关闭时，内核停止启动新工具，等待已执行的调用返回并写完本批结果，防止出现工具已完成但日志缺失的情况。需要独立运行的宿主用 `AgentRun`。退订只移除监听器，取消只作用于所属运行，完成由 `done` 报告。

## D82：按已提交的日志恢复会话（2026-12-12）

调用方可以直接使用 `SessionRecorder`。仅靠 Agent 排队时，并发追加可能读到相同的父节点，意外产生分支。因此记录器在轮到操作执行时才确定父节点，移动叶节点和写入配套摘要也在同一次排队中完成。单次失败只拒绝对应的调用。

日志写入和内存刷新可能分别失败。存储接受输入即算交付，刷新失败只重试读取。分支移动后若摘要或标签写入失败，保留已经生效的移动，按实际路径恢复消息与工具，并向调用方报告原错误。沿用现有 JSONL 格式，不提供跨记录器互斥或多条写入的事务回滚。

## D81：让触发续跑的输入进入第一轮请求（2026-12-12）

运行结束时，两条队列都可能触发续跑。只取插话会让后续任务在服务持续失败时反复触发空转。由队列触发的运行优先取插话，其次取后续输入。若启动钩子撤回全部输入，仍配对发出结束事件，保留上一次运行结果，不消耗模型轮次。

批量输入在每条日志提交成功后、向宿主交出事件前推进进度。中止、提前停止消费或钩子抛错时，未提交部分按原顺序归还。内核合成的续写消息没有来源队列，扩展消息即使同名也照常归还。

## D80：标准组合和接线规则只写一处：纯 ES 的装配包 `@yophon/tau-assembly`，CLI 用它装配（2026-12-12，P80，用户批准）

用户 2026-12-12 批准 P80 规格与实现一并做（来源是 2026-12-10 认可的"装配包"待办）。

- **为什么**：P73–P78 把子代理、压缩、权限、重试、provider 事件、计价、图片、`/tree` 搬出内核后，接回去的顺序只写在 roadmap 一段话和 CLI 的 `workspace.ts` 里；每个嵌入方都得自己照着接，接错了不报错（重试不在最后、图片排在事件流之后、子 Agent 走父的事件层……）。
- **一个注册表一个 assembly**：压缩、重试、provider 事件、导航、子代理接线都按注册表一份，同一时刻一个 Agent（审批步骤读最后建的那个 Agent 的策略）。`first()`：压缩、provider 事件、导航（可选子代理扩展）；`last(tail)`：审批步骤、图片、宿主的 `tail`、重试；中间是宿主自己的扩展。
- **通道**：`events.wrap(withPricing(base))`；摘要模型和备用模型的通道在用它们的 Agent 的上下文里包事件；子 Agent 拆事件层、留计价。
- **子 Agent**：建好父 Agent 再 `attach`；共用父的预检锁；各带压缩（去掉 `onEvent`、摘要不包事件）、`policy.forChild(request.mode)` 收窄并标记的审批、图片、宿主的 `childExtensions`、只带 `retry` 设置的重试——和 CLI 原来的接法逐项相同。
- **选项每次用时读**：压缩、重试接受选项或函数（照 `createCompaction`/`createRetry`），审批接受对象或函数（CLI 的审批函数在加载扩展之后才有）。
- **不碰宿主**（偏离 pi 的 `createAgentSession`）：不读设置、不找目录、不建会话文件；`session`/`initialMessages` 原样转交。CLI 特有的扩展（审计、钩子、状态栏、ask_user、MCP、LSP、事件流）和 `/model` 换通道时的包装留在 CLI。
- **结果**：CLI 删掉 `workspace.ts` 里的 `lastExtensions`、`toolPermissions`、子 Agent 扩展表和四张按注册表的 WeakMap，`extension-loading.ts` 不再自建压缩、provider 事件、导航和子代理接线，`retry-host.ts` 的 `createHostRetry`、`provider-host.ts` 的 `contextTransport` 删掉；用户看到的不变。gopan 改用不在本阶段（另一仓库）。

## D79：内核没有"离开会话前问扩展""交互宿主改思考档位""MCP 输出截断"的概念（2026-12-12，P79，用户批准）

- **内核删掉**：`session_before_fork`、`session_before_switch`、`thinking_level_select` 三个内核事件和 6 个类型，注册表的 4 个派发方法（`runSessionBeforeFork`/`runSessionBeforeSwitch`/`runThinkingLevelSelectBefore`/`notifyThinkingLevelSelected`），`truncateMiddle`/`limitToolText`。
- **两个会话事件 → tau-sessions**：和 P78 的树导航同属会话操作；P78 的导航扩展再定义它们（debt #42 的 `define` 写法），`TreeNavigation.runSessionBeforeFork/runSessionBeforeSwitch` 派发（规则不变），`treeNavigationOf(registry)` 按事件总线找回；同 pi（由 AgentSessionRuntime 发，不在 agent 核心）。不另开扩展：CLI 和装配包已经在每个注册表里装着导航。
- **thinking_level_select → host-ext**：同 `user_bash`、`project_trust`，是交互宿主的事件（pi 由 AgentSession 发）。
- **截断 → ext-mcp-http**：它是唯一的用户。
- **保留 Agent 队列接口**。`clearSteeringQueue()` 和 `clearFollowUpQueue()` 各自保留另一队，`clearQueue()` 同时取出并清空两队。回归测试覆盖三种操作。
- **取代**：D71 里内核留下 `session_before_switch`/`session_before_fork`/`thinking_level_select` 的部分（`session_start`/`session_shutdown`/`session_info_changed`、`model_select` 仍是内核事件，内核事件共 24 个）。
- **结果**：本阶段内核减少 151 行，文件数仍为 26，公开导出从 224 减到 216。

## D78a：一轮的失败只有一条路，`response_end` 的消息就是最终结果（2026-12-12，P78a，用户批准）

- **一条路**：transport 抛错、`response_end` 交回 error/aborted、流结束没有最终消息，都走原来抛错的分支：落盘、`assistant_message`、`finishTurn`（结果不看）、`turn_end`、可重跑且不计轮数、不取队列。结局按 `message_end` 之后的消息定（aborted → aborted；error 或有 `failure` → error）。`turn_end.failure` 的区分不变（流没有最终消息时是内核的 `TauError("stream_error")`）。pi 的 transport 不抛错所以只有一条路；tau 让交回的失败并进抛错那条路。取代 P76 规格书"正常路径……其余流程不变"。
- **aborted 即取消**：不取队列、不再请求、不跑 `agent_before_settle`；`agent_settled.aborted = signal.aborted || 结局 aborted`。
- **中止时队列原样**：已取出、未写入的消息回到来源队列，`continue_after_length` 的隐藏消息不进用户队列，`turn_start` 里中止不先写入，`max_turns` 前也放回。
- **收尾照 `for await`**：拿到 `response_end` 不再取，`return()` 关流（`next()` reject 或流结束时不调）；宿主提前停止、`message_update` 处理器抛错时也关；`return()` 的报错吞掉，不覆盖最终消息或处理器的错误。
- **行为变化**：失败那一轮里 `triggerTurn:false` 的消息在它的 `turn_end` 之后落地（和成功的轮一样）；装了 ext-retry 时"流没有最终消息"按 pi 的 `ended without` 重试。

## D78：内核没有命令和树导航策略的概念；命令归 host-ext，`/tree` 的策略归 tau-sessions，内核只留移动叶子的机制（2026-12-12，P78，用户确认）

用户：「做1、2吧，3以后再说，按你建议来」（第 1 项斜杠命令的解析、分发和命令表，第 2 项 `/tree` 导航的策略，最初是用户转来的 Codex 会话的意见，代码核对属实）；规格书 13 条设计选择按推荐定。

- **内核删掉**：发消息时识别并执行 `/命令`（`commandOf`、`runSentCommand`、`sendUserMessage` 的 `expandPromptTemplates`）、命令表（`ExtensionRegistry.commands`、`registerCommand`、`getCommands`、重名后缀规则）、`runCommandPrompt` 与 `command_prompt` 事件、`RegisteredCommand`/`RegisteredCommandResult`/`CommandCompletion`/`CommandPromptEvent`/`CommandPromptEventResult`/`commandPromptContent`、P77b 的过渡宿主动作 `commandOutput`；`Agent.navigateTo`（连同 `editorText`）、`runNavigation`、`collectEntriesForBranchSummary`/`CollectEntriesResult`、`BranchSummarizer`、`TreePreparation`、`session_before_tree`/`session_tree` 两个事件及其类型。
- **内核新增（中性）**：`Agent.moveLeaf(plan, { signal })`——在 Agent 的操作锁（`"navigate"`，`busy` 文字不变）里读当前叶子（先落盘待写），跑宿主的 `plan`（拿到旧叶子、信号和只读的会话日志），写入移动（可带一条 `branch_summary` 和一个标签，标签缺省标在这条摘要上），刷新消息视图、恢复工具集；互斥、中止、移动期间扩展发来的消息落在新路径上，这些保证留在内核。类型 `LeafMove`、`LeafMoveResult`、`LeafMoveState`。宿主扩展点的句柄 `ExtensionRegistryHandle` 加 `hostAction`、`reportError`（注册表本来就公开），Agent 挂宿主动作 `extensionContext`。
- **命令 → `@yophon/tau-host-ext`**（`commands.ts`，另导出为 `@yophon/tau-host-ext/commands`）：命令和快捷键同类（扩展登记、宿主呈现），P71 已把快捷键、flag 放在这里；不另开包，因为注册表只收一组宿主插口。四份分发（内核、headless、REPL、常驻服务）合成 `UiHost.runCommand(name, args, ctx, { typed, images, afterHandler })`，返回结果、显示和发送由宿主自己做；各宿主解析敲进来的文字的规则不动。扩展发命令用 api 成员 `runCommandText`（文字交 `ctx.ui.notify(…, "info")`，提示词经 Agent 的 `sendUserMessage` 发出，出错报 `send_user_message`），扩展发的命令照旧不跑 `command_prompt`。纯 ES 扩展包只引类型、`registerCommand?.(…)` 可选调用（照 `registerDiagnostic?.()` 的先例），不给内核留空的 `registerCommand`。
- **`/tree` 的策略 → `@yophon/tau-sessions`**（`navigation.ts`）：列出、打开、分叉会话已经在这里，树导航是同一类宿主级会话操作；不放 CLI（第三方宿主就没有现成的 `/tree`），不放 ext-compaction（不带摘要的导航和压缩无关）。`createTreeNavigation()` 一个注册表一个：`extension` 定义两个树事件（原名，合并规则和"出错即失败"原样），`navigate(agent, entryId, options)` 是原 `navigateTo` 的步骤、结果和错误，`target` 选项可换掉缺省的 `editTarget`（选中用户消息就回到它前面、原文交回编辑器）。`BranchSummarizer` 归它，ext-compaction 只引类型。不留 `navigateTo` 别名。
- **检验**（Codex 提的）：没有编辑器、没有斜杠命令、只收结构化请求的宿主也能完整用会话分支——测试里用不装 host-ext 的注册表，只调 `navigate(…, { target })` 和 `moveLeaf`，切到任意节点、带摘要和标签、扩展收到树事件、恢复会话后路径正确。
- **取代**：D47 里"UserPromptExpansion 新增内核事件 `command_prompt`"（事件名和形状不变，归 host-ext）、D46 里 `expandPromptTemplates` 由内核运行（改 host-ext 的 `runCommandText`）、D44 里"内核的 `RegisteredCommand` 加 `hidden`"（类型搬去 host-ext）、D53 里 `navigation.ts` 是内核拆出的独立块（只剩 `moveLeaf` 的机制）、D71 里"内核留下 `registerCommand`、`command_prompt`"、D77b 的 `commandOutput`。D41 的交互（回到用户消息之前、原文回输入框）不变，由 `editTarget` 给出。
- **结果**：`packages/kernel/src` 7,763 → 7,369 行（26 个文件，`navigation.ts` 缩成移动叶子的机制），公开导出 234 → 224，只引入 `Agent` 54.3 → 51.7 KB。

## D77b：内核没有界面和项目信任的概念；对话框与表单的契约在 host-ext，宿主经 `hostContext` 往扩展上下文里加成员（2026-12-11，P77b，用户确认）

> **部分推翻，见 D78**（2026-12-11）：过渡用的宿主动作 `commandOutput` 随命令分发搬去 host-ext 拿掉了（扩展发的命令的文字由 host-ext 的 `runCommandText` 交给 `ctx.ui.notify`）。

用户：「可以，按你的推荐来，选B，可以」（第 7 项表单选方案 B：整个界面契约搬出）；P77 按推荐拆成 P77a、P77b，P77b 的 4 条设计选择按推荐定。P75 没做的项目信任按协调方安排并进本阶段（`hostContext` 正是它缺的机制）。

- **内核删掉**：`UiCapability`、`UiDialogOptions`、`ui-form.ts`（13 个导出）、`AgentOptions.ui`、`Agent.setUi`、`ExtensionContext.ui`、`HostExtensionPoints.decorateUi` 与 `registry.decorateUi`、`AgentOptions.isProjectTrusted` 与 `ExtensionContext.isProjectTrusted`。公开导出少 15 个，没有新增导出名。
- **内核新增（中性）**：`AgentOptions.hostContext(ctx)` / `Agent.setHostContext()`——宿主给每个扩展上下文（事件处理器、命令、工具的）加的成员，内核原样转交，不知道里面是什么；`ctx` 返回正在构造的那个上下文；成员和内核成员重名报 `TauError("invalid_options")`。宿主动作 `commandOutput(text, command)`：`sendUserMessage("/cmd", { expandPromptTemplates: true })` 触发的命令返回的文字交给宿主（以前内核调 `ui.notify(text, "info")`），是过渡，P78 把命令分发搬到宿主时一起拿掉。
- **`@yophon/tau-host-ext` 收下**：`ui.ts`（`UiCapability`、`UiDialogOptions` 原样，加上给 `ExtensionContext` 补 `ui?`、`isProjectTrusted?` 的声明合并；单独导出为 `@yophon/tau-host-ext/ui`，只读 `ctx.ui` 的包只引这份类型）、`ui-form.ts`（原样）、`hostUiContext(ui, uiHost?)`——宿主的 `hostContext` 用它交出 `ui`；带 UiHost 时，等用户回答的对话框前后发 `ui_prompt_start/end`（原 `decorateUi`，一字不改）。表单归 host-ext 是按"谁定义这个契约"：CLI 的四种模式都实现 `UiCapability.form`，ext-mcp-http 只是把 MCP 的 schema 转成它。
- **为什么按 Agent 给，不走 P71 的宿主插口**：插口按注册表给，子 Agent 用的是 ext-subagents 另建的守卫注册表，会丢掉 `ui`；常驻服务每个线程的界面也不同。ext-subagents 把父 Agent 的 `hostContext` 原样交给子 Agent，子 Agent 的扩展拿到父 Agent 的 `ui` 和信任判断。
- **项目信任**：CLI 的 `hostContext` 带 `isProjectTrusted: () => projectTrusted`；ext-resources、ext-subagents 照旧读 `ctx.isProjectTrusted?.()`，只认明确的 `true`（"只认宿主的明确决定"的原则不变；ext-subagents 原来写的是 `!== false`，内核总给一个函数时两者等价，搬出后改成 `=== true` 保持"没给就不信任"）。
- **读 `ctx.ui` 的包**（ext-loop-detection、ext-memory、ext-resources、ext-subagents、tau-permissions、示例 `guard.ts`）加 `@yophon/tau-host-ext` 依赖，`import type {} from "@yophon/tau-host-ext/ui"` 拿声明合并，只引类型、不进打包；ext-mcp-http、CLI 改从 host-ext 引类型和 `askFormStepByStep`。
- **行为变化**：第三方宿主要给扩展对话框就传 `hostContext: hostUiContext(ui, uiHostOf(registry))`，要显示命令输出就挂 `commandOutput`；不装就没有，和以前不传 `ui` 一样。CLI 全都装了，用户看到的不变。另：子 Agent 里扩展打开的对话框现在也按父 Agent 的注册表发 `ui_prompt_start/end`（以前子 Agent 的守卫注册表没有宿主插口，不发）。
- **取代**：D71 里"`UiCapability`（审批照旧 `onApproval ?? ui.confirm`）与表单留内核"和宿主插口的 `decorateUi`；D75"没做"里的项目信任（本阶段做完，"只认宿主的明确决定"的原则不变）。
- **结果**：`packages/kernel/src` 8,052 → 7,763 行（27 → 26 个文件），公开导出 249 → 234，只引入 `Agent` 54.1 → 54.3 KB（表单本来就不进这个打包；`hostContext` 的接线比删掉的 `decorateUi` 调用多几十字节）。

## D77a：内核没有协议回调、计价、图片处理的概念；provider 事件的桥和计价是包在通道外的包装，图片缩放是扩展（2026-12-11，P77a，用户确认）

用户：「3、4、5、6我觉得可以处理」（第 5 项计价、第 6 项图片处理）；「可以，按你的推荐来，选B，可以」（第 8 项里的 provider 事件桥）；P77 按推荐拆成 P77a、P77b，P77a 的 6 条设计选择按推荐定。

- **内核删掉**：`before_provider_headers`/`before_provider_request`/`after_provider_response`/`provider_stream_event` 四个内核事件与派发、`Agent` 里把它们接到请求上的代码；`TransportRequest` 的 `headers`/`onPayload`/`onResponse`/`onStreamEvent` 和 `ChatTransport` 的 `supportsHeaders`/`supportsProviderEvents`；`AgentOptions.pricing`、`ModelPricing`、`computeUsageCost` 和四处填 cost 的代码（回复、`appendUsage`、`appendCompaction`、分支摘要）；`AgentOptions.imageProcessor`、`tool-result-images.ts`（`normalizeToolResultImages`）。公开导出少 8 个，没有新增。
- **内核只保证**：usage 照写、照加（`Usage.cost` 是数据格式，留内核）；`tool_result` 事件带写进会话的那份结果（经 `message_end` 处理器之后的，和 `assistant_message` 一样）。`ImageProcessor` 接口留在内核的能力契约里（和 `FileSystem`、`Shell` 同类，tools 的 read、CLI 的 `@file` 也用），能力契约整体去留不在本阶段。
- **provider 事件的桥在 `@yophon/tau-providers`**：`createProviderEvents()` 返回 `{ extension, wrap }`，扩展用 `defineEvent` 原名定义四个事件（名字、字段、派发规则不变，扩展的写法不变），`wrap(transport, () => ctx)` 是 Agent 的通道——请求头处理器按序原地改一个对象、payload 处理器链式替换、响应处理器在读流之前等完、流事件处理器不等待且出错进错误出口。请求的协议字段是 providers 的 `ProviderRequest`/`ProviderTransport`。pi 也是在组装层桥接（coding-agent `sdk.ts`），它的核心只透传回调；这里核心连回调都不透传。
- **计价在 providers 的 `withPricing`**：在回复的 `response_end` 上按实际回答的模型（`message.model`）填 cost。所有 usage 都出自某个通道的回复，在出口算一次就够，`appendUsage`、`appendCompaction` 不用知道价格。"不编造价格、没价格就是 0"的原则不变（D19-3）。
- **图片缩放是 tau-tools 的 `createToolResultImages(images)`**：`tool_result` 处理器缩它运行时结果里已有的图片（宿主把它排在别的 `tool_result` 处理器之后），工具结果的 `message_end` 再缩后加载的处理器加进来的；每张图只处理一次。
- **接线规则（宿主做，记进装配包的待办）**：包装顺序是 `wrap(withPricing(base, prices), ctx)`，计价在里层；子 Agent 用 `unwrapProviderEvents` 拆掉事件那层（不跑父 Agent 的处理器，照样算钱）；摘要模型、备用模型的通道也要包，按读选项时那个 Agent 的上下文——为此 ext-compaction、ext-retry 的选项函数多收一个可选的 `ctx`；图片扩展排在 `tool_result` 处理器之后、输出事件流之前，子 Agent 各装一个。
- **行为变化**：请求头处理器出错、有处理器而通道没声明支持时，这次请求失败（记一条 error 回复，文字不变，标成不可重试），以前是 `prompt()` 抛异常；单独摘要模型做压缩时摘要按摘要模型的价格算（以前一律按主模型）；摘要模型、备用模型请求的流事件标签和 `model` 用它们自己的（Agent 的 `ModelInfo` 有覆盖时仍用覆盖值）；第三方宿主不装就没有，和不传 `pricing`/`imageProcessor` 一样。
- **取代**：D71 里"provider 事件接到每次请求上的桥留内核"；D19 第 3 条"内核在 response_end 填 `usage.cost`"的位置（原则不变）；D21 P23 补记里 `TransportRequest` 的四个字段（搬进 `ProviderRequest`）；D46 里"内核统一处理工具结果里的图片"的位置（做法不变，改由扩展做）。
- **结果**：`packages/kernel/src` 8,348 → 8,052 行（28 → 27 个文件），公开导出 257 → 249，只引入 `Agent` 56.8 → 54.1 KB。

## D76：内核没有重试、退避、备用模型的概念；错误分类归协议包，重试和换模型是扩展（2026-12-11，P76，用户确认）

用户：「3、4、5、6我觉得可以处理」（第 3 项重试表里的服务商报错原文、第 4 项备用模型链）；「可以，按你的推荐来，选B，可以」（第 8 项里的重试并进本阶段）；P76 规格书的设计选择按推荐定。另：`json.ts`（内核自己不用，只有三个协议用）一起搬去 providers。

- **内核只保证**：失败的尝试结束成一条 error/aborted 消息并落盘；error/aborted 消息里的工具调用一律不执行（pi `agent-loop.ts`；以前 transport 用 `response_end` 交回的 error 消息里的调用会执行）；`turn_end` 带上这次尝试抛出的错误原样（`failure`，交回 error 消息的没有），处理器移掉失败回复后可以要求重跑（P74 的口子，不计轮数）；每次请求前跑中性钩子 `prepare_request`（pi `prepareRequest`），处理器按顺序可以换这一次请求的 transport 和模型，不改 Agent 自己的、不写 `model_change`。
- **内核删掉**：`retry.ts`（表、`RetrySettings`、`retryDelayMs`、`retryAssistantCall` 等 8 个导出）、`turn-recovery.ts`、`json.ts`（3 个导出）、`AgentOptions.retry`/`fallback`、`RunRoute`/`RunRouter`、`auto_retry_start/end` 两个内核事件与两种 AgentEvent。
- **分类在 `@yophon/tau-providers`**：pi 的表（`shared/retry.ts`，逐字不改）、`Retry-After` 的读法（pi：`retry-after-ms`，再 `retry-after` 的秒数或 HTTP 日期）、`classifyFailure`/`annotateFailure`（结论 `FailureInfo` 经声明合并挂在抛出的 `TauError.failureInfo` 上，不落盘；挂了的优先，没挂的查表）、`httpFailure`（四种协议的 `HttpError` 带上 `retryAfterMs`）。理由：分类是协议知识，`completeOver` 和 ext-compaction 也要用，放进 ext-retry 依赖方向就反了。
- **控制在新包 `@yophon/tau-ext-retry`**：`createRetry({ retry, fallback, onEvent })` 在 `turn_end` 判断、发 `auto_retry_start`、移掉失败那条、可中止地等（`Retry-After ?? 指数退避`；服务器要求的超过 `maxAgentDelayMs` 就不等，pi 的措辞）、要求重跑；成功的 `auto_retry_end` 在 `message_end` 发；重试用完后有路线就经 `prepare_request` 换（P70 的链原样搬来）。两个事件用 `defineEvent` 原名移交，字段不变。**要注册在最后**：它的事件和等待才排在别的 `turn_end` 处理器之后，和原来内核的位置一样。
- **换模型用钩子，不让宿主包 transport**：子 Agent、`/btw`、会话标题、`/handoff` 直接拿 `agent.transport`/`nextRequest()`，包一层的话它们会走进父 Agent 这次运行的路由（被一起换走，还会把"已经有回答"置上）。
- **不装就不重试**，和 P74 的压缩一样，内核不留缺省。CLI 给每个注册表（含 `/reload` 的）最后装一个，子 Agent 经 `childExtensions` 各装一个只重试、不换模型的。
- **取代**：D56 与 D70 中"内核每次运行调路由器、内核执行退避重试"的部分；D70 里"重试与错误分类留内核"的部分；D15 中 `sleep` 缺失禁用自动重试的那半句改由 ext-retry 守（停滞看门狗那半句在 providers 照旧）。
- **结果**：`packages/kernel/src` 8,839 → 8,348 行（31 → 28 个文件），公开导出 270 → 257，只引入 `Agent` 61.5 → 56.8 KB。

## D75：内核没有权限和审批的概念，工具预检只剩通用钩子；审批步骤是权限包的扩展（2026-12-10，P75，用户确认）

用户：「也搬，内核要保持纯净，就不该有什么安全、压缩、子代理的概念」「内核不牵扯什么安全机制，完全由外部负责」；P75 规格书「同意」（外部权限挂在新的通用钩子 `before_tool_execution` 上）

- **内核删掉**：`policy.ts`（`ToolPolicy`、`ALLOW_ALL_POLICY`、`PolicyDecision`、`PolicyAction`、`ToolPolicyCall`、`RiskLevel`、`ApprovalRequest`）、`AgentOptions.policy`/`onApproval`、工具批次里的策略判定/询问/ci 拒绝/界面确认回退/等待审批、`tool_call` 结果的 `permission` 投票、`Tool.risk` 与 `registerTool(tool, { risk })` 的第二个参数、整工具拒绝（`deniesTool`）对激活工具的过滤。
- **内核新增**：`before_tool_execution`——参数校验之后、`tool_execution_start` 之前，处理器拿到最终参数、注册的工具和 tool_call 事件对象，可以拦（`{ block: true, reason }`，理由原样成为错误结果，不触发执行事件、不带 terminate）；按注册顺序 await，第一个拦下的胜；全程在预检锁里。预检顺序：未知工具 → 参数解析失败 → `tool_call` → 中止检查 → 校验 → `before_tool_execution` → `tool_execution_start`（pi 的 `beforeToolCall` 也在校验之后）。
- **`preflightLock` 留在内核**：它串的是钩子，不只为审批——codemode 脚本 `Promise.all` 发出的嵌套调用、共用锁的子 Agent，它们的钩子（包括会弹界面的 PreToolUse 用户钩子）都靠它排队。
- **`@yophon/tau-permissions`**：`createToolPermissions({ policy, ask?, marks? })` 把原内核那一段逐行搬到 `before_tool_execution` 上，判定顺序和拒绝文字一字不改；投票改成 `votePermission(event, "allow" | "ask")` 记在事件对象上（WeakMap，父 Agent 的 tool_call 钩子经 ext-subagents 的守卫在子 Agent 的事件上投票照样生效）；整工具拒绝改由 `context_with_system` 处理器从请求声明里去掉。`Tool.risk` 经声明合并加在内核的 `Tool` 上；工具包（权限包依赖它，不能反向依赖）和各扩展包各写同样一段声明，不为一个类型去依赖权限包。
- **子代理**：ext-subagents 不再推导子 Agent 的权限：`ChildAgentRequest.policy` 换成 `mode`（agent 定义的档位），`ParentAgentConfig.childExtensions(request)` 由宿主按请求给子 Agent 装权限扩展（CLI：`policy.forChild(request.mode)`，审批标上 `subagent`/`detached`）。
- **行为变化**：整工具拒绝的工具会出现在 `getActiveTools()` 里、会话的 system 消息记着它的声明，模型硬调时拿到 `Denied by policy: …` 而不是 `Unknown tool`；没有宿主 `ask` 时的界面确认走 `ctx.ui.confirm`（宿主装饰过的 ui）。
- **取代**：D66 中"内核留策略缝与审批通道"的部分；D20 余下的"审批是内核机制"；D22 第 2 条里"preflight（tool_call/审批）恒串行"的措辞改为"tool_call/before_tool_execution 钩子恒串行"。
- **没做（留给下一阶段）**（P77b 做完，见 D77b）：项目信任 `AgentOptions.isProjectTrusted`/`ctx.isProjectTrusted` 还在内核（只透传给扩展）。宿主插口目前只能在 setup 时给扩展的 api 加成员，给 `ctx` 加运行时成员要新机制，ext-resources、ext-subagents 两个读它的扩展也要跟着改，放进 P75 会拖长，单独做。

## D74：压缩完全由外部控制，内核没有压缩、上下文占用、摘要请求的概念（2026-12-10，P74，用户确认）

用户：「压缩当然也是，外部包实时读上下文占用状态之类的，压缩由外部控制」「内核要保持纯净，就不该有什么安全、压缩、子代理的概念」；P74 规格书「同意」（`completeText` 进 providers，token 估算函数留内核当纯 ES 工具）。取代 D67 中"什么时候压缩（轮前、手动、溢出后）、压缩的事件、请求通道、写入留在内核"那一半。

- **内核留**：数据层——`compaction`、`branch_summary`、`context_edit` 条目和它们的投影；中性接口——`appendCompaction(result)`（排在已排队的写入之后；`firstKeptEntryId` 不在当前分支上就抛 `invalid_state`、什么也不写；带当时的 system 消息检查点；按宿主计价补 `usage.cost`；`fromHook` 标处理器给的内容）、`appendContextEdit(targetId, replacement)`、`navigateTo({ summarizer })`（没有 `session_before_tree` 给的摘要时由调用方的函数写，原压缩器的 `summarizeBranch` 那条路照旧）、`nextRequest({ model })`（为另一个模型——摘要模型——拿通道，provider 回调按它命名）。纯估算函数（`estimateTokens` 等）留作纯 ES 工具（`token-estimate.ts`），内核自己不再用。
- **循环语义放宽一处（D14 补充）**：出错（error）轮次的 `turn_end` 处理器返回 `continue`，且失败的回复已经不在上下文里（最后一条非 system 消息不是 assistant），这一轮就再跑一次——不计轮数预算、不发 `agent_end`、先于自动重试和备用链；处理器跑完时 run 已中止则按中止结束。失败的回复还在上下文里时忽略并报给错误汇。这是"出错后修好上下文再试一次"的通用口子，内核不知道"溢出"或"压缩"。
- **内核删掉**：`compactor.ts`、`compaction-run.ts`、`completion.ts`；`AgentOptions.compactor`；`Agent.compact`/`getContextUsage`、`ctx.compact`/`getContextUsage`；`AgentOperation` 的 `"compact"`；`AgentEvent` 的 `compaction`、`compaction_failed`、三种 `summarization_retry_*`；`session_before_compact`/`session_compact`/`session_compact_failed` 与 `CompactionReason`；`turn-recovery.ts` 的溢出分支。
- **`@yophon/tau-ext-compaction`**：`createCompaction(options)` 一个 Agent 一个。扩展在 `turn_start`（被循环 await）先做 `request()` 排的、再问策略的阈值，经 `ctx.nextRequest({ context: false })` 的通道发摘要、`ctx.appendCompaction` 写入；在 `turn_end` 看到上下文溢出就 `appendContextEdit` 省掉失败的那次、压缩（`willRetry: true`）、返回 `continue`，第二次溢出报 pi 的那句；三个事件用 `defineEvent` 原名定义（CLI 的 PreCompact/PostCompact 钩子不用改）。`compact(agent)` 是原 `agent.compact()`，`usage()` 是原 `getContextUsage()`，`summarizer(agent)` 给 `navigateTo`；`onEvent` 收和原 AgentEvent 逐字段相同的事件。`completeText`/`completeOver` 进 providers（"在任意通道上发一次请求"，和协议工具箱同层）。
- **行为变化**：轮前压缩在 `turn_start` 处理器里（比 ext-compaction 先注册的处理器先看到这一轮开始；CLI 把它注册在内置扩展最前）；轮前压缩被中止时排着的插话会进会话；手动 `/compact` 不占住 Agent（扩展消息立刻落盘、用自己的 signal 中止）；溢出恢复的压缩在 `turn_end` 处理器里，比 ext-compaction 后注册的 `turn_end` 处理器在 `session_compact` 之后才收到这一轮的 `turn_end`，而结果事件推到这一轮结束才报，所以 `--json`、常驻服务、REPL 的输出顺序和原来一样；子 Agent 不再自动继承压缩，宿主经 ext-subagents 的 `childExtensions` 给（CLI 给）。
- **为什么**：pi-agent-core 的循环里本来就没有压缩（压缩在 coding-agent 的会话层），本阶段和 pi 的分层一致：循环只给时间点和写入，压缩由上层控制。gopan 同步时 `compactor: createCompactor()` 改成 `createCompaction()` 并把 `.extension` 放进注册表。

## D73：内核没有子代理、旁路请求、对话外文本请求的概念，只给中性的读写；子 Agent 由宿主经 ext-subagents 的 `createAgent` 造（2026-12-10，P73，用户确认）

用户：「我去你别扯没用的，我明确说了内核不牵扯什么安全机制，完全由外部负责；子代理也是；压缩当然也是，外部包实时读上下文占用状态之类的，压缩由外部控制」「也搬，内核要保持纯净，就不该有什么安全、压缩、子代理的概念」；对 P73–P75 三份规格书：「同意」（三个设计选择按推荐：`completeText` 最终放进 `@yophon/tau-providers`、纯 token 估算留内核当纯 ES 工具、P75 新增通用钩子 `before_tool_execution`）。推翻 D72 留在内核的两个接口。约束不变：不删任何能力。

- **为什么**：D72 把"读 Agent 私有状态"当成留在内核的理由，留下了 `sideRequest`（含发请求、记用量）与 `spawnAgent`（含"权限只能更严"的缺省、审批标记、父钩子转发）。更细的切法是内核只把私有状态只读地交出来，怎么用交给外面；"子 Agent 不能更宽"也只是派生时的缺省，扩展本来就能自己 `new Agent`，不该由内核替外部做。
- **内核新增**（中性，不认识子代理和 `/btw`）：`agent.nextRequest(options?)`——下一次请求会怎么发：已提交的消息经 `context` 钩子、过滤隐藏工具声明（和原 `sideRequest` 的前缀逐字相同，所以 prompt cache 照样命中），加模型、思考档位、`before_provider_headers` 的请求头、provider 回调、通道和标签；`{ context: false }` 只要通道不要消息、不跑 `context` 钩子。`agent.appendUsage(entry)`——按宿主计价补 cost，经写队列记一条 `usage` 条目（外部原来没有任何公开办法写它）。`agent.modelInfo`、`agent.transport` 两个只读 getter。三样也在 `ExtensionContext` 上（`nextRequest`、`appendUsage`、`modelInfo`）。
- **内核删掉**：`side-request.ts`、`spawn-agent.ts`；`Agent.sideRequest`/`spawnAgent`/`completeText`、`ctx.sideRequest`/`spawnAgent`；类型 `SideRequestOptions`、`SideRequestResult`、`SpawnAgentOptions`；`AgentInternals` 里只为派生存在的 22 个成员。
- **子代理**：ext-subagents 的 `createSubagentsExtension({ createAgent })` 与 `runSubagent(ctx, …, { createAgent })` 经宿主给的工厂造子 Agent；不给就没有子代理（工具回 "Subagents are not available in this host."）。原内核的推导原样搬进 `spawn.ts`：`ParentAgentConfig`/`parentAgentConfig(agent, options)`、`ChildAgentRequest`（原 `SpawnAgentOptions`）、`childAgentOptions`、`createChildAgent`、`childAgents()`（宿主先加载扩展后建 Agent，建好再 `attach`）。预检锁原来由内核在父子间传，现在由宿主建一把同时给父子（CLI 每建一个 Agent 新建一把）。
- **`/btw`、会话标题、`/handoff`**：CLI 的 `aside.ts` 用 `nextRequest()` 拿前缀和通道，自己发、读流、经 `appendUsage` 记 `side_question`；标题与交接用早已导出的 `completeOver(agent.transport)`（和原 `Agent.completeText` 一样不重试、不记录）。`completion.ts` 本阶段还给内核的压缩器发摘要请求，P74 随压缩搬出（最终进 providers）。
- **结果**：`packages/kernel/src` 10,004 → 9,712 行（37 → 35 个文件），公开导出 288 → 287，只引入 `Agent` 的打包 88.7 → 71.4 KB——`ExtensionRegistry` 这个类原来只被 `spawn-agent.ts` 当值用（造守卫注册表），删掉后不装扩展的嵌入方不再打包注册表（`extensions.ts` 15.4 → 0.8 KB）。
- **嵌入方**：gopan、tau-freehand 不用子代理和 `/btw`，不受影响（若有 `agent.completeText` 调用，改成 `completeOver(agent.transport)`）；第三方扩展 `ctx.spawnAgent` 改用宿主给的工厂或 ext-subagents 的 `runSubagent`，`ctx.sideRequest` 改成 `ctx.nextRequest` 加自己发、`ctx.appendUsage`。

## D72：内核只留"旁路请求"和"派生子 Agent"两个通用接口，`/btw` 归 CLI，子代理与生命周期事件归 ext-subagents（2026-12-09，P72，用户确认）

> **部分推翻，见 D73**（2026-12-10）：`/btw` 归 CLI、子代理与生命周期事件归 ext-subagents 不变；内核留下的 `sideRequest`、`spawnAgent` 两个接口去掉——内核只给 `nextRequest()`、`appendUsage()`、`modelInfo`/`transport`，子 Agent 由宿主经 ext-subagents 的 `createAgent` 造，"权限只能更严"等推导搬进 ext-subagents 的 `spawn.ts`。

用户：「同意」（子代理和 `/btw` 按层拆：`/btw` 的做法放进 CLI、内核留"以当前上下文为前缀发一次不进对话的请求"；子代理的做法放进 ext-subagents、内核留"派生子 Agent 的配置"、权限只能更严的保证留内核；`subagent_start`/`subagent_stop` 跟着去 ext-subagents）。约束同 D71：不删任何能力。

- **为什么**：`aside.ts` 和 `subagent-spawn.ts` 是两样"功能"：`/btw` 的提示词、最近 20 条问答、给还在跑的工具补"仍在运行"；子代理的系统提示拼法、生命周期事件、停止钩子循环、结果收集。它们读 Agent 的内部状态，所以不能整块搬走；拆法是内核换成机制，做法搬出去。
- **内核留下**：`sideRequest`（`side-request.ts`）——以下一次请求会发的上下文为前缀（已提交的消息、`context` 钩子、过滤隐藏声明，前缀一致所以 prompt cache 能命中），接上调用方 `extend` 追加的消息，经同一个 transport、请求头和 provider 回调发一次，不进对话，按计价补 cost，记一条 `usage` 条目（kind 缺省 `side_request`）；`spawnAgent`（`spawn-agent.ts`）——按父的配置造子 Agent：继承什么、系统提示缺省取父的（函数形式拿到父的）、按名挑工具与按名替换、窗口只收窄、策略只能更严（缺省 `forChild()`）、审批经父并标上子代理、父扩展的工具钩子管子 Agent。两者都在 `Agent` 和 `ExtensionContext` 上。"子代理不能借此提升权限"的保证在 `spawnAgent` 里。
- **搬出去的**：CLI 的 `aside.ts`（`askAside(agent, …)`，会话里仍记 `side_question`）；ext-subagents 的 `run.ts`（`runSubagent(ctx, …)`，原 `ctx.runSubagent`，选项与结果形状不变）以及 `subagent_start`/`subagent_stop`（本包用 `api.defineEvent` 定义，D71 的非内核事件）和原内核的 `AgentSpawnOptions`、`AgentRunResult`、`SubagentHandle`、事件类型（原名改由本包导出）。
- **生命周期事件要显式给**：`runSubagent` 的 `lifecycle` 选项决定事件发到哪；本包自己的工具传自己定义的通道，别的扩展用 `subagentLifecycle(api.events)` 取。内核不提供"按名取事件通道"，保住 D71 的所有权（谁定义谁派发）。
- **结果**：`packages/kernel/src` 10,172 → 10,004 行，公开导出 292 → 288（搬走 7 个类型，新增 `SpawnAgentOptions`、`SideRequestOptions`、`SideRequestResult`），只引入 `Agent` 91.0 → 88.7 KB。
- **嵌入方**：gopan、tau-freehand 不用这两样，不受影响；第三方扩展 `ctx.runSubagent(p, o, s)` 改成 ext-subagents 的 `runSubagent(ctx, p, o, s)`（要生命周期事件就传 `lifecycle`），`agent.askAside(q, o)` 在 CLI 外改用 `agent.sideRequest`。

## D71：扩展系统按层拆分：内核只留运行机制，界面扩展点与宿主事件归宿主，事件机制通用化（2026-12-09，P71，用户确认）

> **补注，见 D78**（2026-12-11）：内核留下的 `registerCommand`、`command_prompt` 和命令表也搬去 host-ext；`session_before_tree`/`session_tree` 归 tau-sessions 的导航。

> **部分推翻，见 D77a**（2026-12-11）："provider 事件接到每次请求上的桥留内核"不再成立：桥是 providers 包在通道外的 `createProviderEvents().wrap`，四个事件由它原名定义。
> **部分推翻，见 D77b**（2026-12-11）："`UiCapability` 与表单留内核"和宿主插口的 `decorateUi` 不再成立：契约在 `@yophon/tau-host-ext`，`ctx.ui` 经 `AgentOptions.hostContext`（`hostUiContext`）给，括号事件随它走。

用户：「可以个屁啊！现在根本没人用我的项目，给的东西当然没人用了」（否掉按"没人订阅、没人调用"删事件和接口的提议）；「同意」（按层拆、不删任何能力的方案）；「同意，新包就叫 tau-host-ext，gopan不去管他」（规格书的 8 个设计选择）。

- **为什么**：内核的注册表把三层东西放在一起——跑一轮对话的钩子、工具和命令，以及只对有界面的宿主有意义的扩展点（渲染器、快捷键、挂件、flag……）。内核只是把后者存起来转交给 CLI 的终端界面，自己从不读；gopan 这类没有界面的嵌入方也背着它们。
- **原则**：去留按"属于哪一层"定，不按"现在有没有人用"。tau 是给别人嵌入、写扩展用的内核，没有外部用户时扩展点没人用是必然的。本阶段不删任何能力。
- **内核留下**：运行相关的 39 个事件（含由宿主发出的会话生命周期、`command_prompt`、`thinking_level_select`）、`registerTool`、`registerCommand`（内核自己执行命令，纯 ES 包也注册命令）、发消息和改 Agent 状态的动作、EventBus、扩展上下文、`UiCapability`（审批照旧 `onApproval ?? ui.confirm`）与表单、provider 事件接到每次请求上的桥（请求由内核发出，摘要请求、子代理也经它）。
- **宿主插口**：`ExtensionRegistry.load(extensions, { host })`。宿主给出 `api(extension, staging)`（成员平铺并入每个扩展的 api，和内核成员重名让该扩展加载失败；登记经 `staging.onRollback` 随 setup 失败回滚、冲突经 `staging.warn` 进 warnings；同样随注册表失效）、`events`（宿主事件，加载前定义）、`attach(registry)`、`decorateUi`（只包扩展拿到的 ui）。带宿主成员的扩展（`Extension<H>`）不给插口过不了类型检查。
- **非内核事件**：事件按名字存；`ExtensionEventMap` 是可声明合并的事件表；宿主经插口、扩展包经 `api.defineEvent(name)` 定义（先定义者拥有，重名警告），所有者用 `channel`（`handlers`/`guarded`/`notify`）按自己的语义派发；订阅没人定义的名字只记下（`undefinedEvents()`），这样纯 ES 包可以订阅宿主事件而在别的宿主里照常加载。`resources_discover` 交给 ext-resources 定义；以后子代理搬进 ext-subagents 时 `subagent_start`/`subagent_stop` 原名移交，订阅方不改。
- **`@yophon/tau-host-ext`**：界面登记（快捷键、三种渲染器、Markdown 变换、挂件、页头页脚、诊断、flag）与输入补全（`HostUi.addAutocompleteProvider`）的类型、存储、校验、冲突规则，宿主事件 `user_bash`、`ui_prompt_start`、`ui_prompt_end`、`project_trust` 的派发，代码原样从内核搬来；`createUiHost()` 一个注册表一套，`uiHostOf(registry)`。CLI 用它，写扩展用 `CliExtension` 类型。
- **结果**：`packages/kernel/src` 10,588 → 10,172 行，公开导出 314 → 292，只引入 `Agent` 93.8 → 91.0 KB。
- **嵌入方**：gopan、tau-freehand 只用内核部分，行为不变；第三方扩展若从内核引了被搬走的类型（`RegisteredWidget` 等），改从 host-ext 引，调用写法不变。

## D70：内核不认任何协议，四种协议与协议工具箱合成 `@yophon/tau-providers`；AgentOptions 收模型信息与必传的 transport（2026-12-09，P70，用户确认）

用户：「不着急同步；其他按你建议来，开搞吧」（精简内核第二轮：OpenAI 兼容客户端搬出内核、四种协议合成一个包、`AgentOptions` 拆成模型信息加必传 transport、备用模型链搬出、SSE 与重试分类留内核）；「同意」（规格书的 9 个设计选择，包括备用模型链用每次运行的路由工厂）。

- **为什么**：内核原来内置一种协议（`openai.ts` 834 行），`AgentOptions.config: OpenAICompatConfig` 必填，把模型信息（id、窗口、输出上限）和 OpenAI 的连接细节绑在一起：嵌入方注入了 Anthropic 的 transport 也得填一个 baseUrl。另三种协议是三个独立包，却都从内核引协议工具箱。内核只留机制（P66 起的原则），协议是实现。
- **内核留下**：模型通道的接口（`transport.ts`：`ChatTransport`、`TransportRequest`、`ChatStreamEvent`，`ChatTransport` 加 `provider`、`api` 两个标签）、`ModelInfo`、`RunRoute`/`RunRouter`；SSE 解析（通用编解码，MCP 也用）；重试与错误分类（内核要靠溢出判断调压缩器，错误文字成了跨包约定，由 providers 的测试守住）。
- **`AgentOptions`**：`model: ModelInfo`（`id`、可选的 `provider`/`api` 覆盖、`contextWindow`、`maxOutputTokens`）加必传的 `transport`；标签取 `ModelInfo` 的覆盖，否则 transport 自带的，否则 "unknown"；`setModel` 给了新 transport 而没给标签时跟着新 transport。`input`（能不能看图）归各协议的工厂配置，内核从不读它。
- **一个包，单个 index**：四种协议（OpenAI 兼容从内核搬来，Anthropic、OpenAI Responses、Gemini 由三个旧包合并）加协议工具箱、备用模型链、提示词垫片；`sideEffects: false`，只引一种协议时其余三种被剔除（逐个实测）。不按协议拆子路径：剔除已经有效，gopan 的别名按包名指到 `index.js`。工厂一律 `(config, platform)`，并给 transport 填标签（OpenAI 兼容仍是 "openai-compat"/"openai-completions"，会话格式不变）。
- **公开面按"属于哪一层"定，不按"现在有没有人用"**（用户 2026-12-09：「可以个屁啊！现在根本没人用我的项目，给的东西当然没人用了」）：起草稿要把三个旧包的线格式转换函数藏起来、把协议工具箱变成包内代码，理由是只有测试在用——作废。转换函数（请求体构造、消息转换、思考档位换算）与工具箱（折叠系统消息、请求头、断流看门狗、跨模型回放、摘要的线上包装）都是写自定义 transport、调试请求体时要用的，从 providers 公开导出；三个 `buildRequestBody` 在一个 index 里会重名，改名带协议。内核的公开面净少 22 个。
- **备用模型链**：`AgentOptions.fallback` 是每次运行调一次的路由工厂 `(primary: RunRoute) => RunRouter`，重试用完后内核问 `router.fallBack(failure)`；链本身（原因分类、开始回答后不换、`onSwitch`）原样搬进 providers 的 `createFallback`。不做成 transport 包装：子代理会连带继承、`/model` 要重包、摘要请求也会穿过它。
- **结果**：`packages/kernel/src` 11,547 → 10,588 行，公开导出 336 → 314；只引入 `Agent` 108.8 → 93.8 KB，`Agent` + Anthropic 119.8 → 108.7 KB，四种协议全引 136.4 → 135.4 KB。
- **嵌入方**：所有建 Agent 的地方都要改成 `{ model, transport }`（gopan、tau-freehand 各一处，见 P70 规格书）。

> **部分推翻，见 D76**（2026-12-11）：`RunRoute`/`RunRouter`、`AgentOptions.fallback` 与重试、错误分类都离开内核：分类进 providers，重试和备用模型链进 `@yophon/tau-ext-retry`（链经 `prepare_request` 换通道）。SSE 解析仍在内核。

## D69：会话的文件存储搬出内核成为独立包，内核只留条目格式与一个会话的存储（2026-12-09，P69，用户确认）

用户：「不着急同步；其他按你建议来，开搞吧」（精简内核第二轮：先会话 P69、后模型协议 P70，会话格式不改）。

- **为什么**：`Agent` 只认一个 `SessionStore`；"一个地方有哪些会话、怎么存成文件"（列出、新建、打开、删除、分叉，JSONL 文件，按工作目录命名的目录）是宿主的事——CLI 的 `--continue`、`/resume`、`/fork`，浏览器宿主的 OPFS。内核自己从不用 `SessionRepo`。
- **独立包 `@yophon/tau-sessions`，不放 host-node**：JSONL 只依赖 FileSystem，是纯 ES，CLI（Node）与浏览器宿主（OPFS）共用；和 P68 一样用独立包，边界由 `exports` 守住。
- **内核留下**：条目格式（`SessionEntry` 等）、`SessionStore`、`SessionMetadata`（`getMetadata()` 返回它）、`InMemorySessionStore`（`Agent` 不传存储时的缺省）、`SessionRecorder`、`restoreSession`/`messagesFromPath`。gopan 用的正是这几样，这一步 gopan 不用改。
- **`JsonlSessionStore` 包一层 `InMemorySessionStore`**：新包只能用内核的公开导出，原来两者共用的内核内部 `EntryTree`（条目树、叶子、深冻结、列表摘要）与 id 生成不导出，JSONL 存储改成"先写文件、再交给内存存储"，这些逻辑仍只在内核里有一份。列表不打开文件时用的 `contentLine` 在新包里放了一份同样的，测试守住列表与打开后的摘要一致。
- **会话格式不变**：D65 以后格式不必再迁就 pi，但没有改的理由；`~/.tau` 里的旧会话与 gopan 数据库里的条目照样能读（测试夹具 `test-fixtures/tau-p68-session.jsonl` 是 P68 的代码写出的文件）。
- **结果**：`packages/kernel/src` 12,038 → 11,547 行，公开导出 344 → 336；只引入 `Agent` 的打包不变（108.8 KB：`Agent` 本来就不引 JSONL）。

## D68：编码工具搬出内核成为独立包，导出单个工具的工厂（2026-12-09，P68，用户确认）

用户：「2独立拆包」「4可以拆工厂」；顺序「可以，按你建议来，直接开干」；「push，以后直接push即可；按你建议来」。

- **为什么**：read/write/edit/apply_patch/grep/find/ls/bash/powershell/task_stop 是工具，不是循环；内核自己从不调用它们（搬之前这几个文件在内核里只被 `index.ts` 引用）。嵌入方只要其中几个（gopan 只用 read/write/edit），却要把整套连同 apply_patch 的补丁解析一起打包。
- **独立包 `@yophon/tau-tools`，不用 kernel 的子路径入口**：kernel 的 `exports` 只开放 `.`，新包只能用内核的公开导出，边界由机制守住，内核包本身也真的变小。
- **导出单个工厂**：`createReadTool`、`createWriteTool`、`createEditTool`、`createApplyPatchTool`、`createBashTool`、`createPowerShellTool`、`createTaskStopTool`（grep/find/ls 的本来就公开），`createCodingTools` 保留作便利入口。同一文件的写入队列是模块级的，单个工厂与整套共用。
- **补丁解析整个随 apply_patch 走**：先搬权限（P66）和压缩（P67）之后，内核里已没有用 `patchTargets` 或按工具名认文件的地方；权限包、压缩包、ext-checkpoint 改从工具包引。依赖方向：permissions、ext-compaction、ext-checkpoint、ext-lsp、cli → tools → kernel。初稿里"补丁解析留在内核"（方案 A）与"工具自己声明碰了哪些文件"（方案 B，Backlog N 组）都不需要了。
- **context-files、prompt-shim 进 CLI**：只有 CLI 用；以后有纯 ES 宿主要用再挪出。
- **结果**：内核里没有工具名、补丁格式和档位。P66 前 → P68 后：`packages/kernel/src` 16,776 → 12,038 行，公开导出 427 → 344。

## D67：压缩做成注入的压缩器，内核只留时机、事件、写入与投影（2026-12-09，P67，用户确认）

> 2026-12-10 P74（D74）取代了这里"时机、事件、请求通道、写入留在内核"的部分：压缩整个由 `@yophon/tau-ext-compaction` 控制，内核只留条目、投影与 `appendCompaction`。

用户：「我现在打算把压缩也拆出去，实际上我感觉压缩就是一种修改上下文的工具」「两种都要，先按扩展的方式拆出去」；整套顺序「可以，按你建议来，直接开干」；设计选择「按你建议来」。

- **为什么**：压缩（阈值、切点、摘要提示词、迭代更新、拆分轮次、读写过的文件、分支摘要）是一种改上下文的策略，不是循环本身。它在内核里时，内核得认工具名与补丁格式（压缩列文件），自己管上下文的宿主得反过来挡它（tau-freehand 用 `session_before_compact` 返回 cancel，溢出时内核照样压）。pi 的循环（pi-agent-core）也只有 `transformContext`，压缩在它上层的会话层。
- **内核留机制**：`compaction`、`branch_summary`、`context_edit` 条目与投影规则（会话格式不变，旧会话、gopan 服务器上存的条目照样读）；主循环里的三个时机（每轮开始前、手动请求、上下文溢出后重跑这一轮）与运行槽、中止、全部事件（顺序不变）；发一次摘要请求的通道 `Complete`（摘要路径、重试、`summarization_retry_*`）；写条目前的检查（`firstKeptEntryId` 必须在当前分支上，扩展经 `session_before_compact` 交来的结果也查）；token 估算与上下文用量。
- **注入缝而不是扩展注册**：`AgentOptions.compactor`，和 `transport`、`policy` 同一种做法，子代理继承；宿主建 Agent 时本来就在拼选项。用户说的"按扩展的方式"指可装可换、不进内核，这个缝满足；扩展照旧能经 `session_before_compact` 返回结果接管某一次压缩。要让 `.tau/extensions` 里的扩展整个换掉压缩器时再加 `registerCompactor` 不迟。
- **两步 `prepare` / `compact`**：内核在"有东西可压"之后、真正发请求之前发 `session_before_compact`（取消、接管），事件语义与用户钩子 PreCompact 不变；`preparation` 对内核是 `unknown`，形状是压缩策略的一部分。
- **不装压缩器就不压缩**：轮前什么都不做；溢出按普通不可重试错误结束运行，不发压缩事件；`compact()` reject `unsupported`、不占槽；`ctx.compact` 不提供；切分支照常、不写分支摘要。宁可明确报错，也不静默让宿主以为压过了。
- **`@yophon/tau-ext-compaction`**：`createCompactor({ settings, branchSummary, summaryModel })` 是原来内核里的 pi 压缩，`AgentOptions` 原来的 `compaction`、`branchSummary`、`summaryModel` 三项挪进它；`ext-` 前缀在 tau 指"内核之外、按需装的能力"（`ext-provider-*` 给的也是注入缝对象）。摘要模型随压缩器走，所以子代理的压缩摘要也走摘要模型。
- **D29 的名字表去掉**：嵌套调用的参数超限被省略时，任何工具只要有字符串 `path` 就留下（以前只认 read/write/edit），内核不再认工具名；列不列这些文件由压缩器决定，结果不变。
- **以后**："给模型调用的改上下文工具"建在同一套条目与写入路径上，另立阶段。

## D66：权限搬出内核，内核只留策略缝与审批通道，不传策略全部放行（2026-12-09，P66，用户确认）

> **部分推翻，见 D75**（2026-12-10）：策略缝与审批通道也搬出内核——内核只剩通用钩子 `before_tool_execution`，审批步骤是权限包的 `createToolPermissions`。

用户：「直接全放行，用户想要权限就用分出去的权限包或自己搞」；「2独立拆包」；档位整个搬进权限包（「可以，那就按你的建议来」）；整套搬家顺序「可以，按你建议来，直接开干」。

- **为什么**：内核自带的那套权限（六个档位 × 三级风险、Claude Code 式规则、bash/PowerShell 分词、保护路径、危险命令、ci、子 agent 取更严）只有 CLI 在用：gopan 自己实现 `ToolPolicy`、不看档位，tau-freehand 用 bypass。它在只引入 `Agent` 的打包里占约 19 KB。这是精简内核"搬家"的第一步（P66 权限、P67 压缩、P68 工具）。
- **内核留下机制**：`ToolPolicy.assess(call)`（不再收档位）、`deniesTool`、新的 `deniesAsks()`（返回原因时凡要问的都改为拒绝，替代工具批次里写死的 ci）与 `forChild()`（子 agent 没指定策略时用它，有状态的策略借它定格档位）；`PolicyDecision.riskText`（拒绝文案里怎么称呼这次调用，权限包借它保留 `… in supervised mode` 的原话）；审批通道（ask 走 `onApproval` / `ui.confirm`，都没有就拒绝，D20 的这一半不变）。`AgentSpawnOptions.permissionMode` 换成 `policy?: (parent) => ToolPolicy`。`Agent` 去掉 `permissionMode` 选项与 `get/setPermissionMode`。
- **推翻 D20 的一半**：D20 说"权限与审批是内核机制，不是可选扩展""内核默认 autonomous"。现在审批仍是内核机制，权限的立场（档位、表、规则）成了可选的包；内核缺省从 autonomous 加内置检查变成全放行——不传策略的嵌入方失去危险命令与保护路径的检查，这是用户的决定。
- **档位记在策略对象上**：`createDefaultPolicy` 返回的 `PermissionPolicy` 有 `mode()`/`setMode()`，缺省 supervised；`assess(call, mode?)` 的第二个参数只按给定档位判一次（测试与审计的风险分类用），不改当前档位。CLI 每个 Agent 一个策略，`agent-permissions.ts` 记 Agent → 策略。
- **审计不再包一层**：包一层会丢掉 `forChild` 这类方法，改成 `createDefaultPolicy` 的 `onDecision` 回调。
- **子 agent**：缺省 `parent.forChild()`（同样规则，档位定格在 spawn 那一刻，和原来"spawn 时算定"一致）；agent 定义里的 `mode` 经 `childPolicy(parent, mode)`：父策略是权限包的就 `forChild(mode)`（取更严），别人的策略就和该档位的缺省策略取更严的判定，父策略照旧有发言权。
- **`createCodingTools` 的 `mode` 换成 `readOnly`**：本来只用来判 read-only；档位离开内核后工具不该认档位（原计划 P68 做，提前）。
- **暂留的依赖**：权限包从内核引 `patchTargets`（P68 工具包出来后改从那里引）；`escapeRegExp` 在权限包里放一份本地的。内核里几个混合了权限用例的阶段测试（p40、p53、p55、嵌套调用、只读、abort）经相对路径引权限包，只在测试里。

## D65：不再受 pi 限制，好的做法照样拿来（2026-12-09，用户确认）

用户原话：「直接放弃，不跟pi了，咱们要有自己的性格，不过可以继续借鉴，好的抄过来」，随后纠正「不是说不再跟pi，只是说不能被pi限制住，有好的还是要抄」。

- **去掉的约束**：新模块必须照抄 pi 的接口形状（D7）；参照锚定在 pi 的某个 tag、升级参照要单独决策（D11、D23、D51 的「重锚」）；维护 pi 扩展面的逐成员对照表（`pi-parity.md` 与 `scripts/check-pi-parity.mjs`）。tau 的接口可以按自己的取舍偏离 pi，不用为了对齐保留。
- **保留并写明的做法**：做新东西前先看 pi（以及 Claude Code、Codex 等同类项目）有没有好做法，好的拿来，按 tau 的写法改，并在文件头注明来源；pi 发版时过一遍它的 changelog，值得拿来的立小阶段（P64 的中文分词、P65 的 tool_search 排序就是这样来的）。本地 `../pi` 快照照用，跟最新的 tag，不再锚定 1.4.0。
- **对照表**：`pi-parity.md` 归档到 `docs/archive/2026-12-09/pi-parity.md`（「tau 独有的扩展面」等几节仍是有用的来历），以后不再维护；`check-pi-parity.mjs` 删除（只为维护那张表、又依赖 `../pi` 快照，git 历史里找得回）。
- **不变的**：`CREDITS.md` 对 pi 的致谢（代码来历与 MIT 许可要求）；已有代码里"照抄 pi"的注释是来历说明，保留。
- **同期放弃**：2026-11-30 考虑过的「tau 改建在 pi-agent-core 上」（实验见 `yophon/pi-qjs-poc`）不做。

## D64：长期记忆抽成纯 ES 扩展包，存储由宿主注入（2026-10-29，P63，用户确认）

- **做法**：记忆从 CLI 的 `memory.ts` 搬进新包 `@yophon/tau-ext-memory`（纯 ES、只依赖内核、进纯度门禁）。记忆文件经宿主给的 `MemoryStore` 读写，接口只有异步的读（不存在返回 ""）、整份写、列目录；去重追加由扩展先读再整份写。三个工具、`/remember`、`/memory`、提示词段落与冻结的快照都在包里；`fileSystemMemoryStore(fs)` 接内核的 FileSystem。
- **为什么**：第一个别的宿主是 gopan 的助手——跑在浏览器、安卓 QuickJS、服务器 qjs 上，没有 `node:fs`，记忆存在 gopan 服务器上、经网络读写。记忆是 tau 原创面（D36），pi 没有，所以放扩展包而不是内核；命令随包走，免得逻辑分两处（用户：三个开放问题都按建议定）。
- **同一文件的读写在扩展里排队串行**（工具默认并发，硬规则 9）；跨进程、跨设备的一致性交给存储实现，不进接口。
- **`session_search` / `session_read` 留在 CLI**：它们绑在终端的 JSONL 会话文件上，拆成 CLI 的独立内置扩展，紧跟记忆扩展加载，工具顺序不变。
- **不变的**：层次、200 行 / 25 KB 上限与提醒、冻结时机、写入不审批（D36、D42）。存储读失败时这次会话没有记忆段，不让一轮对话失败。

## D63：搁置的部分归档出主干（2026-10-25，P62，用户确认）

- **范围**（用户：「三那个都archive」）：网关核心与 `tau gateway`、微信与飞书两个渠道、飞书扩展（P20、P30、P31），小程序、React Native、Flutter 三个示例应用（P10、P13、P19）。移进 `archive/2026-10-25/`，保持原样，不在 workspaces 里，不参与 lint、类型检查、测试与 CI；`archive/README.md` 记下归档前最后一个提交（`0ddc8d4`）与找回的做法。
- **理由**：网关 10-19 起搁置，此后每个阶段都要在共用代码里给它留一份「保持原样」的分支（钩子的 legacy 模式、P40 前的设置、旧 MCP 握手、不开 P41 之后的功能），它的测试是全量里最慢的一组，飞书 SDK 带来 `npm audit` 的高危；三个示例是可移植性的证明，不是产品线（2026-07-21 的定位）。打底子时一并移走，主干只维护在用的部分。
- **留下的**：`host-weapp`、`host-rn` 两个适配包（嵌入内核的库，有单元测试；`smoke:weapp` 改为直接打包内核与 host-weapp）；CLI 会话内定时用的 cron 解析（搬进 CLI 的 `cron.ts`）；secret-guard 与凭据审计对 `~/.tau/gateway/` 下文件的保护（机器上可能还有微信令牌，不因归档放松）；`tau audit` 对旧记录的读取；`smoke:quickjs:mcp` 改连仓库里的最小 MCP 服务器。
- **CLI 随之删掉的**：只给网关用的工作区选项与分支。删前逐个确认别的宿主不设或只用缺省值；`tau gateway` 现在报一句已归档，而不是把 "gateway" 当成提示词。
- 推翻：D34 的常驻网关与 D35 的网关定时任务不再是现行设计（记录保留）；D18 的 Flutter 宿主随示例归档，引擎缺口由宿主补的结论仍适用于 host-weapp、host-rn 与裸 QuickJS。

## D62：编辑器经 ACP 接常驻会话：`--mode acp` 改成协议上的适配层，工具读写磁盘（2026-10-24，P60，用户确认）

- **适配层照 codex-acp 的形状**：codex-acp 已改成建在 Codex 的 app-server 上（ACP 请求翻成 app-server 的方法，事件翻回去）；tau 的 `--mode acp` 同样翻成 tau/1，但连的是常驻服务（codex-acp 起自己的 app-server，不和终端共享会话）。连接策略照 TUI（D60）：有就连、缺省先起，`--no-daemon` 与改服务配置的参数在本进程。仍是 CLI 的 `tau --mode acp`，不拆独立的包（用户确认第 2 项：原生支持 ACP 的 agent 都是内置的）；代码只经协议（结构门禁第 5 条），以后要拆随时能拆。
- **工具一律读写磁盘**（用户确认第 1 项）：去掉 P29 经编辑器 `fs/*` 的读写，同 Codex 与 Claude 的适配器；代价是 agent 看不到未保存的缓冲区。改动照旧以 diff 推给编辑器。
- **编辑器给的 MCP server 在中枢里为这个会话启动**（用户确认第 3 项）：协议加 `mcpServers`（只加不改），只在打开会话时用，只接受本机的客户端——远程设备带它被拒，免得经网络让服务启动程序。
- **「同一个会话」的意思**（用户确认第 4 项）：编辑器看得到别的客户端发的话与改的设置（ACP 允许 prompt 之外的更新）；取消中止当前这一轮，不论是谁发的；审批发给所有客户端、先答为准，别处先答时以 `$/cancel_request`（2026-06 稳定）撤回编辑器的请求。
- **设置用 Session Config Options**（`mode`、`model`、`thought_level`），过渡期旧的会话模式照发；对话框按能力用 `elicitation/create` 表单，不支持时退回旧做法；notice 与 compaction 更新只在客户端声明时发（规范要求）。
- **MCP 的登录网页没转成 elicitation 的网址模式**：网址模式由编辑器自己打开网页，而 tau 的流程是同意后由服务打开，两边都开会打开两次；要做得让协议告诉服务「客户端已打开」，以后再说。
- **会话中枢随之的两处**：会话停下时中止还在等的自动标题请求（本进程的中枢关闭时它会留下连接）；ACP 的会话也自动起标题（中枢对所有会话都这样），编辑器的历史列表因此有名字。

## D61：手机经常驻服务的 WebSocket 与网页客户端，设备令牌，不自带 TLS（2026-10-24，P59，用户确认）

- **传输照 Codex 的 `--listen ws://`**：常驻服务多一个 WebSocket 监听，同一个端口发网页客户端、`/readyz`、`POST /pair`。开关是显式的、写进设置（照 Codex 的 `enable-remote-control`），缺省不开、开了缺省 `0.0.0.0:7700`。实现用 `ws` 库（Node 只有 WebSocket 客户端）。
- **凭据是配对码换来的设备令牌**（用户确认第 1 项）：一次性 6 位码、10 分钟、5 次失败作废（yo-agent 的门），服务只存令牌的 SHA-256（Codex 的 capability token），逐个撤销。没用 yo-agent 的设备密钥对：局域网的 `http` 页面里没有 WebCrypto。浏览器的 WebSocket 带不了 `Authorization` 头，令牌放在 `initialize` 里。
- **每个 WebSocket 连接都要令牌**，回环地址也一样（比 Codex 严，但 tau 自己的本机客户端走本机 socket，不限制任何用法），并查 `Origin`：挡住别的网站经 `ws://127.0.0.1` 驱动 tau。管设备（配对、列出、撤销）只给本机的连接。
- **不自带 TLS**（用户确认第 2 项，同 Codex 的 WebSocket 监听与 yo-agent）：局域网明文，开远程时与配对时都说明；文档推荐 Tailscale（`tailscale serve` 给 HTTPS 与真证书），也可只绑回环让隧道转发。
- **网页客户端是新包 `@yophon/tau-web`**（用户确认第 3 项）：Preact 在构建时由 esbuild 打进静态文件，运行时零依赖，CLI 依赖它、服务端发出。它是轻客户端：用条目，不要原样内核数据；顶栏的会话状态用新能力 `stateEvents`。Markdown 读成数据再画成元素，不插 HTML（agent 输出不可信），页面带 CSP。
- **手机上不显示扩展的组件与渲染器**（用户确认第 4 项），扩展的对话框照常（它们是 `ui/request`）。
- **断线续接**：网页客户端按退避重连并按 `seq` 补齐，服务重启后（会话只在磁盘上）带会话的目录去接；TUI 也补上 P58 推迟的重连（最多 60 秒，重新加入并重画）。
- **跨目录的最近会话**：`thread/list allDirectories` 扫 `~/.tau/sessions` 下各目录、按文件修改时间只读最新的几个；放在别处的（`sessionDir`）不在内。

## D60：常驻服务照 Codex 的 daemon，TUI 有就连、缺省自动起（2026-10-24，P58，用户确认）

- **服务与生命周期照 Codex**：`tau serve --listen unix://`（或 `unix://PATH`）在本机 socket 上服务多个客户端；`tau serve start|stop|restart|status` 照 `codex app-server daemon`：start 幂等、等到服务能回 `initialize` 才返回；stop 先 `server/shutdown`（不再开始新的事，正在跑的轮在宽限期内跑完，缺省 60 秒、0–300），过了再按 pid 强杀；每个命令输出一个 JSON 对象。socket 本身当锁：同一位置有服务在听就不起第二个，Unix 上连不上的 socket 文件是上次留下的、删掉再听。
- **地址**：Unix 上 `~/.tau/daemon/serve.sock`，目录 0700、属主是自己、不是符号链接（照 Codex 的检查），路径超长时用 `/tmp/tau-<uid>/`。Windows 用命名管道（Node 在 Windows 上的本机 socket 就是命名管道；Codex 用 AF_UNIX），名字含家目录的哈希，一个家目录一个服务。管道的缺省权限只让本用户、管理员与 SYSTEM 写入，Everyone 与匿名只有读——读不能发请求，等同 0700 目录；不另加令牌（Codex 也没有）。
- **一个服务管所有目录**：`thread/start` 等带 `cwd`（Codex 的 `thread/start` 同样带），中枢按目录开存档工作区；不给时用离开的会话的目录、再不然服务启动时的目录，stdio 与进程内的用法照旧。
- **模型各归各的**：同一进程里多个客户端的会话不能共用「上次换到的模型」——换模型原来会改进程的端点，别的会话 `/reload` 时就会悄悄换到它（P56/P57 的 `tau serve` 已有此问题）。`isolateModels`（`tau serve`）时换模型只改这个会话；重建的 agent 回到会话自己的模型与推理强度；一个客户端换过的模型是它之后开的会话的起点（P57「后来的会话沿用切换过的模型」按连接保留）。
- **TUI 的策略照 Codex**：有服务就连；没有时按 `daemon.autoStart` 先起（用户确认第 1 项：缺省开，同 Codex 的 `daemon_auto_start`；总计划的「先手动」只是施工顺序；第一次自动起时说一行怎么停、怎么关；起不来就退回本进程）。带了改服务启动时定下的配置的参数（端点、提示词、工具、扩展、MCP、权限规则、`--worktree`、扩展的参数）就不连（用户确认第 2 项，Codex 同样对 `-c` 等不连）；`-m`、`--permission-mode` 随开会话的请求送去，只对新开或从磁盘打开的会话生效。Windows 管理员身份的终端不连也不起（Codex）。协议不同退回本进程，版本不同照连并说一行。
- **环境变量与配置以服务为准**（用户确认第 3 项，Codex 明说不按客户端隔离）：模型表、端点、密钥、启动时读的用户设置，改了要 `tau serve restart`；新开的会话照旧读它目录的项目设置。
- **断线就提示并退出**（用户确认第 4 项）：服务停了或崩了，TUI 说会话已保存、`tau -c` 继续；自动重连与续接随 P59 的 WebSocket 一起做。
- **离开不停会话**：连着服务时 `/quit` 或关窗口只是这个终端离开，正在跑的轮跑完，没人接着、空闲 60 秒后卸载（P56）。Ctrl+C 照旧中止当前这一轮，对所有终端生效。
- **列出服务持有的会话放进 `/resume`**：规格写新命令 `/sessions`，但 `/sessions` 本来就是 `/resume` 的别名；新开一个只列运行中的会话的命令会改掉它的意思，所以常驻服务时 `/resume` 也列出服务持有的各目录的会话（运行中、空闲、等待回答、几个终端），选了就接上。
- **TUI 的启动只经协议**：`tui-hub.ts` 原来从中枢一侧读设置、图片转换、项目信任、额外目录，换成客户端自己读设置文件与转图片、`thread/state` 加项目信任与工作目录，结构门禁第 4 条保证；扩展的命令行参数与 `--worktree` 只在本进程（它们不连服务）。
- **rpc 不连常驻服务**：它的会话不会与别的客户端共用，技术债 #34（`extension_ui_request` 不撤回）的情形不会出现，从登记表删掉；以后 rpc 要接常驻服务时再加撤回记录。

## D59：TUI 与 `--mode rpc` 是会话中枢的客户端（2026-10-23，P57，用户确认）

- **TUI 改走协议**：没有常驻服务时 TUI 在本进程起一个中枢、经进程内通道连上（照 Codex 的 TUI 与 exec 是进程内 app-server 的客户端）。TUI 不再持有 Agent、扩展注册表与会话文件，结构门禁保证（`tui/` 不 import `Agent`、`ExtensionRegistry`、`server/`）。P58 只需把通道换成本机 socket。
- **协议给原样数据**（用户确认第 1 项）：声明 `nativeEvents` 的客户端拿内核消息、事件与会话状态，TUI 用它维护对话镜像，渲染代码照旧；轻客户端只用条目。理由：TUI 的渲染全建在内核消息与事件上，改按条目渲染等于重写一半；Codex 的条目也是它自己的原生类型。
- **扩展的界面在中枢算好、以数据发**（用户确认第 2 项）：渲染器、组件、状态项、诊断、命令、补全都在中枢运行，组件按客户端给的宽度画成行。同步调用的两处改成先取后画：Markdown 变换在一段文字写完、画出之前取一次（流式中的文字照原样画）；扩展的自动补全由客户端把自己的补全一起送去作 provider 链的底层，应用客户端自己的项时由客户端应用。组件从未接收按键（P25 未决问题 5），不设转发。
- **一次一件事放在中枢**：TUI 的任务槽（轮、压缩、移动、`!` 命令、重载、交接）成为会话的状态，所有客户端看到同一个；TUI 自己发起时先占住槽，中枢的推送结束它。
- **换会话时交接工作区**：客户端离开的会话只有它持有且闲着时，工作区与扩展直接服务新会话（同 TUI 原来的 `/new`、`/resume`，不再起第二套扩展与 MCP server）；否则各开各的。
- **rpc 是适配层**：pi 的命令映射到中枢的方法；它的事件流本来来自扩展钩子（pi 的 JSON 模式记录），从内核事件推不出来，所以协议加 `sessionEvents` 能力与 `thread/sessionEvent`，中枢为要的客户端挂上写记录的扩展。`docs/zh/cli/automation.md` 的行为不变。
- **没有先写「直接实现」再切换**：规格写的四小步里，先抽接口配一个直接调用 Agent 的实现、再写协议实现的两步合成了一步，直接写协议一侧（`TuiSession`）并切换，靠全部 TUI 测试与 smoke-tui 兜底。57b 与 57c 共用协议与中枢的改动，合成一个提交。

## D58：常驻多客户端的协议照 Codex app-server，TUI 将是它的客户端（2026-10-23，P56，用户确认）

- **方向**（P56 规格前与用户讨论 Codex 的 app-server 之后）：一个常驻 tau 持有会话，TUI、编辑器、手机同时接上同一个会话；复刻 yo-agent 的其余阶段搁置（Backlog G），总计划见 `resident-tau-plan.md`（P56–P60）。
- **协议照 Codex 的形状、取子集**：JSON-RPC 2.0；会话（thread）、轮（turn）、条目（item）三层；`thread/resume` 对运行中的会话就是重新接上；审批与对话框是 server 发给客户端的请求，发给所有订阅者，先答为准，其余收到 `serverRequest/resolved`。没采用 pi 的 rpc（单客户端，没有接上、补齐、撤销）与 ACP（编辑器驱动单个 agent）作主协议；二者以后做成适配层。tau 自己的部分另起名字（`ui/request`、`thread/notice`），字段只加不改。
- **协议是单独的纯 ES 包**（`@yophon/tau-protocol`），给 TUI（进程内）、手机网页（浏览器）和别的客户端共用；中枢在 CLI（`src/server/`），因为它要 CLI 的工作区。
- **一个会话一个工作区**（照网关的对话）；推送带 `seq` 并保留一个窗口，接上时按 `afterSeq` 补齐，太旧就给快照加当前这一轮的推送。
- **没人接着时审批等着**（离开电脑后用手机答）；`turn/interrupt` 把等待中的审批算拒绝。超时设置留给常驻服务（P58）。
- **`--mode rpc` 改成适配层挪到 P57**：它的四十个命令要等协议随 TUI 补齐后才能映射。

## D57：apply_patch 照 Codex，循环检测照 Gemini CLI，checkpoint 照 Claude Code、后端可换（2026-10-23，P55，用户确认）

- **apply_patch**：格式、解析的宽松程度、定位、换行处理、部分失败留下已改的文件，全部照 Codex 的 crate，Codex 的 25 个端到端用例原样作一致性测试。Codex 现在只有 freeform 工具，tau 做成一个字符串参数（`input`）的函数工具，描述用 Codex 教格式的那段。缺省不激活：格式是 Codex 的，别的模型不一定写得对，由用户按模型打开。权限按补丁里的每个路径判，和 edit 一样。
- **循环检测**：可选包、CLI 缺省关（用户在 yo-agent 里遇到过误熔断）。判定照 Gemini CLI，要求**连续**重复；加 yo-agent 的「同一次回复里的同参调用只算一次」和「停之前提醒一次」。不做 Gemini CLI 的文字反复检测与模型自查。
- **checkpoint**：可选包、CLI 缺省开（Claude Code 缺省开），只记文件工具的编辑（bash 的改动不记，界面里说明）。存储经 `CheckpointBackend`，现在只有文件备份；yo-agent 的影子 git 是以后按设置切换的第二个后端（用户：「影子 git 可以纳入备选，以后也许可以按用户喜好切换这两个」）。`/rewind` 是 TUI 的内置命令，因为扩展拿不到会话树的移动（同 `/handoff`）；恢复对话用的就是 `/tree` 回到用户消息的那一步。恢复代码后，更晚的 checkpoint 删掉。

## D56：两个新协议照 pi 手写，降级由 agent 在重试之后做，shim 是 transport 包装（2026-10-23，P54，用户确认）

- **OpenAI Responses 与 Gemini 各一个纯 Platform 的包**，同 D21 的 Anthropic 扩展：不引 SDK（纯度门禁），照 pi 的映射手写线格式。tau 没有模型目录，模型会不会推理、收不收图片由配置给（models.json 的 `reasoning`、`input`，`reasoning` 照 pi 缺省 false；临时端点按推理模型处理）；思考级别到各家控制的映射按模型族写死（Responses 的 `max` 发 `xhigh`；Gemini 3 用级别、2.5 用 pi 的预算表），pi 是按目录逐个映射的。两家都没有密钥实测，标「未实测」。
- **消息模型补 pi 的两个签名字段**（D13）：`TextContent.textSignature`（Responses 的消息项 id 与 phase）、`ToolCall.thoughtSignature`（Gemini）。换模型或协议时 `transformMessages` 去掉它们，同 pi。
- **降级**：`AgentOptions.fallback` 给后备路线（transport、模型、标签），agent 每次运行建一条链。失败先走现有重试，重试用完（或该失败不重试，例如鉴权）才换；这次运行只要有路线回答过就不再换（照 yo-agent：两个模型不解读同一批工具结果）；下次运行从自己的模型开始。触发原因可设（`fallback.on`，缺省全部五种，只写 `overloaded` 就是 Claude Code 的做法；`fallback.enabled: false` 关掉）。CLI 的后备模型是 models.json 里的模型（`--fallback-model` 可重复，或 `fallbackModels`），解析同 `/model`；换 key 就写同一供应商的另一个条目。换的提示是回调，不是 AgentEvent。第一版在 transport 层第一次失败就换，与确认的规格不符，已改。
- **prompt shim 是 transport 包装**（`withPromptToolShim`），内核的循环不知道它的存在：照 yo-agent 的格式（fenced `tool_call` JSON 块），整段回复缓冲后解析，所以文字不逐字流出。CLI 按模型开（models.json `toolCalling: "prompt"`），临时端点用 `TAU_TOOL_SHIM=1`。
- **CLI 端点的 `native` 联合**：原来专给 Anthropic 的字段改成 `{ kind, config }` 的联合，每加一种协议只加一个分支；`--provider` 增加 `openai-responses`（读 `OPENAI_*`）与 `google`（读 `GEMINI_API_KEY`），密钥环境变量仍只喂给自己的协议。

> **部分推翻，见 D70**（2026-12-09）：三个协议不再各一个包，与 OpenAI 兼容客户端合成 `@yophon/tau-providers`；降级与垫片也搬了过去，降级改由内核每次运行调一次路由工厂（`AgentOptions.fallback`）。

> **再次部分推翻，见 D76**（2026-12-11）：内核不再调路由器、不再重试；降级的链搬进 `@yophon/tau-ext-retry`，经 `prepare_request` 换这一次请求的通道。

## D55：复刻 yo-agent 的能力：接口照 pi / Claude Code，行为照 yo-agent（2026-10-23，P53，用户确认）

- **范围与做法**：只复刻 yo-agent 真正实现了的能力（它只预留接口的 docker、ssh 执行后端，设计里的 OTel 不做）；有 pi、Claude Code、Codex 对应物的照它们，没有的照 yo-agent。P53 做第一批，P54–P59 的规格书由用户逐个判定做不做。把 yo-agent 换成 tau 的 CLI 的迁移另有草案，搁置。
- **`-r/--resume` 照 pi 是不带参数的开关**（TUI 启动即打开 `/resume` 的选择器，命令行提示词发到选中的会话）；带参数的恢复用 `--session <路径|id|名字>`，匹配规则同 `/resume <会话>`。规格书原想照 yo-agent 让 `--resume` 带可选参数，但 tau 的位置参数是提示词，`tau -r 修一下` 分不清，所以改照 pi。非 TUI 模式不接受 `-r`。
- **截断续写**：回复（不含工具调用）被输出上限截断时，追加一条不显示的自定义消息（`continue_after_length`，进日志）请模型接着写。内核缺省 0（同 pi 截断即止），CLI 缺省开、连续 3 次（`continueOnMaxTokens`）。偏离 pi 与 Claude Code（Claude Code 报错，让用户自己说「继续」），照 yo-agent 与 Anthropic 文档的续写做法。工具调用被截断照旧作错误结果。OpenAI 兼容协议的对话请求本来不带 `max_tokens`（P48），所以那里只在服务器自己的上限截断时触发。
- **摘要模型**：`summaryModel` 是独立的 transport 与模型，压缩、轮次前半段、分支摘要都走它，不带 agent 模型的思考等级；CLI 只认 models.json 里的模型（`compaction.model`），解析不了的报一句并用当前模型。（P67 起是 `createCompactor` 的选项，不再是 `AgentOptions`，见 D67。）
- **ci 档**：accept-edits 的放行（读、工作目录里的编辑）加上「要问的直接拒绝、从不询问」，等同 Claude Code 的 `dontAsk` 加 `acceptEdits`。yo-agent 的 ci 是「读与低中风险编辑放行、命令恒拒」；tau 的 bash 是中风险，以 autonomous 为底会放行命令，所以以 accept-edits 为底（命令因为要问而被拒）。严格度排在 supervised 与 accept-edits 之间；`/mode` 里列在最后，Shift+Tab 不循环到它；网关（搁置）不接受它。
- **结构门禁第一次挡下增长**：agent.ts 到 2509 行，按 D54 先拆（steering 与 follow-up 队列移到 `pending-queue.ts`），没有调高上限。

## D54：拆开的部分只收窄接口，内核一份适配器，结构由门禁守（2026-10-23，P51，用户确认）

- **TUI 的窄接口用 `Pick`**：拆出的五块与命令表各自导出 host 类型，等于 `Pick<TuiController, 用到的成员>` 加上调用的其他部分的 `Pick`。控制器的成员本来就公开，不需要内核那样的适配器；编译器保证每块只碰列出的成员，新用到一个成员就得加进类型，依赖一眼可见。不走「控制器给每个跨部分调用加转调」：转调只是把依赖藏起来，还让控制器超过 1500 行。
- **命令表直接调 runs、sessions 的方法**，依赖写在 `CommandHost` 里；参数补全器只需要四个成员，单独是 `CompletionHost`，这样输入框不因为提供补全而依赖整个命令表。runs 执行任意命令，`RunsHost` 照实包含 `CommandHost`，这一阶段不重新划分 runs 的职责。
- **内核一份 `AgentInternals`**：四个模块各自的 host 接口有 11 个成员重复，Agent 里四个 getter 适配器也一样。合成一个接口、一个适配器（建一次），各模块取 `Pick`。不用「把 `this` 强转成接口」省掉适配器：私有成员的类型对不上时编译器不会报。agent.ts 不再往下拆（压缩操作、主循环留在原处），行数目标按实际。
- **结构门禁**：`scripts/check-structure.mjs` 进 `npm run check`。每个源文件缺省 1000 行；已经超过的按加门禁时的行数向上取整到 50 作上限，只防继续长；main.ts、controller.ts 用 P50 的目标，agent.ts 2500。CLI 根目录与 `modes/` 静态 import 不得到达 TUI 控制器（P50 之前 main.ts 与 REPL 就为一个三行函数加载了整个控制器）。到线时拆，或在脚本里写明原因调高。
- **P62 补记：拆过的文件的上限**（用户确认 P62 规格）：拆完仍超过 1000 行的，上限是拆后的行数加 200、向上取整到 50（`agent.ts` 2450、`extensions.ts` 1300）；拆到 1000 行以内的从 `LIMITS` 删掉，回到缺省。没拆的照旧。

## D53：整理只搬不改，内核只拆独立块，完成记录以规格书为准（2026-10-22，P50，用户确认）

> **补注，见 D78**（2026-12-11）：拆出的 `navigation.ts` 只剩移动叶子的机制（`moveLeaf`），导航的策略在 tau-sessions。

- **拆分只是搬运**：不加功能、不改行为，现有测试一条不删、断言不改，每个模块一个提交。闭包捕获的变量改成显式对象传递（CLI 的 `ActiveEndpoint`、`RunState`、`WorkspaceContext`），可变状态仍只有一份。
- **CLI 照 pi 的 `cli/` 目录分文件**：`args.ts`、`util.ts`、`project-trust.ts`、`extension-loading.ts`、`endpoint.ts`、`workspace.ts`、`modes/repl.ts`，worktree 的收尾回 `worktree.ts`。main.ts 不静态引入 Ink 的约束照旧。
- **TUI 控制器对外仍是一个对象**：拆出的 `dialogs.ts`、`input-box.ts`、`transcript-view.ts`、`runs.ts`、`sessions.ts` 经控制器互相访问，状态只在一处；测试会替换的方法（`warmSearch`/`prepareSearch`）留在控制器上。
- **内核只拆和主循环耦合不深的四块**（`tool-state.ts`、`subagent-spawn.ts`、`aside.ts`、`navigation.ts`），主循环与压缩留在 agent.ts，P23 的偏差照旧。拆出的模块经 Agent 内部建的 getter 适配器读它的私有状态，`Agent` 不新增公开成员；模块只引入 Agent 的类型，建子 agent 用回调，避免循环引用；新模块的导出列进 barrel 测试的 INTERNAL。agent.ts 从 2862 行到 2509 行，没到规格写的 2200：四块合起来比估计的小，再往下就要拆压缩或主循环，超出确认的范围。`completeText` 留在 Agent：它是 compaction.ts 同名函数外面的几行包装，搬进 aside.ts 要改名，没有收益。
- **文档写现状**：architecture.md 按包和模块写，以后的阶段改现状、不追加按阶段的段落；roadmap 的已完成阶段是一张表，完成记录以规格书的「实施记录」为准，旧版原样归档到 `docs/archive/2026-10-22/`（早期阶段有的规格书没有实施记录，以旧版 roadmap 为准）；README 的功能清单每块两三行，细节链到 docs。development.md 的归档步骤随之改写。
- **两个偶发测试没复现**（各单独 20 遍、p41 场景 12 路并发 60 次、全量 3 遍）：tui-p38 的等待由 3 秒放宽到 10 秒；p41 的那次是子进程约 0.4 秒就退出、没发请求，同一轮里 `tau -v` 都要 1 秒，像是满载下进程没起来，测试辅助函数改为打出非零退出码与输出，下次出现时能看到原因。

## D52：Claude Code 新出的几个小功能（2026-10-22，P49，用户确认）

- **子 agent 的 frontmatter**：照 Claude Code 加 `effort`、`autoCompactWindow`、`disallowedTools`、`maxTurns`、`background`；工具每一步可带 `effort`，优先于定义，续接沿用第一次的。写错的值不生效、在 `/agents` 里标出。`background: true` 的 agent 出现在一次调用里，整次调用就在后台跑（等于每次都带 `background`）。
- **子 agent 的压缩窗口在内核判断**：`AgentSpawnOptions.contextWindow` 只在比父会话的小、或父会话没有窗口时生效，子 agent 不能声称比模型更大的窗口。
- **Read 的 `allow_large`**：读多少由工具上下文里的 `getContextUsage()` 决定（它现在带上 `reserveTokens`）：窗口减已用减压缩预留。没按规格草案给 `createCodingTools` 加 `contextRoom` 选项：工具对象被子 agent 共用，绑在某个 Agent 上的回调会量错子 agent 的空间，工具上下文是执行它的那个 Agent 的。窗口未知时上限 256 KB（用户确认）。按整行截断，说明还剩多少行、从哪里接着读。
- **钩子**：exec 形式经 host-node 的 `NodeShell.exec({argv})` 启动，复用超时、杀进程树和 stdin；`onFailure: "block"` 把失败变成该事件 exit 2 的结果，复用现有的拦截与审批逻辑；HTTP 钩子照抄 Claude Code 的定义与错误处理。照 Claude Code 也加了「Windows 没有 Git Bash 时，没写 shell/args/onFailure 的 PreToolUse、PermissionRequest 钩子失败即拦下」。网关保持 P49 之前的钩子。
- **Ctrl+C 清掉的草稿**：不再写进历史，单独记住最近一次；空输入框里按 ↑ 先回到它（粘贴的标记照样展开），再按 ↑ 才是历史。
- **OSC 7501**：TUI 与 REPL 报告 working、blocked（permission、question、auth）、done、idle（跑完后你开始输入）、error、clear，带 `app=tau` 和 base64 的 `msg`，同一状态不重复发；与 `tui.title` 共用开关（用户确认），`-p` 和网关不发。MCP 要求打开网页登录时算 `auth`。
- **`TAU_DISABLE_FILE_MENTIONS=1`**：tau 只有命令行的 `@文件` 参数会附上内容（pi 的做法，TUI 里的 `@路径` 本来就是文字），开关让它只给路径（`@绝对路径`）；文件不存在照样报错退出。
- **不做**（用户确认）：空闲压缩、`-p` 结束后说明在等什么、子 agent 的其余 frontmatter 字段。

## D51：参照改为 pi 1.4.0，照搬 1.3 / 1.4 的修复（2026-10-22，P48，用户确认）

> 「重锚到 v1.4.0」一条**被 D65 取代**（2026-12-09）；其余各条（照搬的修复）照旧有效。

- **重锚到 v1.4.0**：`../pi` 切到 v1.4.0。扩展接口的 91 个成员与 1.2.0 相同；pi 的 MCP 与 OAuth 代码 1.2 到 1.4 没变（只有 `mcp.json` 的 BOM，tau 早已处理），移植文件头写明「1.4.0，与 1.2.0 相同」。
- **摘要用模型的输出上限**：pi 1.4 的摘要请求不再按 `reserveTokens` 的比例限长，用模型的输出上限。tau 没有模型目录，知道上限时（models.json 的 `maxTokens`；Anthropic 协议没写时用它每轮请求的缺省上限）发它，不知道时保留原来的比例（用户确认，不猜也不省略）。上限放在 `OpenAICompatConfig.maxOutputTokens` 上、随 `setModel` 更新，不放在规格草案写的 `CompactionSettings` 里：它属于模型，换模型就变。
- **坏参数在执行前失败**：参数不是 JSON 对象时，工具调用带上 `argumentsError`（原因加模型发来的原文），在钩子与审批之前就以错误结果返回，不再拿 `{}` 去跑。
- **别家模型的思考丢掉**：内核与 Anthropic 扩展都不再把它转成正文（pi 1.3：新模型会把它当成自己写过的话）。
- **Anthropic 的 `none`**：Opus 5、Haiku 5.5 发 `{type: "disabled"}`；其余模型（Opus 5.5、Sonnet 5.5、Fable）拒绝它，照旧不带 thinking、effort 取 low。
- **恢复会话的工具集**：内核加 `Agent.setDefaultTools(names, modifiers)`，表示宿主的缺省选择：会话里记下的工具集优先，`--tools +名字/-名字` 在其上增减，会话没记过工具时用缺省。写了工具名或 `--no-tools` 时 CLI 仍调 `setActiveTools`，完全按命令行。会话从没增减过的扩展工具按注册时的规则启用（`defaultActive: false` 的除外）。判断「提过没有」看分支上所有 system 消息，包括压缩之前的。
- **对话框叠放**：选择框和输入框各一个栈，新的盖住旧的，关掉后旧的重新出现、照常给出结果；被盖住的输入框保留已输入的文字；被盖住的框因信号或超时关闭时只从栈里移除。
- **codemode 工作进程上限**：缺省 2 个，`TAU_CODEMODE_MAX_WORKERS` 可调，满了按到达顺序排队、最多等 60 秒，等待计入脚本的时限；被取消的工作进程退出前仍占名额（pi-codemode 1.3 的 `acquireWorker`）。限制做在 Node 的 worker 沙箱上（`CodemodeSandboxFactory.reserve` 可选），纯 ES 入口的沙箱不开线程，不限。
- **OAuth 的 challenge**：`tau mcp login` 与看到 401 的连接不在同一个进程，登录前先发一个不带令牌的 JSON-RPC `ping`，从 401 读资源元数据地址与作用域（pi 的运行时直接从连接拿）。用 `ping` 而不是规格写的 `server/discover`/`initialize`：任何协议版本上都没有副作用，也不建会话。403 `insufficient_scope` 与 401 一样交给授权处理：要求的作用域记进 OAuth 状态（`requiredScope`），报需要重新登录；下次登录把它和已授予的作用域合并、跳过刷新，成功后清掉。`McpOAuthAuthorizationRequiredError` 带上 challenge（pi 用 `onChallenge` 回调）。
- **smoke-tui 在 WSL 自己的文件系统里跑**（技术债 #22）：`scripts/smoke-tui-wsl.sh` 先 rsync 到 `~/.cache/tau-smoke/tau`。
- **没做的**：bash 的 WSL 旧启动器（pi 认出 `%SystemRoot%\System32\bash.exe` 后改用 stdin 传命令，tau 没有这条路径，规格里这半条不适用）；pi 1.4 转录里按服务商区分的工具变更声明（Kimi 等，tau 没有在消息原位声明工具的传输）。

## D50：MCP 2026-07-28 与旧握手并存，照 Claude Code 与官方 SDK 2.x（2026-10-22，P47，用户确认）

- **连接时探测，不支持就照旧握手**：照 Claude Code（v2 运行时问 HTTP 和 stdio 服务器），CLI 缺省 `auto`，`TAU_MCP_PROTOCOL_NEGOTIATION=legacy` 关掉。纯 ES 包缺省 `legacy`，同官方 SDK 的 `versionNegotiation`（P117 补注：`@yophon/tau-ext-mcp` 的 `createMcpExtension` 改为缺省 `auto`，和 CLI 一致；`ext-mcp-http` 的 `McpClient`、`createMcpServers` 仍缺省 `legacy`）。网关（搁置中）保持旧握手。
- **判定照规范和官方 SDK**：回 DiscoverResult 是新协议；新协议的错误码（`-32020` 到 `-32022`）说明是新服务器，不回退；其余都算旧服务器。stdio 上不回应也算旧服务器，HTTP 上不回应、401/403、5xx 不算证据。`-32022` 列出的版本里有 2026-07-28 就重试一次。
- **stdio 在真正的进程上探测**：官方 SDK 另起一个一次性进程专门探测，每个服务器每次连接都要启动两遍。tau 在原进程上探测，服务器在探测时退出就重启一次再握手（`McpProbeExitedError`）。
- **探测结果只记在本次运行里**：重连不再探测，连不上或被拒绝时清掉；不写盘。
- **HTTP 传输按消息判断协议**：请求的 `_meta` 带新协议版本就按新协议发，不在传输上记状态，同官方 SDK。
- **多轮请求复用已有的处理器**：`input_required` 里的 elicitation、roots/list 交给原来回答服务器请求的那几个处理器，最多 10 轮（SDK 的缺省）。新协议下继续提供 roots（规范标为弃用，弃用期内完整可用）。
- **列表变化走 `subscriptions/listen`**：按服务器声明的 `listChanged` 开一条，断了就重开（Claude Code），服务器正常结束或不确认就不重开（Inspector）；HTTP 上和旧协议的 GET 流共用 `serverNotifications` 开关。
- **缓存提示只解析不缓存**：Claude Code 和官方 SDK 都不因为过期主动重新拉列表；SDK 的响应缓存是规范里的「可以」，不做。
- **断流重发一次**：规范要求；只在网络断开时重发，超时和取消不重发。
- **OAuth 凭据按授权服务器存（SEP-2352）**：记下签发注册信息的授权服务器，不一致就作废注册与令牌、重新注册；带着 401 的 challenge 进入授权流程和每次交互登录都重新发现授权服务器。pi 1.4 还没有这些。

## D49：工具补齐照 Claude Code（2026-10-22，P46，用户确认）

- **续接子 agent 照 Claude Code 的 SendMessage**：`send_message {to, message, summary?}`。
  - 每个子 agent（前台、后台、并行、链式的每一步）都有 `sub-N` 编号，写在结果末尾。名字放在子 agent 工具上，因为 tau 没有 agent teams。
  - 已结束的带着全部消息在后台续跑，结果作为后续消息送回；运行中的收到插话。
  - `/tasks` 里被你停掉的不续，被模型 `task_stop` 停掉的能续（Claude Code）。
  - 记录存在会话旁边（`<会话>/subagents/<编号>.jsonl` 加 `.meta.json`），恢复会话后还能续。
- **内核加 `AgentSpawnOptions.onSpawn`、`capabilities`、`toolOverrides`**：插话和独立 worktree 都要宿主插手子 agent 的创建。工具批次的 `cwd` 读当前文件系统。
- **会话中途搬目录分两步**：
  - 文件工具、shell、后台命令、权限、钩子、语言服务器立刻跟过去（host-node 的 `moveTo`）；
  - 设置、AGENTS.md、扩展在 TUI 这一轮结束时重载，因为正在执行这个工具的就是扩展。
  - 会话文件不搬，会话里记一条 `tau.worktree`，恢复时回到 worktree。REPL 和 `-p` 只做第一步。
- **隔离子 agent**：
  - `isolation: "worktree"`（子 agent 工具的一步或 agent 的 frontmatter）。宿主经 ext-subagents 的 `isolate(agentId, kept?)` 建 worktree，按它重建文件、bash、PowerShell 工具（不带后台命令，也就没有 `monitor`）。
  - 没有改动就删，有改动留着并写进结果；续接时回到上次保留的 worktree。
  - worktree 名 `agent-<编号>`，被占用时加编号，因为编号每个会话重新从 `sub-1` 起。
- **worktree 的隔离检查不做**（备选）：Claude Code 在 worktree 会话里拦下对主检出的写和命令；`--worktree` 也没做，工作量在解析命令里 git 的去向。
- **`wait_for_mcp_servers {servers?, timeout_seconds?}`**：Claude Code 没公开参数，形状是 tau 定的（缺省 60 秒、最多 300 秒）。只在有直接暴露工具的服务器还在连接时注册，其余的由 tool_search 等。
- **`push_notification {message, status}`** 照 Claude Code 的输入输出字段。「人在终端前」是终端在前台或 60 秒内有按键（Claude Code 没给秒数）。只在 TUI 和 REPL 里有，没有手机推送。
- **`exit_worktree` 删掉未提交的工作要确认**：规格定为 high 风险，做法是 `remove` 加 `discard_changes: true` 时逐次要确认（bypass 不问）。
- **网关**（搁置中）：`send_message`、子 agent 隔离、两个 worktree 工具、`push_notification`、`wait_for_mcp_servers` 都不开。

## D48：LSP 照 Claude Code，推翻「改完自动诊断不做」（2026-10-22，P45，用户确认）

- **推翻 P35 与 D38 里「改完自动诊断不做（钩子里配类型检查即可）」那一项**：Claude Code 已经把改完就报错做成标准内置功能，跳定义、找引用这类导航也不是钩子能做的。D38 的其余裁决不变。
- **新包 `@yophon/tau-ext-lsp`**，照 ext-codemode 的拆法：
  - 主入口是纯 ES，进纯度门禁，包括分帧、JSON-RPC、服务器管理、诊断登记、`lsp` 工具和扩展；
  - `./node` 负责启动进程。
  - 浏览器、小程序以后可以接别的传输。
- **配置放 `~/.tau/lsp.json` 和受信任项目的 `.tau/lsp.json`**，格式就是 Claude Code 的 `.lsp.json`：Claude Code 只能经插件配置，tau 没有插件，所以照 mcp.json 的位置放。
  - 受信任的项目能完整定义服务器。项目本来就能跑自己的扩展，不像 mcp.json 的项目文件只能开关用户的服务器。
  - 校验照 Claude Code，严格、一份文件全有或全无。
- **编辑后多等一下，照 opencode**：最后一次发布后 150 毫秒、最多 5 秒，在每轮工具调用结束时一起等。Claude Code 不等，诊断常常晚一步才送到（#93321），这是它的已知问题。
- **去重照 Claude Code**：每个文件编辑以来送过的不再送，编辑或写入时清掉。偏离一处：新的一次发布会替换这个服务器在这个文件上还没送出的诊断，修好的问题就不会再报（Claude Code 会报，#100569）。
- **Claude Code 的已知毛病不照抄**：
  - 不回 `client/registerCapability`、`window/workDoneProgress/create`，导致服务器卡住；
  - 服务器启动期间的编辑丢失；
  - Windows 上把路径印成 `/c:/...`；
  - 诊断标题只写文件名，同名文件会混淆。
- **Claude Code 没写的缺省值**：启动超时 30 秒（issue 里看到的值）、最多重启 3 次、关闭等 5 秒再杀。警告和信息的符号查不到，用 TUI 里已有的 `▲`、`●`。
- **找程序时跳过工作目录**（照 Claude Code 2.1.213 的解析）：项目放一个同名 `.cmd` 不会被当成语言服务器执行。
- **推荐对话框照 Claude Code**，内置 12 个官方插件的配置（Apache-2.0 的数据）。选「启用」马上生效，不用重启：tau 能在会话中途加工具。为了 30 秒自动关闭，`ui.select` 加上 pi 的对话框选项（`signal`、`timeout`）。
- **内核把边界追加的自定义消息作为 `user_message` 事件发出**：原来 `turn_end`、`agent_before_settle` 追加的消息只进对话、宿主看不到，TUI 画不出诊断那一行。
- **子 agent 编辑的诊断送给主会话**：内核只把 `tool_call`、`tool_result` 转给子 agent，`turn_end` 故意不转。
- **网关**（搁置中）不装。

## D47：MCP 交互、会话内定时与钩子照 Claude Code（2026-10-21，P44，用户确认）

> **补注，见 D78**（2026-12-11）：`command_prompt` 不再是内核事件，由 host-ext 的 `UiHost.runCommand` 发出（名字和形状不变）。

- **MCP 2026-07-28 另开阶段**：Claude Code 默认已经会问服务器支不支持新协议，支持就用，官方 SDK 2.x 却默认还发旧协议，服务器也普遍新旧都支持。新协议改动大：
  - 没有握手，版本随每个请求；
  - 服务器要信息改成「返回需要补充、客户端重发」；
  - 通知改走 `subscriptions/listen`；
  - 去掉续传。

  本阶段的 elicitation 与进度仍按 2025-11-25 做，旧服务器还会用很久。roots、sampling、logging 在新规范里弃用，sampling、logging 不加。
- **客户端照 pi 补上通用能力**：`capabilities`、带取消信号的 `setRequestHandler`、进度令牌（收到进度重置超时）、双向 `notifications/cancelled`、回复里保留 McpError 的错误码。`tools/call` 仍不设超时（P24）。
- **提示词命令名用 `mcp__服务器__提示名`**：Claude Code 菜单里显示的是 `/服务器:提示名`，但 tau 的 `名字:数字` 后缀用来区分同名命令；Claude Code 也接受 `mcp__` 形式。
  - 参数多出来的词并进最后一个参数，这是 tau 的细节，免得静默丢字。
  - 结果里有 assistant 消息时按角色标注、拼成一条用户消息。
- **同一扩展重复注册同名命令时替换**（照 pi，每个扩展各管各的命令表）。原来 tau 按全局计数，会加 `:2`；提示列表变化时要靠替换来更新命令。
- **`@` 补全照抄 pi 的 `ui.addAutocompleteProvider`**：内核只定义形状，TUI 用异步结果刷新菜单（`menu-refresh`）。资源读出后附在消息后面，标签 `<mcp_resource>` 是 tau 定的，Claude Code 的格式没有公开。
- **表单是 tau 的 `ui.form`**：
  - TUI 实现成一个字段列表，选中字段就改它，内置的选择器和输入框复用，没有另写表单组件。规格里写的是「Tab 和上下键切换字段」，实际是上下键选、Enter 改。
  - 没有表单的宿主用内核的 `askFormStepByStep` 逐个字段问。
  - URL 模式照 Claude Code：完整网址加域名，标出 punycode，征得同意才打开，长度上限约 8000（需转义的字符按 4 个算）。
- **定时任务照 Claude Code**，不做时间抖动。Claude Code 抖动是为了避免所有会话同时打到 Anthropic 的 API、赶在 5 分钟提示缓存过期前；tau 各用各的密钥和服务商，抖动只会让任务无故晚跑。
  - 任务记进会话日志供 `--resume` 恢复；唤醒不记、不恢复。
  - cron 解析复用网关 P31 的纯函数；调度器与 `/loop` 按需加载，不拖慢启动。
- **`/loop` 用代码解析间隔**：Claude Code 让模型换算成 cron，tau 自己算，小模型也不会算错。
- **Monitor 的阈值与边界**：
  - 一分钟超过 60 条通知就停，60 是 tau 定的；Claude Code 只说事件太多会停。
  - 不做 WebSocket 来源。
  - 只读模式不注册 monitor，和 bash 一样；`Bash(...)` 规则同样管它（Claude Code）。
- **钩子事件只补 tau 有对应概念的**。实现上：
  - UserPromptExpansion 新增内核事件 `command_prompt`，三个宿主在命令展开时触发；
  - SubagentStart/Stop 新增内核事件 `subagent_start`、`subagent_stop`，在 `runSubagent` 里对父 agent 的扩展触发，child 可以被要求接着跑；
  - PostToolBatch 用 pi 的 `finishTurn` 接缝；
  - `PostToolUse` 改成只在成功后触发。
  - PreModelSwitch 没有 Claude Code 的缓存与费用字段（D19），`source` 总是 `command`；恢复会话时还原模型不触发 PostModelSwitch。
- **网关**（搁置中）：
  - 网关里钩子本来就跑（P35），规格书写的「网关不跑钩子」是错的。改为 `HookRunnerOptions.legacy`：网关保持 P44 之前的钩子行为，没有新事件，matcher 只对工具事件生效。
  - 网关里也没有 elicitation、提示命令、`@` 引用、定时与 Monitor。
  - 进度与取消是协议层的，网关一起用。
- **顺带修正**：带 matcher 的 `PermissionRequest` 钩子原来从不运行，因为 `run()` 没拿到工具名。

## D46：MCP 与 pi 1.2 余项照抄；MCP 图片交给模型；会话环境变量换前缀（2026-10-21，P43，用户确认）

> **补注，见 D78**（2026-12-11）：`sendUserMessage` 的 `expandPromptTemplates` 改成 host-ext 的 `runCommandText`。

- **协议 2025-11-25、版本协商、SSE 续传，照 pi**：服务器选的版本须在 pi 认的四个之中。只升版本号不做续传的话，会主动关流的新服务器上请求会失败，所以一起做。没有 `Platform.sleep` 的宿主不续传。GET 通知流仍是可选的（P24 记过的偏离）。
- **roots 由宿主给**：纯 ES 的 ext-mcp-http 不碰路径，CLI 给工作目录。`/add-dir` 的目录不算，因为 pi 只给工作目录。
- **没有 tools 能力的服务器不发 `tools/list`**（pi）：能力本来就是规范要求声明的。不声明却提供工具的服务器会没有工具，照 pi。
- **资源工具照 pi**，名字与 Codex、opencode 相同：
  - 只读，风险 low；
  - 暴露方式取所触及服务器里最宽的；
  - hidden 服务器不触及。
- **MCP 内容照 pi 转换**：
  - 图片交给模型，推翻 HF-15 时「图片换占位」的做法。
  - （P77a 起由 tau-tools 的 `createToolResultImages` 扩展做，内核不处理图片，见 D77a）配套照 pi 在内核统一处理工具结果里的图片：`AgentOptions.imageProcessor`，在 `tool_result` 处理器之后、写进会话之前；处理失败保留原图。没有处理能力的宿主（浏览器、小程序）里，图片原样写进会话，和 pi 处理失败时一样。
  - 二进制资源由宿主存成临时文件，存不了时写占位。
- **会话环境变量**：
  - 照 pi 的五个，前缀换成 `TAU_SESSION_*`：`TAU_PROVIDER`（协议）和 `TAU_MODEL`（选模型）已经是配置入口，照抄会让命令里再启动的 tau 读错。
  - 在宿主层按命令取值，内核的 `Shell` 接口不变。
  - 进程标记是 `AI_AGENT=tau`、`TAU_CODING_AGENT=true`。
- **`sendUserMessage` 的 `expandPromptTemplates`**：tau 的技能和提示模板本身就是扩展命令，所以「展开」就是运行它点名的扩展命令。内置命令不经这里。
- **网关**（搁置中）：资源工具、MCP 图片、环境变量、进程标记、图片处理都不开。协议版本、续传和服务器能力是共用的，否则要维护两份客户端。
- **不做**：
  - MCP 2026-07-28 规范的其余部分；
  - MCP prompts 做成斜杠命令，`@` 引用资源；
  - 资源订阅，roots 变化通知；
  - 关闭时发 DELETE 结束 HTTP 会话；
  - Anthropic 扩展的细节（1 小时缓存、服务端回退、逐轮 effort、strict 采样）。

## D45：长会话靠增量与空闲时预先做，检查与交互模型不变（2026-10-21，P42，用户确认）

- **每次请求的一致性检查保留**（P22：模型看到的就是日志里的）。按日志重建投影后逐条比较消息的对象身份：条目深冻结，同一条记录在投影里就是同一个对象；身份不同才比 JSON，每条消息的 JSON 只算一次。30,000 条时每次请求约 8 ms（原来 210 ms）。
- **写入原地追加**（还清技术债 #17）：新记录接在原叶子后面、且不是压缩或上下文编辑时，路径、投影、`entriesById`、用量合计原地追加；换分支、压缩、上下文编辑照旧整份重建。条目树的元数据（消息数、第一条消息、名字）随追加维护。靠随机序列测试与保留的检查兜底。
- **会话列表照 pi 的 `buildSessionInfo`**：逐行读，行首是 `{"type":"…"` 的只认类型，只解析名字、第一条用户消息、最后一行和不按这个格式写的行；最多 10 个文件同时读（pi）。
- **全屏：空闲时预渲染，不做「只渲染屏幕附近的块」**：控制器的滚动、拖选、复制、点击、搜索、跳到上一条提问都按绝对行号工作，按块定位要重写这些交互。预渲染每段 8 ms：先渲染新块，再从新到旧，顺带算好搜索片段；全部渲染完，再按顺序把块交给搜索语料。语料是增量的：与新的行从头相同的部分保留，只追加其余。代价：调整大小或 Ctrl+O 之后马上往上滚或搜索，仍要当场做完剩下的。
- **折行照旧是 wrap-ansi 的结果**：去掉它每加一个词都重量整行的开销（宽度跨空格可以相加，比对测试覆盖组合符与零宽连接符），转义只在转义和换行处处理。输出与 wrap-ansi 逐字节相同。
- **`/tree`**：节点按 id 只建一次、带父指针，过滤模式的结果和行都缓存，打字只做文字匹配。
- **不做**：缩小会话文件、`/resume` 边读边显示、inline 模式恢复时把历史写进终端。

## D44：技能与提示模板内置，资源参数照抄 pi（2026-10-21，P41，用户确认）

> **补注，见 D78**（2026-12-11）：`RegisteredCommand`（含 `hidden`）搬去 host-ext。

- **技能包内置**：pi、Claude Code、Codex 都内置技能；tau 原来要用户自己写导入文件，等于默认没有。改成 CLI 内置 `@yophon/tau-ext-resources`，网关不加载（搁置中）。
- **目录照 pi**：Agent Skills 的 `~/.agents/skills`（用户的，不受信任限制）和项目的 `.agents/skills`（从工作目录往上到仓库根）。项目的这些目录、包括上级目录里的，都要项目信任，和 pi 的判断一样。判断「用户自己的」时，`$HOME` 与系统的家目录都算：Windows 上两者可能不同，测试也只改 `HOME`。
- **Claude Code 的技能目录不读**：pi 不读，用户的 `~/.claude/skills` 里只有从 claude.ai 同步来的内容；想用的在设置里写 `"skills": ["~/.claude/skills"]`。
- **加载规则对齐 pi 1.2**：`SKILL.md` 目录不再往下找，跳过点目录和 `node_modules`，独立 `.md` 只认顶层，重名保留先找到的。这改变了原来「后来的覆盖」的行为，照 pi。pi 在技能目录里遵守 `.gitignore`，tau 不做（很少用到）。
- **`enableSkillCommands` 照 pi 的语义**：不出现在命令发现里，手动输入照样可用。内核的 `RegisteredCommand` 因此加了可选的 `hidden`；这是 tau 自己的扩展字段，pi 的技能命令不走扩展命令表。
- **旧的导入文件不报错**：同一个 registry 里第二份技能包什么也不做，以事件总线为键、跨模块副本共享，所以另装的一份也认得出。
- **资源参数照 pi**：显式给的路径不受信任和 `-ne`/`-ns`/`-np` 影响。`-ne` 只管自动发现和设置里的扩展：tau 的内置功能（权限、钩子、记忆、子代理、技能包）不是 pi 那种可以单独关掉的 `builtin:` 扩展。`--no-mcp` 连 ACP 编辑器给的服务器也不连。
- **`SYSTEM.md`、`APPEND_SYSTEM.md` 照 pi**：受信任项目的优先、不合并，命令行参数盖过文件，追加的内容在项目上下文之前。
- **不做**：pi 的 `-a`/`-na`（等 P39a 的信任改动）、`builtin:` 扩展名、主题参数、扩展包。

## D43：代理、PowerShell、设置分层与 pi 扩展面收尾都照抄（2026-10-20，P40，用户确认）

- **代理照 pi**：undici 的 `EnvHttpProxyAgent` 做全局 dispatcher，全局 fetch 换成同一份 undici，参数照抄。Claude Code、Codex 也都认 `HTTP(S)_PROXY`/`NO_PROXY`。`httpProxy` 与 `httpIdleTimeoutMs` 只认用户设置，因为 dispatcher 在问信任之前就装好了。为此新增依赖 `undici`，版本与 pi 相同。网关不装（搁置中）。
- **PowerShell 工具：形状照 pi，开关照 Claude Code**：
  - Windows 上默认开，因为 Claude Code 在装了 Git Bash 的 Windows 上默认开；pi 默认关，要手动开。
  - 提示词照 Claude Code：PowerShell 是主 shell，bash 留给 POSIX 脚本。
  - 超时转后台、`run_in_background`、Ctrl+B 与 bash 相同，共用一张任务表。宿主给内核一个 PowerShell 版的 `Shell` 和后台视图，内核工具只换名字与说明。
  - 风险等级与 bash 相同。secret-guard 也检查 PowerShell 命令，不让它成为绕过 P32 保护的路。
- **PowerShell 规则照 Claude Code**：
  - 形状与 Bash 规则相同；匹配前把别名换成 cmdlet 名，不分大小写；复合命令按 `|`、`;`、`&&`、`||` 拆开，每段都要被允许。
  - Claude Code 解析语法树，tau 用分词器，所以遇到拆不清的写法（子表达式、脚本块、调用运算符），allow 规则一律不生效，宁可多问一次。
  - 有 Bash deny 规则、又没有任何 PowerShell 规则时，不注册 PowerShell 工具（Claude Code）。
- **设置分层照 pi**：
  - 项目设置在信任后盖过用户设置：对象逐层合并，资源列表叠加，`defaultTools` 按 `+`、`-` 增减。
  - 在问信任之前就要用到的键只认用户设置：网络、TUI、启动模型、worktree。用户自己的键也只认用户设置：搜索密钥、`shell.envAllow`、审计。
  - 新键用 pi 的名字，只补 tau 已有功能的开关，不借机加功能。
- **`skills`、`prompts` 经 `resources_discover` 交给技能包**：tau 的 CLI 不内置技能与提示模板，要用户自己装 `@yophon/tau-ext-resources`。这一步不把它改成内置；pi 内置技能，记为以后的候选。`enableSkillCommands` 因此没有可接的地方，不做。
- **pi 扩展面收尾**：
  - 三个模型请求事件经传输层回调实现。传输层声明支持后才能注册，未声明时注册即报错，与 P23d 的请求头一样（D15 补记）。
  - `ui_prompt_*` 只包装交给扩展的 `ctx.ui`，审批不经过它。
  - Markdown 变换只作用于 TUI 显示。
  - 溢出恢复照 pi：请求失败、错误是溢出时，去掉失败的那次、压缩、重试这一轮；一次成功的请求之前只试一次。pi 另外两种情况（成功回复的用量超窗、输出上限被压低导致截断）不抄：tau 在下一轮之前本来就按阈值压缩，也不压低输出上限。
  - 换分支时的标签挂在摘要条目上，没有摘要时挂在目标上。
  - 做完后 pi 对照表里没有未排期项。

## D42：限制改成同类最松的做法，五项日常功能各照抄一家（2026-10-20，P39，用户确认）

- **四项比同类严的限制改掉**（用户：几个阶段「莫名其妙的加一堆限制而不是优化功能、体验」）：
  - 模型跑的命令拿完整环境变量（Claude Code、pi；Codex 缺省去掉 KEY/SECRET/TOKEN，取最松的）；
  - 不再拦读 `~/.tau` 凭据文件、不再遮盖工具输出（Claude Code、pi 都不拦，要拦的用户自己写 deny 规则）；
  - 项目信任照 pi 每个目录记一次决定、向上找最近的记录，资源变了不再重问；
  - 记忆照 Claude Code 写入不限字数，提示词只加载 `USER.md`、`MEMORY.md` 的前 200 行或前 25KB，超线时写入照样成功、提醒模型整理（推翻 D36 的「写满就报错」）。

  前三项暂缓：改代码时被 Claude Code 的自动模式判为「削弱安全」拦下，用户：「被拦下的先记着，后续再说」（2026-10-20）。记在 roadmap Backlog C，代码仍是 P32 的做法。
- **`/diff` 照 Codex**：已跟踪文件的 diff 加上每个未跟踪文件对空文件的 diff。但比的是 HEAD（暂存的也算，Claude Code 的 `/diff` 看的是「未提交的改动」），结果放进对话区、不发给模型；全屏下对话区本来就能滚动、搜索、复制，不另做 Codex 的分页浮层。
- **`/btw` 照 Claude Code**：带当前对话、不给工具、答案不进历史和会话日志、运行中也能问、重放最近 20 条旁支问答、浮层的按键。内核 `Agent.askAside` 用与正常请求相同的前缀（声明的工具也一样）以命中前缀缓存，模型仍写出工具调用时不执行、答案末尾注明；用量记成 `usage` 条目，会话总计照算。
- **Ctrl+B 与超时转后台照 Claude Code**：前台的 bash 命令按 Ctrl+B，或到了超时，转成 P36 的后台任务继续跑，`sleep` 开头的到时照旧停止；转后台后输出仍经 tau 的管道追加到任务文件。内核 `BackgroundShell` 加可选的 `run`/`moveToBackground`，宿主没有时 bash 照旧用 `Shell.exec`。Ctrl+B 只在有前台命令时转后台，其余时候仍是 pi 的光标左移。网关保持现状（超时照旧停止）。
- **改键照 pi 的 `keybindings.json`**：平铺的「动作 → 键或键列表」，动作名用 pi 的，tau 自己的动作取 `app.*` 新名字；用户写了某个动作就整个替换默认键，同一个键给了两个动作提示冲突；启动和 `/reload` 时读取。`/keybindings` 照 Claude Code 创建并打开文件。Claude Code 的上下文分组与组合键不抄（pi 的格式更简单，tau 的按键路由也是按层判断）。
- **会话树照 pi 的树形选择器**：展开与缩进规则、分叉线、当前分支排前面并标 `•`、五种过滤、折叠、搜索、标签、按键都照抄。tau 日志里的 `leaf`、系统声明是记账条目，任何过滤都不显示；不做 pi 的横向平移（行在屏幕边缘截断），不上色。扩展的条目渲染器只用于对话区，树里照 pi 显示 `[类型]: 文字`。
- 不做：把运行中的子代理或 `!` 命令转后台、`/btw` 浮层里分叉成子代理（`f`）、Claude Code `/diff` 的按轮次查看。

## D41：TUI 自己解析按键，交互细节照抄 pi、Claude Code、Codex，不加限制（2026-10-20，P38，用户确认）

- **按键不再经 Ink 解析**：Ink 5 把一次读到的内容当成一个键（连续的方向键只算一次，技术债 #21），吞掉 Home/End，把 Delete 读成 Backspace，也读不了 kitty 的 CSI-u。tau 照抄 pi 的 `StdinBuffer` 拆分与 `parseKey` 解析（`input/keys.ts`），Ink 只负责保持原始模式。Windows Terminal 里照 Claude Code 打开 win32-input-mode（Node 在 Windows 上的原始模式就是 VT 输入，控制台直接把这些序列交给程序），其他终端照 pi 协商 kitty 键盘协议；两者都转成同一种 VT/CSI-u 再解析。`TAU_KEYBOARD=legacy` 关掉两者，供真机出问题时退回。
- **键位取三家里 Windows Terminal 能用的那个**：Alt+Enter 被 Windows Terminal 拿去切全屏，排队改用 Codex 的 Tab（pi 在 Windows 上用的 Ctrl+Q 在 tau 里已是 ask_user 的回答键）；Shift+Enter 换行；撤销照 pi（Windows 上 Ctrl+Z，其他平台 Ctrl+-，Unix 上 Ctrl+Z 挂起）；Ctrl+C 先清空草稿、Ctrl+R 搜历史、`?` 列快捷键、`/clear` 开新会话、Esc 一次拒绝审批照 Claude Code。
- **显示照抄**：编辑结果带 pi 的 `details.diff`（带文件行号；内核无依赖，只对改到的行做 LCS，结果与 pi 用 `diff` 包算的一致）；工具参数边生成边显示（pi 的 toolcall_delta，内核新增 `tool_call_delta` 事件，OpenAI 兼容与 Anthropic 两个传输都发）；推理折叠成「Thought for Ns」、连续读取合成一行（Claude Code）；代码高亮用 pi 的 highlight.js 10.7.3 与同一组语言；复制时去掉装饰、接回软折行（Codex）；链接用 OSC 8（pi 的终端判断）。
- **会话树照 pi 回到用户消息之前**：选自己发的一条消息时，叶子移到它的父节点，原文返回到输入框，切换前问「Summarize branch?」（缺省不总结）。之前 tau 停在那条消息上（P8 时没有界面能接住原文），现在内核 `navigateTo` 返回 `editorText`。
- **性能照 pi**：全屏只重写变了的行（pi 的 alt-screen 渲染），字宽按字缓存，正在生成的内容不高亮、结束后再高亮。
- **不加任何限制或确认**（用户：几个阶段「莫名其妙的加一堆限制而不是优化功能、体验」）；双击 Esc 拒绝审批这类从 yo-agent 带来、别家没有的二次确认去掉。
- 不做（记进 Backlog E）：keybindings.json 改键、Ctrl+B 把前台命令转后台、`/btw`、`/diff`、会话树显示分支结构；按终端类型自动退回 inline、复制开关。原生按键模块（pi 在 Windows 上判断 Shift）不做，用终端协议。

## D40：权限规则、worktree 与状态栏照抄 Claude Code，安全措施不比大热项目严（2026-10-19，P37，用户确认）

- **权限规则照抄 Claude Code 的 `permissions`**：`allow`/`ask`/`deny` 的写法、deny → ask → allow 的判定顺序、与档位和钩子的关系、项目文件的 allow 要先信任而 deny/ask 不用、「总是允许」存成项目本地文件里的规则（bash 按命令前缀、WebFetch 按域名、改文件只对会话切 accept-edits）、`--add-dir`、`--allowedTools`/`--disallowedTools`、`/permissions`。规则引擎是纯 ES，放进内核（`permission-rules.ts`），读写设置文件在 CLI。现成的 Claude Code 规则复制过来按原意生效，Claude Code 自己也不生效的写法（`Write(路径)`）照样不生效。
- **安全措施不比 Claude Code、Codex、pi 严**（用户：「别管的太严了，到时候寸步难行」）。规格审查时提出的几项额外防护都没做，记作已知风险：allow 规则照 Claude Code 放行 tau 归为危险的命令（只有内置保护路径放行不了）；Windows 上交给 cmd.exe 的命令不另写一套拆分；本地设置文件按 Claude Code 的规则判断是否可信，不核对内容；改了设置立即生效，不复核信任摘要；worktree 的信任跟随主仓库。旧的 `~/.tau/permissions.json` 转成等效规则，原来不问的照样不问。
- **worktree 照抄 Claude Code 的 `--worktree`**：路径、分支名、`baseRef`（缺省 fresh）、重开时的重置、`.worktreeinclude`、`symlinkDirectories`、退出时的清理规则、项目记忆与本地规则按主仓库。没有 `-w` 简写（已是 `--context-window`）。退出时「名字是你给的才问」代替 Claude Code 的「会话有名字才问」：tau 的会话会自动起标题，没法区分。不做在 worktree 里禁止写主仓库（Codex 也没有，限制取最宽）。
- **状态栏照抄 Claude Code 的 `statusLine`**：配置、输入字段名、触发时机、300 毫秒防抖、新触发取消旧的、只认退出码 0、显示在内置状态行上面。用户设置里的状态栏在未信任的项目里也跑（Claude Code 整个状态栏要先信任；tau 只在项目有资源时才问信任，照抄就等于大多数目录没有状态栏）。
- **`/handoff`、未提交改动提醒、连按两下 Esc 照抄 pi**（examples/extensions/handoff.ts、dirty-repo-guard.ts、`doubleEscapeAction`）。handoff 生成的提示直接放进新会话的输入框，不另开编辑器对话框；未提交改动提醒缺省关（pi 里是选装扩展），没有界面的宿主不检查。
- **网关不动**（用户：网关先放着，以后重新考虑）：规则与附加目录在网关里关掉，行为与 P36 时完全一样。

## D39：后台命令照抄 Claude Code，图片照抄 pi（2026-10-19，P36，用户确认）

- **后台命令照 Claude Code**：pi 没有后台命令（它让用户自己开 tmux）。`bash` 加 `run_in_background`，立即返回编号与输出文件；看输出就用 `read` 读文件，不另设读输出的工具；命令自己结束时作为后续消息告诉模型（与后台子代理同一条路）；`task_stop` 结束；`/tasks` 查看与结束。个数与输出大小不设上限（取最宽）。tau 退出即结束全部后台命令，后台进程不拖住 tau 退出。内核只有 `BackgroundShell` 缝，进程、文件与清理在宿主。
- **图片照 pi**：粘贴时图片存成临时文件、插入路径，由模型用 `read` 看，与模型主动看本地图片同一条路；不做 Claude Code 的 `[Image #N]` 附件。`@file` 参数、`read` 的缩放参数与策略（2000×2000、base64 4.5 MB）照抄 pi，用同一个 photon（`@silvia-odwyer/photon-node` 0.3.4 精确钉版，纯 WebAssembly）。photon 只进 host-node，内核经 `ImageProcessor` 缝调用，没有它时退回原来的 5 MB 上限。
- **剪贴板不用原生模块**：pi 在 Windows、macOS 上用自带的 `.node` 模块读剪贴板；tau 发布纯 JS，Windows 用 pi 在 WSL 里跑的那段 PowerShell，macOS 用 osascript，Linux 与 WSL 照 pi。
- **模型收不收图片照 pi 看 `input`**：models.json 里的模型没写 `input` 就当只收文字，图片变占位文字（原来只有网关看它）；OpenAI 兼容线上，工具结果的图片照 pi 放进紧跟其后的一条用户消息。
- **扩展间事件总线照 pi**（`api.events`）：第一个用处是 `/tasks` 同时列出后台子代理。
- 不做：把正在跑的命令转到后台（Claude Code 的 Ctrl+B）、给后台进程写输入（Codex 的 `write_stdin`）、后台命令在 tau 退出后继续、TUI 里显示图片、截屏工具。

## D38：提问缺省不等待，钩子照抄 Claude Code（2026-10-19，P35，用户确认）

- **`ask_user` 缺省不等待回答**：模型问完继续做不依赖答案的事，答案以后以 `[Answer qN]` 消息送到（运行中插进下一轮，空闲时开始新的一轮）；`askUser.wait` 可以改回等待。Claude Code 与 pi 的提问都会停下等你；用户要的是问了不耽误干活。等不等只看设置，不让模型每次自己选。
- **钩子格式照抄 Claude Code**：它已是事实标准（Codex、Gemini CLI 同形，Copilot CLI 直接读 `.claude/settings.json`，Cursor 能加载）。事件名、stdin 字段、matcher 规则、退出码、标准输出 JSON、`async` 都照抄，现成脚本改工具名即可用；matcher 不分大小写，连工具名都不用改。
- **钩子可以批准调用**（`permissionDecision: allow/ask`、`PermissionRequest`）：用户要求照抄、不另搞一套。批准越不过策略自己的拒绝（只读模式、拒绝规则），与 Claude Code 的拒绝规则优先一致。内核为此给 `tool_call` 结果加了 `permission`，扩展也能用。
- **限制取各家最宽**：问题与选项个数不设上限，Stop 拦停不封顶（Claude Code；Cursor 是 5 次、Copilot 是 8 次），补充信息不截断，后台钩子不限个数，缺省超时 600 秒（Claude Code、Codex）。用户裁决：开发资源有限，没时间测真正的边界，先放宽，出了问题再收。
- **钩子是 CLI 的一个内置扩展**，内核不知道钩子。项目里的钩子跟项目扩展一样受信任门约束：项目的 `.tau/settings.json` 本来就是要先判断信任、内容一变就重新确认的资源。
- 不做：计划模式（用户：一份 md 文档就能代替）、改完自动诊断（用钩子配）、`/review`、`/commit`；`http`/`prompt`/`agent` 类钩子与 Claude Code 的其余事件。

## D23：pi 参照系重锚到 v1.2.0（2026-10-15，P21，用户确认）

> **被 D65 取代**（2026-12-09）：不再锚定 tag、不再维护 pi-parity.md 的行集合。

版本号推翻 D11，机制保留。

- 参照为 pi tag **v1.2.0**（2026-10-12）。快照位于 `../pi`，用 `git clone --depth 1 --branch v1.2.0 https://github.com/earendil-works/pi ../pi` 重建（仓库已由 `pi-mono` 更名为 `pi`）。
- 只照抄打过 tag 的版本。Unreleased 与 main 只作信息，不作照抄依据。
- 快照内漏抄（旧快照已有、tau 未镜像）按 D7 直接补，不需单独决策。快照后新增的成员，由所属阶段的规格书逐项照抄或排除。
- pi-parity.md 以快照 `types.ts` 抽取的成员集合为行集合，每行必须有状态。
- **TUI 与本决策解耦**：TUI 是 D7 列出的运行时耦合点，不随参照快照走。P25 起 CLI 的 TUI 不再基于 pi-tui（D31）。
- 下次重锚的触发条件：pi 发大版本，或某阶段规格书需要快照之外的成员。阶段进行中不换参照。

## D24：MCP 服务器认证：请求头处处可用，OAuth 只在 Node 宿主（2026-10-15，P21；2026-10-19 P32b 定稿）

纯 ES 的 `ext-mcp-http` 只认请求头：静态的（Bearer 等），或宿主注入的 token 提供者（`McpAuth`：每次请求取 token，收到 401 时刷新一次再重试）。OAuth 的授权码流需要本机回环回调服务器，裸引擎和手机宿主做不到，所以完整流程放在 Node 的 `ext-mcp` 里：从 pi 1.2 的 pi-mcp 移植（发现、动态注册、授权码加 PKCE、刷新），CLI 用 `tau mcp login` 登录、token 存在 `~/.tau/mcp-auth.json`。连接时从不自己弹浏览器，刷新不了就提示重新登录。不照抄 pi 的 Client ID Metadata Documents（要求一个托管文档的域名）和跨进程刷新锁（依赖 proper-lockfile）。

这不是 D2 的补记。D2 针对模型提供方的订阅登录，MCP 服务器认证是另一回事。

## D25：不做约束采样（2026-10-15，P21）

pi 按模型能力表决定是否给工具 schema 发 `strict`，以及是否用 grammar 工具。tau 没有模型库，内核能连的每个端点在 pi 看来都是「未知的 OpenAI 兼容端点」，pi 自己从 0.87.0 起对这类端点也不发 `strict`。tau 的两个 transport 都只发非 strict schema。重开条件：宿主配置能声明端点的 strict 能力，且有一个具体收益场景。

## D26：方言补位按端点嗅探，协议选择仍不嗅探（2026-10-15，P21，用户裁定）

P16 的「显式、不嗅探」针对协议选择（OpenAI 兼容还是 Anthropic），保持不变。同一协议内的方言补位照抄 pi，按 baseUrl 缺省开启、配置可覆盖：DeepSeek 端点（host 含 deepseek.com）回放 assistant 轮时补 `reasoning_content: ""`（`OpenAICompatConfig.replayEmptyReasoning`，P21-HF-6）。P23 的 Chat Completions `finish_reason` 严格语义同理：缺省严格，`supportsFinishReason: false` 与对应环境变量作逃生口，与 D20-1、D22-1 同类处理。

## D27：before_agent_start 改写的提示落盘（2026-10-16，P22，用户确认）

有意偏离 pi。pi 把 `before_agent_start` 返回的 systemPrompt 当「强制提示」：不写会话，只在请求时把转录里的 system 消息折叠成以它为头的投影。P22 的核心不变式是「模型看到的就是日志里的」，ext-resources 的 skills 正是经这个钩子注入的，按 pi 的做法它们永远不会出现在日志里，不变式检查只能对它网开一面。tau 把改写后的有效提示作为具名 section `prompt` 的 patch 写进转录，只在内容变化时追加。代价：每轮都产出不同提示的扩展会让日志多出 system 消息。pi 写的会话不含这类 patch，读取不受影响（单向兼容，D13 补记 ②）。

## D28：user_bash 保持 tau 形状（2026-10-16，P23，用户确认）

tau 的 `user_bash` 是 P8 自己设计的：事件 `{ command, recordInContext, cwd }`，结果 `{ cancel?, reason?, command?, recordInContext? }` 按处理器顺序链式改写。pi 的事件是 `{ command, excludeFromContext, cwd }`，结果 `{ operations? } | { result? }`，遇到第一个已定义结果就停止。P23 只向 pi 靠拢两处：补上 `cwd`；照抄 pi 0.86.0 的失败即关闭（处理器抛错或结果结构非法就取消命令）。其余保持：`recordInContext` 不改名（0.2.0 已发布，语义与 `excludeFromContext` 相反，改名纯属破坏）；cancel/改写链是 tau 原创面；pi 的 `operations`（Buffer、进程环境）是运行时耦合，不镜像；`{ result }`（扩展自己执行并回传结果）记 Backlog。
