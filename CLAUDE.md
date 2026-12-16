# tau

运行时无关的 coding agent 内核（纯 ECMAScript + 注入式 Platform 缝隙），能力全部插件化。BYOK only；内核不认任何协议，只有 ChatTransport 注入缝，四种协议在 `@yophon/tau-providers`（D21、D70）。早期设计大量借鉴 pi（MIT）；2026-12-09 起不再受 pi 限制，pi 好的做法照样拿来（D65）。

## 新会话必读（按序）

1. `docs/zh/internals/development.md` — 流程唯一事实源：命令、硬规则、阶段执行流程（spec-first + DoD）、测试模式
2. `docs/zh/internals/architecture.md` — 按包和模块写的当前架构、代码地图、术语表
3. `docs/roadmap.md` — 第一个非 ✅ 阶段 = 当前工作（含阶段依赖图、技术债登记）
4. `docs/specs/phase-<N>-*.md` — 当前阶段规格书（若无，先写它：模板 `docs/specs/TEMPLATE.md`，经用户确认再动码）
5. `docs/decisions.md` — 决策理由（D1–D117），改设计前先查

## 最重要的四条

- `@yophon/tau-kernel` 禁止碰宿主 API（`npm run check:purity` 强制，仅 `platform.ts` 豁免）
- 新模块设计前先看 pi（`../pi`）和同类项目有没有好做法，好的就拿来，按 tau 自己的取舍改写并在文件头注明来源；不必和 pi 的接口形状保持一致（D65）
- 每个阶段：规格书先行（经用户确认）→ 实现 → DoD 全绿 → 按 development.md 归档文档
- 阶段 DoD 全绿后直接 commit 并 push（用户 2026-12-09：「以后直接push即可」）；阶段之外的改动 commit 前先问；发现文档间不一致当场修

## 常用命令

```bash
npm run check   # lint + types + 纯度门禁（改码必跑）
npm test        # node:test 全套
npm run tau     # 跑 CLI
```
