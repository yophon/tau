# @yophon/tau-web

tau 的网页客户端：一个页面，让手机或其他有浏览器的设备使用运行中的 tau 里的会话。这个包里是构建好的静态文件，没有代码入口，由 tau CLI 提供服务。

[English](README.md) · 简体中文

## 什么时候用它

大多数人不需要直接安装这个包。[`@yophon/tau-cli`](../cli/README.zh-CN.md) 依赖它；用 `tau serve remote on` 开启远程访问之后，CLI 的常驻服务就会提供这个页面。在页面上可以列出会话、新开会话、查看流式输出、回答审批和对话框、发消息、中止运行、切换模型和权限档位、压缩上下文。它不显示扩展自己绘制的界面组件。

只有在你自己写 [`tau/1` 协议](../protocol/README.zh-CN.md)的服务端、并且想由它来提供这个页面时，才需要单独安装。页面要求加载它的那台主机提供三样东西：它的静态文件；`POST /pair`，用配对码换设备令牌；以及 `/rpc` 上一个说 `tau/1` 的 WebSocket。

## 适用环境

浏览器。构建目标是 ES2022 和 Safari 16。仓库的冒烟脚本在手机尺寸的无界面 Chromium 里操作这个页面；真实的手机不在自动化检查的范围内。

运行时依赖：无。Preact 和 `@yophon/tau-protocol` 在构建时打进了脚本。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装，并且要先构建，因为克隆里没有构建好的文件：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && npm run build:web && cd ..
npm install ./tau/packages/web
```

如果 CLI 也是从同一个克隆运行的，最后一行可以省掉：CLI 能在工作区里找到这个包。等这个包发布之后，构建好的文件会随包一起安装：

```bash
npm install @yophon/tau-web
```

## 最小用法

构建页面，开启远程访问，确保常驻服务在运行，然后配对一台设备。下面的 `tau` 指从你的克隆启动的 CLI，启动方式见它的 README。

```bash
npm run build:web               # in the tau clone: writes packages/web/dist
tau serve remote on             # saves ws://0.0.0.0:7700 as the remote address; restarts a running server
tau serve start                 # starts the resident server unless it is already running
tau serve pair --name phone     # prints a pairing code, the page's address and a QR code
```

在设备上打开这个网址，或者扫二维码。配对之后浏览器会保存设备令牌，以后再打开就不需要配对码。没有构建时，服务返回的页面只有一句 `tau's web client is not built here`。连接不带 TLS：在不可信的网络里，请通过隧道访问。

## 导出一览

这个包不导出任何代码，唯一的入口是 `package.json`。服务端先解析 `@yophon/tau-web/package.json` 的位置，再读它旁边的 `dist` 目录，就能找到这些文件。构建产物有：

| 文件 | 说明 |
| --- | --- |
| `dist/index.html` | 页面 |
| `dist/app-<hash>.js` | 客户端：一个脚本，里面包含 Preact 和协议客户端。运行时不再加载别的东西 |
| `dist/app-<hash>.css` | 样式表 |
| `dist/manifest.webmanifest` | Web 应用清单：名称、颜色、独立窗口显示 |
| `dist/icon.svg` | 图标 |

## 文档

- [常驻服务与 `tau/1` 协议](../../docs/zh/cli/daemon.md)：远程设备、配对、安全，以及协议参考
- [CLI 的安装与首次运行](../../docs/zh/cli/install.md)
- [协议与规范支持一览](../../docs/zh/reference/protocols.md)
- [全部的包](../../docs/zh/reference/packages.md)
