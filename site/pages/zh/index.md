---
layout: home
title: tau
titleTemplate: 用来嵌入的 Agent 内核
hero:
  name: tau
  text: 嵌进你程序里的 Agent 内核
  tagline: 给它一个模型和几个函数，它让模型一步步调用，直到把用户交代的事办完。没有依赖，网页、服务器、手机和裸 QuickJS 跑同一份代码。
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
---

![tau 的四个特点：循环 8 KB 起步且没有依赖；有 JavaScript 的地方就能跑；模型、工具、审批、存储和循环都能换成自己的；对话能回到之前的一句重新分叉](/images/tau.zh-CN.svg)

用哪个模型、有哪些工具、什么操作要先问人、对话存在哪，都由你的程序决定。审批、重试、压缩、子代理和 MCP 各是一个[扩展包](extensions/index.md)，用到再装；没装审批时，模型要求的调用会直接执行。

## 跑一个试试

不需要密钥，这里的模型是照剧本回答的。

<!-- inject: examples/embed/bare-agent.ts#bare-agent -->

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
node examples/embed/bare-agent.ts
```

<!-- inject: examples/embed/bare-agent.expected.txt -->

[实验台](playground.md)在当前这个浏览器标签页里运行同一个内核。换成自己的模型、加上审批和会话存盘，接着看[快速开始](guide/quickstart.md)。

## 架构

![tau 的架构：你的程序调用 prompt() 并读回事件；扩展挂在内核的钩子上；内核循环整理会话日志、请求模型、执行工具并把结果写回；下面是 SessionStore、ChatTransport、Tool、Platform 四个接口和现成的实现](/images/architecture.zh-CN.svg)

内核不碰网络、文件和模型协议，全从下面四个接口进来，所以换运行环境、换模型服务都不用改内核。审批、压缩这些行为写成扩展，挂在内核的钩子上，和你自己写的扩展用的是同一套接口。

## 现状

- **这是开发版。** 这些页面描述的是仓库里的代码，对应页脚显示的那个提交。npm 上的 `@yophon/tau-*` 是更早发布的版本，接口不同，而且只发布了一部分包；现在请从仓库使用，做法见[快速开始](guide/quickstart.md)。
- **各环境验证到哪一层不一样。** Node 22、24 在 CI 里跑全量测试；浏览器和两代 QuickJS 在 CI 里跑冒烟脚本；React Native 和微信小程序只验证到适配器和打包产物，没有真机验证。详见[平台支持](platforms/support.md)。
- **它实现了哪些通行协议**（MCP、编辑器接入、技能、指令文件等）以及各到什么程度，见[协议与规范支持一览](reference/protocols.md)。
