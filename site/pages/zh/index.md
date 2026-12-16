---
layout: home
title: tau
titleTemplate: 用来嵌入的 Agent 内核
hero:
  name: tau
  text: 用来嵌入的 Agent 内核
  tagline: 纯 ECMAScript，零运行时依赖。模型、工具和规则由你决定，内核负责把循环跑好。
  actions:
    - theme: brand
      text: 快速开始
      link: /zh/guide/quickstart
    - theme: alt
      text: 在浏览器里试一下
      link: /zh/playground
    - theme: alt
      text: GitHub
      link: https://github.com/yophon/tau
features:
  - title: 能跑 JavaScript 的地方都能跑
    details: 内核不碰任何宿主接口。给它一个模型通道和一个平台，同一套循环就能跑在 Node.js、浏览器、React Native、微信小程序和裸 QuickJS 引擎里。
    link: /zh/platforms/support
    linkText: 平台支持
  - title: 三种入口
    details: 自己管消息的宿主用轻量循环；要会话和扩展用默认 Agent；还可以用自己的部件替换内核的部件。
    link: /zh/guide/entry-points
    linkText: 三种入口怎么选
  - title: 顺序可以预期
    details: 一次回复里的工具调用逐个预检、并行执行，结果按模型给出的顺序写入会话，不管哪个先完成。
    link: /zh/embed/tools
    linkText: 工具
  - title: 其余都是扩展
    details: 审批、重试与备用模型、压缩、子代理、MCP、技能、记忆都是内核之外的包。需要哪个装哪个，也可以自己写。
    link: /zh/extensions/
    linkText: 写扩展
  - title: 不用密钥就能测
    details: 内核自带按剧本回复的模型，工具、审批、重试都能离线测试，每次结果相同。这些页面里的每个示例都不需要 API 密钥。
    link: /zh/embed/testing
    linkText: 测试
  - title: 上面还有一个编程 Agent
    details: 仓库里还有一个建在内核上的终端编程 Agent，带会话、审批、MCP、LSP、子代理、钩子，以及给编辑器和其他设备用的常驻服务。
    link: /zh/cli/
    linkText: CLI
---

## 一个完整的例子

一个自定义工具，一个 Agent，一次提问。模型是按剧本回复的假模型，所以不需要密钥。

<!-- inject: examples/embed/bare-agent.ts#bare-agent -->

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
node examples/embed/bare-agent.ts
```

<!-- inject: examples/embed/bare-agent.expected.txt -->

[实验台](playground.md)在当前这个浏览器标签页里运行同一个内核。换成自己的模型、加上审批和会话存盘，接着看[快速开始](guide/quickstart.md)。

## 现状

- **这是开发版。** 这些页面描述的是仓库里的代码，对应页脚显示的那个提交。npm 上的 `@yophon/tau-*` 是更早发布的版本，接口不同，而且只发布了一部分包；现在请从仓库使用，做法见[快速开始](guide/quickstart.md)。
- **各环境验证到哪一层不一样。** Node 22、24 在 CI 里跑全量测试；浏览器和两代 QuickJS 在 CI 里跑冒烟脚本；React Native 和微信小程序只验证到适配器和打包产物，没有真机验证。详见[平台支持](platforms/support.md)。
- **它实现了哪些通行协议**（MCP、编辑器接入、技能、指令文件等）以及各到什么程度，见[协议与规范支持一览](reference/protocols.md)。
