# Phase 65：tool_search 的排序：名字、覆盖面与服务说明 规格书

> 状态：已完成（2026-12-09），已提交 `d3618f8`，push 后 CI 全绿。已确认（2026-12-09）。用户：「2开fork做」（回答「pi 1.5.0 那套 tool_search 排序改进要不要也做」）。实施记录见文末。
> 对应 roadmap 阶段：Phase 65。起因：P64 做 tool_search 的中文分词时，对照 pi 1.5.0 发现它同版还改了排序（pi #11331），P64 把这部分列在范围外，由用户决定做不做。

## 目标

`tool_search` 与 codemode 的 `searchTools()` 共用一个排序器（`Bm25Ranker`）。现在它把工具名、描述、参数说明、所属服务（namespace）的名字与说明拼成一段文字，整体做 BM25，于是：

1. **名字不比描述重**：`deploy` 这个词在某个工具的描述里出现三次，就能压过名字叫 `deploy_release` 的工具。
2. **整名说出来也没用**：查「peekaboo app」，`mcp__peekaboo__app` 会排在描述里反复提到 app 的工具后面（pi #11331 的原例）。
3. **命中的词少的可能排在前**：查「screenshot window」，只在名字里有 window 的工具，可能压过描述里两个词都有的那个。
4. **服务的长说明拉低分数**：namespace 的说明进了文档长度，BM25 的长度归一让这个服务下的每个工具都吃亏，说明越长越吃亏。

做完以后：名字里的命中压过描述里任意多次的提及；查询正好是某个工具的名字时它排第一；命中查询里更多词的工具排在命中更少的前面；服务说明只帮忙找到服务，不再拉低工具的分数。中文查询同样按「命中的二元组更多者在前」受益。

## 参照

不再对齐 pi 的接口（用户 2026-12-09 决定不跟 pi），借鉴做法、按 tau 自己的写法来。

| 参照 | 读后结论（借鉴什么、不同在哪） |
|---|---|
| pi 1.5.0 changelog（#11331）与 pi v1.7.0 的 `packages/coding-agent/src/extensions/tool-search/tool.ts` | 借鉴：文档拆成名字、描述（含参数）、服务说明三个字段；名字命中按 IDF 的 3 倍计、服务说明按 0.5 倍计，只有描述做 BM25 长度归一；整个「本地名」（最后一个 `__` 之后）都在查询里时，加一份等于全部查询词 IDF 之和的分；查询正好是名字（或名字在某个 `__` 之后的后缀）时排第一；排序先比「是不是正好是名字」，再比覆盖的查询词数，再比分数。不同：pi 的分词用 `Intl.Segmenter`，tau 用 P64 的二元组；pi 的 `schemaText` 会跟着本地 `$ref` 读定义，tau 不做（范围外）；平分时 tau 显式按文档顺序排，不依赖引擎的 `sort` 是否稳定；名字不是 ASCII 时 tau 先比原样（小写）是否相同，见设计第 3 条 |
| pi v1.7.0 的 `packages/coding-agent/test/tool-search.test.ts`（#11331 的四个用例） | 测试场景照搬进 tau 的测试：查询正好是名字（五种写法）、名字命中压过描述命中、整名在查询里、覆盖面先于分数 |
| tau 现状 `packages/ext-tool-search/src/index.ts` | 文档只有 `name`、`text` 两个字段，`text` 里重复了名字（原样一次、`_` 换空格一次）和服务的三段文字；`Bm25Ranker.rank` 对整段 `text` 做 BM25，平分时靠 `Array.prototype.sort` 的稳定性保持文档顺序。codemode（`ext-codemode/src/index.ts` 的 `searchTools`）用同一个 `createToolSearchDocument` 与 `Bm25Ranker`，调用处不用改 |

## 接口草案

`ToolSearchDocument` 加一个可选字段，`text` 不再包含名字与服务说明（它们各有字段）：

```ts
export interface ToolSearchDocument {
	/** 工具名。排序器从这里取名字的词，`text` 里不再重复。 */
	name: string;
	/** 描述、参数 schema 的说明与属性名。 */
	text: string;
	/** 所属服务（namespace）的名字、说明与 instructions；同一服务的工具共用。 */
	namespaceText?: string;
}
```

`createToolSearchDocument(tool, namespace?)`、`Bm25Ranker`、`ToolRanker`、`tokenize` 的签名不变。自己实现 `ToolRanker` 的宿主若读 `text`，要知道名字已不在其中（CHANGELOG 写明）。

## 设计

查询词 Q = `tokenize(query)` 去重；N = 文档数。

1. **IDF**：`idf(t) = ln(1 + (N − n_t + 0.5) / (n_t + 0.5))`，`n_t` 是在任一字段（名字、描述、服务说明）出现 t 的文档数。
2. **每个词的权重**：`w(t) = 3·[t ∈ 名字] + 0.5·[t ∈ 服务说明] + BM25 的词频项`。词频项只看描述：`c·(k1+1) / (c + k1·(1 − b + b·len/avgLen))`，k1 = 1.2、b = 0.75，`len` 只算描述的词数。词频项最多 `k1 + 1` = 2.2、提一次约为 1，所以名字命中（3）压过描述里任意多次。
3. **分数与覆盖**：`score = Σ idf(t)·w(t)`；`covered` = w(t) > 0 的词数。`covered` 为 0 的工具不出现在结果里。
4. **整名加分**：工具的「本地名」= 名字最后一个 `__` 之后的部分（没有 `__` 就是整个名字）。本地名的词都在 Q 里时，`score += Σ idf(Q)`，相当于每个查询词再多命中一次。
5. **正好是名字**：查询满足下面任一条时算「正好是名字」：
   - 去掉首尾空白、转小写后，和名字（同样处理）完全相同；
   - 查询的标识符形式里有 ASCII 字母或数字，并且等于名字的标识符形式，或者名字的标识符形式以 `__` 加它结尾。标识符形式是小写后把 `a-z0-9_$` 以外的字符换成 `_`，所以 `thread read`、`Thread_Read`、`dev_app__thread_read`、`mcp__dev-app__thread_read` 都指 `mcp__dev-app__thread_read`（codemode 里脚本看到的名字就是这种形式）。要求有 ASCII 字母数字，是为了全是中文的查询不会因为都变成 `_` 而误配名字。
6. **排序**：正好是名字的在前 → `covered` 多的在前 → `score` 高的在前 → 文档顺序在前（显式比较下标）。

中文查询：工具名是 ASCII，中文查询吃不到名字权重；但覆盖面那一条照样起作用，共享二元组更多的工具排在前面；服务说明是中文时按 0.5 倍帮忙找到服务。中英混合查询里的英文词照常吃名字权重。

## 数据/格式

不涉及持久化与协议。`tool_search` 工具的描述（`TOOL_SEARCH_DESCRIPTION`）一字不改，提示缓存不受影响。

## 范围内

- `ext-tool-search`：`ToolSearchDocument.namespaceText`、`createToolSearchDocument` 拆字段、`Bm25Ranker.rank` 按上面的设计打分与排序。
- 测试：pi #11331 的四个场景（查询正好是名字的五种写法与只给部分名字的退回、名字命中压过描述命中、整名在查询里、覆盖面先于分数）；服务的长说明不拉低分数（同样描述的两个工具，一个属于说明很长的服务，分数相同）；中文例子（覆盖面让共享二元组更多的工具排在前，旧排序做不到）；中英混合查询吃名字权重；平分时保持文档顺序；全是中文的查询不误配名字。
- `smoke:quickjs`、`smoke:quickjs:legacy` 的 tool-search 检查加排序的几条（peekaboo app、正好是名字、平分保序），在新旧两个引擎上跑。
- 文档：architecture 的 ext-tool-search 一条、CHANGELOG `[Unreleased]`、roadmap 阶段行。

## 范围外（明确不做，防蔓延）

- 跟着 schema 的本地 `$ref` 读定义（pi 同期另一处改动）。
- 同义词、词干以外的形态还原、向量检索。
- 单个汉字查询匹配双字词（P64 记下的局限）。
- `GitHub` 这类 camelCase 写法在查询里被切成 `git`、`hub`，而名字里的 `github` 是一个词：两边切法不一致是 P64 之前就有的，本阶段不动。
- 改 `pi-parity.md`、`decisions.md`、CLAUDE.md 里和「跟不跟 pi」有关的内容：用户 2026-12-09 决定不再跟 pi，这部分以后用一条 D65 一起处理。development.md 归档清单里「pi-parity.md 状态更新」这一项本阶段跳过。
- 本阶段不提交、不推送（硬规则 6）；DoD 里「push 后 CI 全绿」留到用户决定提交时。

## 验收清单

- [x] 「peekaboo app」「open the peekaboo app tool」→ `mcp__peekaboo__app` 第一；「read thread_read state」→ `mcp__dev-app__thread_read` 第一；没有整名时（「describe window」）描述决定。
- [x] `thread_read`、`dev_app__thread_read`、`mcp__dev-app__thread_read`、`Thread_Read`、`thread read` → `mcp__dev-app__thread_read` 第一；只给 `read` 时按 BM25（`mcp__app__queue_read`）。
- [x] 「deploy」→ 名字里有 deploy 的工具压过描述里写了三次 deploy 的工具。
- [x] 「screenshot window」→ 描述里两个词都有的工具压过只有名字是 window 的；「window」单独查时 `mcp__peekaboo__window` 第一。
- [x] 同样描述的两个工具，一个属于 instructions 很长的服务：查描述里的词，两者分数相同。
- [x] 中文：覆盖面让共享二元组更多的工具排在前（同一组数据旧排序排错）；中英混合查询里的英文词吃名字权重；全是中文的查询不误配名字；P64 原有的中文用例照常通过。
- [x] 平分时按文档顺序。
- [x] 原有的 tool-search 与 codemode 测试照常通过。
- [x] `smoke:quickjs`、`smoke:quickjs:legacy` 的 tool-search 检查含排序几条并通过。
- [x] DoD 通用项（见 development.md）：`npm run check`、`npm test` 全绿，e2e 一条，都已满足（见实施记录）；push 后 CI 全绿（run 48261856438）。

## 风险与开放问题

- 覆盖面优先会让「描述里碰巧出现很多查询词」的长描述工具排得更前，这是有意的（pi 同样）；查询词很多、又都很常见时，排序会更依赖覆盖数而不是相关度。
- 中文二元组里有跨词的「噪声」组（「索聊」），覆盖数会把它们也算进去；工具描述通常一两句，影响小。
- `ToolSearchDocument.text` 的含义变了（不再含名字）：tau 里只有 codemode 用它，都经 `createToolSearchDocument`；外部宿主自己实现 `ToolRanker` 的没有已知用户。

## 实施记录（2026-12-09）

- 提交 `d3618f8`（用户：「p65 push」）；push 后 CI run 48261856438 全绿：三路 gate、smoke、dialects。
- **代码**：只改 `packages/ext-tool-search/src/index.ts`：`ToolSearchDocument.namespaceText`；`createToolSearchDocument` 的 `text` 只留描述与参数 schema，服务的三段进 `namespaceText`（没有内容就不带这个字段）；`Bm25Ranker.rank` 照设计打分与排序。codemode 的调用处没改。`TOOL_SEARCH_DESCRIPTION` 一字未动。
- **新旧排序对比**（取前几名；同一组数据，旧 = P64 的实现）：

  | 查询 | 旧 | 新 |
  |---|---|---|
  | `peekaboo app`（pi #11331 原例） | see > menu > app | **app** > see > menu |
  | `open the peekaboo app tool` | see > menu > app | **app** > see > menu |
  | `deploy`（status 的描述里写了三次 deploy） | status > deploy_release | **deploy_release** > status |
  | `pod logs`（两个工具描述相同，其一所属服务的 instructions 很长） | docker__logs > kube__logs（kube 被长度归一压低） | 两者分数相同，按文档顺序 |
  | `把照片上传到网盘` | photos__list（照片出现两次且只此一家）> drive__upload | **drive__upload**（覆盖上传、网盘）> photos__list |
  | `deploy`（中文描述，status 里夹了三次 deploy） | status > deploy | **deploy** > status |
  | `deploy 日志` | status > deploy | status > deploy（覆盖两个词，压过整名加分） |
  | `screenshot window`、`describe app`、`window`、`thread_read`、`read`、`describe window` | 与新相同 | 与旧相同（这几条在旧实现里本来就对；在新实现里，覆盖面那条规则防止名字权重把 `window` 顶到 `screenshot window` 前面） |

- **测试**：ext-tool-search 新增 9 个（设计里列的场景：查询正好是名字的五种写法与部分名字退回 BM25、名字压过描述、整名、覆盖面、服务长说明分数相同、中文覆盖、中英混合吃名字权重、平分保序与全是中文的查询不误配名字、`createToolSearchDocument` 的字段）。把源码换回 P64 的实现跑，9 个里 7 个失败；没失败的两个是「覆盖面先于分数」（旧实现没有名字权重，本来就对，它守的是新规则）和「平分保序」（Node 的 sort 是稳定的）。去掉「标识符要有 ASCII 字母数字」那一行再跑，误配用例失败，证明测到了。全量 1475 个，1471 通过、4 跳过、0 失败（P64 之后是 1466 个、1462 通过）。
- **冒烟**：`vm-entry-tool-search.ts` 加了四项（整名、正好是名字、覆盖面、12 个同分工具保序），`smoke:quickjs`、`smoke:quickjs:legacy` 的 `checkToolSearch` 各加四条期望。两个都通过；换回旧实现时两个都在 `wholeName` 上失败。和设计的出入：拿掉显式比下标那一项，两个冒烟照样通过——这两版 QuickJS 的 `sort` 对 12 个元素本来就稳定，所以保序检查守的是结果，证明不了比下标是必要的；比下标留作防御（ES2019 才要求 sort 稳定，更老的引擎不保证）。
- **e2e**（临时目录里的脚本，不入库）：真 CLI `-p`，临时 HOME 的 `~/.tau/mcp.json` 配一个 `exposure: "deferred"` 的 stdio MCP 服务器（由 `packages/ext-mcp/test/mock-mcp-server.mjs` 改出 see、menu、app 三个工具），mock 模型调 `tool_search({ query: "peekaboo app", limit: 1 })`。新实现加载并在下一次请求里声明 `mcp__peekaboo__app`；同一脚本换回旧实现加载的是 `mcp__peekaboo__see`。
- **其余验证**：`npm run check` 通过（biome 格式化了 2 个文件）。
- **没跑的**：无（push 后的 CI 见上）。
- **文档**：architecture（ext-tool-search 一条、裸 QuickJS 一段、最后更新）、development（smoke 说明）、CHANGELOG `[Unreleased]`、roadmap（阶段行、最后更新）。`pi-parity.md`、`decisions.md`、CLAUDE.md 没动（用户决定不再跟 pi，相关文档以后用 D65 处理）；development.md 归档清单的「pi-parity.md 状态更新」本阶段跳过。没有新的技术债。
