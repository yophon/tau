# Phase 123：结构化输出 规格书

> 状态：✅ 已完成（2026-12-22）。同日草拟并由用户确认（「可以」）：开放问题都按推荐做。
> 对应 roadmap 阶段：Phase 123

## 目标

宿主给一个 JSON Schema，提问结束时拿到一个符合它的值，而不是一段要自己解析的文字。模型中途照常用工具；答得不合格时把问题告诉它重答，次数有上限；最后还不合格就抛一个说得清原因的错，绝不返回没通过校验的值。

现在要做到这件事，宿主得自己写一个工具、处理“模型直接用文字作答”、数重试次数。轻量循环、`Agent`、命令行三处都没有现成的入口。

## 参照

2026-12-22 读的源码和文档。opencode 是本地 `c4e2265c8a`，pi 是 `4a080252`，其余为当天的 main；Claude Code 没有源码，读的是官方文档和本机 2.1.355 的 `--help`。

| 来源 | 怎么让模型交结果 | 不合格怎么办 |
|---|---|---|
| Claude Code / Agent SDK | 加一个 `StructuredOutput` 工具，值放在结果的 `structured_output` 里 | 错误作为工具结果返回，让模型重交；超过次数报 `error_max_structured_output_retries`（次数文档没写）。格式本身无效时启动就报错 |
| opencode（脚本启动的子代理） | 只给要结果的子代理加 `structured_output` 工具，不强制调用，成功就结束 | 工具返回最多 8 条具体问题；模型用文字收尾就提醒一次；仍没有就报错 |
| pi（扩展示例 `structured-output.ts`） | `terminate: true` 的工具，格式写死，由用户在提问里要求 | 没有处理 |
| Pydantic AI | 默认用工具，理由是“几乎所有模型都支持，效果很好”；另有原生格式和写进提示词两种 | 默认重答 1 次；被截断到解析不了时直接报错 |
| LangChain | 查模型能力表：支持原生就用原生，否则用工具并强制调用 | 默认让模型重交。**直接给 JSON Schema 时不校验** |
| Codex（`codex exec --output-schema 文件`） | 只用 Responses 的原生格式 | 在读到的代码里没看到本地校验 |
| OpenAI Agents SDK（JS） | 只用原生格式 | 抛错，不重答 |
| Vercel AI SDK | 原生优先；Anthropic 可以退到名为 `json` 的工具。OpenAI 兼容端点默认当作不支持，只发 `json_object` 并给警告 | 抛 `NoObjectGeneratedError`，不重答 |
| Mastra | 原生、写进提示词，或另找一个模型把回答整理成格式 | 可选报错、警告、用备用值 |
| Hermes（子代理） | 格式写进提示词，从文字里抠 JSON | 重答 1 次，仍不合格也交给调用方 |
| DSH（子代理） | 有 `outputSchema`，声明了能力的后端才收；实现不在包里，没读到 | 文档写明不保证一定有结果 |

归纳：

1. **接很多家模型的 agent 用工具，只接自家模型的用原生格式。** Claude Code 只接自家模型，也用工具。
2. **不能靠强制工具选择。** DeepSeek 思考模式下报 400；Vercel 的代码注明 Opus 5.5、Fable 5.1 拒绝强制；Pydantic AI 遇到 Anthropic 的扩展思考要换做法；opencode 的单次生成先强制，被拒后退回 `auto`。
3. **原生格式和工具同时用有限制。** Gemini 3 以前的系列和 Groq 不支持，Anthropic 对格式的复杂度有上限，DeepSeek 官方接口不收 JSON Schema。这些项目靠模型能力表判断，tau 没有也不打算做。

拿来的：工具加提醒（opencode）、一次列出最多 8 条问题（opencode）、格式无效时开始前报错（Claude Code）、`format` 只当说明不校验（Claude Code）、命令行收文件（Codex）。不拿的：从文字里抠 JSON、把没通过校验的值交出去、备用值、用另一个模型整理。

## 设计

提问期间多声明一个 `final_output` 工具，参数就是宿主给的格式。模型调用它，校验通过后运行结束。不强制模型调用。

- **参数不合格**：把具体问题作为工具结果返回，最多列 8 条，模型接着改。
- **直接用文字作答**：追加一条提醒，再请求一次。
- **回答被长度上限截断**：内核已经会拒绝执行可能残缺的调用并告诉模型原因，算一次不合格。最后仍失败时，错误里写明是被截断，提示调高输出上限或缩小格式。
- 三种情况合计，超过次数就结束并抛错。默认 2 次。
- **和别的工具在同一批里调用**：值先记下，运行再走一轮，让模型看到其他工具的结果；它再次提交就以最后一次通过校验的为准，直接收尾就用已记下的值。代价是多一次请求。Pydantic AI 默认在这里直接结束，只有其他工具失败时才继续；tau 选保守的一边，因为交答案时模型还没看到那些结果。
- **提问结束**（成功、失败、取消）后撤掉这个工具，普通提问看不到它。

2026-12-22 用脚本化通道验证过，内核不用改：类型错、业务规则错、用文字作答、截断、同批调用五种情况都能走通（次数上限、问题条数这些还没写）；同一个 Agent 连续两次提问可以用不同的格式；轻量循环配 `fixedTools` 能纠正参数错误。

### 根不是对象的格式

工具参数的根必须是对象。数组、字符串等包成 `{ value: … }`，返回时拆开。包的时候把 `$defs`、`definitions` 提到外层，否则格式里的 `#/$defs/…` 会失效（opencode 的做法）。

### 校验

内核的 `validateToolArgs` 只认 `type`、`properties`、`required`、`enum`、`items`，其余关键字忽略。对工具参数够用，对“保证符合格式”不够：写了 `minimum: 0`，收到 -1 也会通过。

新包自带一个更全的校验器，另外支持 `const`、`anyOf`、`oneOf`、`allOf`、文档内的 `$ref`、`additionalProperties`、数值范围、长度、`pattern`。`description`、`format` 这类只当说明。遇到不支持且影响结果的关键字，开始前就抛 `invalid_options` 并指出是哪一个。它不进内核，轻量循环的体积不变。

## 接口草案

新包 `@yophon/tau-ext-output`，纯 ECMAScript，无运行时依赖。

```ts
export interface OutputSpec<T> {
	/** 根不是对象时（数组、字符串等），发给模型前包成 { value: … }，返回时拆开。 */
	schema: JsonSchema;
	/** 告诉模型这个答案是什么。 */
	description?: string;
	/** 格式表达不了的规则。返回文字表示不合格，原样告诉模型。可以在这里接 zod。 */
	check?: (value: T) => string | undefined | Promise<string | undefined>;
	/** 不合格后最多重答几次，默认 2。 */
	retries?: number;
}

/** 给 Agent 用：扩展装一次，之后每次提问各给各的格式。 */
export function createStructuredOutput(): {
	extension: Extension;
	request<T>(
		agent: Agent,
		input: string,
		options: OutputSpec<T> & {
			signal?: TauAbortSignal;
			onEvent?: (event: AgentEvent) => void;
		},
	): Promise<T>;
};

/** 给轻量循环用：一个普通工具，运行结束后读 result()。 */
export function outputTool<T>(spec: OutputSpec<T>): {
	tool: Tool;
	result(): { value: T } | undefined;
};

/** code 是 "invalid_response"。 */
export class StructuredOutputError extends TauError {
	readonly problems: readonly string[];
	/** 模型最后一次给的内容，便于排查。 */
	readonly received: string;
}
```

内核不改。

轻量循环没有“这一轮结束后再问一次”的钩子，所以 `outputTool` 只负责纠正参数错误；模型直接用文字作答时 `result()` 是 `undefined`，由宿主决定。文档写明这个差别。

命令行：`tau -p "…" --output-schema schema.json`（只在 `-p` 下可用，和 Codex、Claude Code 一致），标准输出只有那个 JSON 值；失败时原因写标准错误，退出码非 0。

`request()` 的其他结局：取消抛 `aborted`；模型请求失败（重试之后仍失败）抛那次的错误；轮次用完抛 `max_turns`；忘了装扩展抛 `invalid_options`。

## 数据/格式

会话日志格式不变。`final_output` 的调用、结果、提醒都是普通条目，旧版本能读。

## 范围内

- 新包 `ext-output`：扩展、`outputTool`、校验器。
- 命令行 `--output-schema`。`tau -p` 从不连常驻服务，总在自己的进程里跑，所以没有常驻服务那一份（草稿写错了）。
- 示例 `examples/embed/structured-output.ts`（无密钥可跑）；中英文档各一页；README 的包表、`packages` 索引。
- 决策 D119：默认且只用工具，不强制调用，不做模型能力表。

## 范围外

- 端点的原生格式。字段已经核过（Anthropic `output_config.format` 和 OpenAI Chat `response_format` 对着官方 SDK 类型，Responses `text.format` 对着官方文档），以后要加时，由宿主在通道配置里声明支持，没声明就报错。等有具体端点需要、能真实验证时再做。
- `toolChoice`，工具参数的 `strict`（D25 不变）。
- 流式给出半成品对象。参数的增量已有 `tool_call_delta`，宿主可以自己用。
- 从普通文字里抠 JSON。
- 子代理按格式返回结果。等这一版用过再接。

## 验收清单

- [x] `Agent`：一次成功；先用别的工具再交答案；参数类型错、`check` 不过、直接用文字作答后纠正；被截断后纠正；和别的工具同批提交；超过次数抛 `StructuredOutputError`，带具体问题。
- [x] 取消、请求失败、轮次用完、没装扩展，各抛约定的错误；每种结局之后，下一次普通提问的请求里没有 `final_output`。
- [x] 同一个 Agent 连续两次用不同格式；根是数组和字符串的格式，含 `$defs` 引用。
- [x] 装了标准组合时，六种权限档位下 `final_output` 都不触发审批。
- [x] 轻量循环配 `outputTool` 跑通；`loop-entry.test.ts` 的体积上限不调高。
- [x] 校验器：每个支持的关键字各有通过和不通过的用例；不支持的关键字开始前报错。
- [x] 命令行 e2e：成功时标准输出能直接 `JSON.parse`；失败时标准输出为空、退出码非 0。
- [x] 同一组场景在 QuickJS 和小程序打包产物里跑通。
- [x] DoD 通用项（见 development.md）。

## 风险与开放问题

**要用户定的：**

1. **只做工具这一种，原生格式先不做？** 推荐是。调查前的草稿打算一起做，现在改主意：接多家模型的 agent 都靠工具就够了，而原生格式要改内核字段和四种协议，又没有真端点能验证。代价是能不能交对靠模型配合加重答，不是端点强制。
2. **命令行这一版要不要？** 推荐要，Codex 和 Claude Code 都有。

**已知风险：**

- 工具声明在提问前后各变一次，可能让服务端的提示词缓存失效。实测：`final_output` 排在工具列表末尾，对话消息不变，但工具声明在对话之前，所以对话部分的缓存会失效，已写进文档；专门做提取的场景建议单独建一个 Agent。
- 格式里有列表时，有的模型会把列表拆成多次调用、每次一项（Pydantic AI 的文档记过）。取最后一次会丢数据，所以工具说明里写明“一次交完整结果”，同一条回复里多次提交时全部退回重交。
- 效果没有用真模型测过。要测会计费，先问用户。

## 实施记录（2026-12-22）

内核没有改。和草稿不同的地方：

- **没有常驻服务那一份**：`tau -p` 总在自己的进程里跑，草稿写错了，验收清单相应改掉。
- **示例放在 `examples/embed/structured-output.ts`**，和同组页面的示例在一起，没有单独建目录。
- **`request()` 期间的工具用 `exposure: "model-only"`**，扩展和 codemode 脚本不能代模型交答案。
- **同一条回复里先交了一份、下一条回复又交一份不合格的**：前一份作废，不会拿来顶替。模型既然重交，说明它认为前一份不对。
- **根不是对象而 `$ref` 指到 `$defs` 之外**（例如 `#`）：直接报错。包一层之后这种引用会指错地方。
- **校验器多支持了几个关键字**：`propertyNames`、`minProperties`、`maxProperties`、`prefixItems`、`uniqueItems`、`multipleOf`。

### 已知限制

- 效果没有用真模型测过，全部测试用按剧本回复的假模型。
- 轻量循环的 `outputTool()` 发现不了一条回复里的多次提交，也不提醒用文字作答的模型，文档已写明。

### 验证

本机（Windows，Node 24）：

- `npm run check` 全部通过。
- `npm test` 2,458 项：2,453 过，4 项跳过，1 项失败。失败的是 `resident-session-isolation.test.ts` 里已有的一个用例：另一个进程刚建出文件、还没写内容，测试就读了。改成等内容写完，单独重跑通过。
- 新增：`ext-output` 55 项（校验器、`request()` 的各种结局、六种权限档位），命令行端到端 4 项，跨环境场景 1 组。
- `smoke:examples`（28 个入口）、`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:weapp`、`smoke:pack` 通过。轻量循环体积不变（23,770 和 37,161 字节）。
- 没有向真实模型发请求。
- CI（提交 `1060047`）的 ci 和 pages 全部通过。
