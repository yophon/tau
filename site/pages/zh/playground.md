---
title: 实验台
aside: false
editLink: false
---

# 实验台

这个页面在你的浏览器里运行 tau 内核。模型是 `@yophon/tau-kernel/testing` 里按剧本回复的假模型：第 n 次请求得到剧本的第 n 条回复，所以不会发出任何网络请求，也不需要密钥。

每个场景并排跑两遍：一遍用没有扩展的[轻量循环](embed/loop.md)，一遍用默认的 [`Agent`](embed/index.md)。两边不一样的地方（重试、审批）正是要看的。

<TauPlayground lang="zh" />

## 接下来读什么

- [快速开始](guide/quickstart.md)：在自己的项目里用同一个内核，接真实的模型。
- [三种入口怎么选](guide/entry-points.md)：什么时候轻量循环就够，什么时候要用 `Agent`。
- [测试](embed/testing.md)：这个页面用的假模型，怎么用在你自己的测试里。
