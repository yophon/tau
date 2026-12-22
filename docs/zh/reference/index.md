# 参考

这一组是查表用的页面：事件、错误码、包和协议支持。它们不讲怎么上手；第一次用 tau 先看[快速开始](../guide/quickstart.md)。

| 页面 | 内容 |
|---|---|
| [事件总表](events.md) | tau 的两套事件。宿主（嵌入 tau 的程序）调用 `agent.prompt()` 读到的事件，和扩展用 `api.on()` 订阅的事件：名字、字段、触发时机、返回值，以及两套之间的关系 |
| [错误码](errors.md) | `TauError` 的全部 `code`、模型请求失败时的错误信息、工具调用被拒绝时的文字 |
| [包索引](packages.md) | 28 个包各自的用途、适用环境、依赖和入口，以及几种典型用法需要装哪些包 |
| [协议支持一览](protocols.md) | MCP、Agent Client Protocol、Agent Skills、`AGENTS.md`、钩子、LSP 等协议和规范各实现到什么程度 |

## API 参考

每个包导出的类型、函数和类的完整签名，由源码里的类型和注释生成，只有英文，在网站上：[API 参考](https://yophon.github.io/tau/reference/api/)。它覆盖 25 个库包的每个入口（CLI 和网页客户端是程序，不在其中）。直接读仓库时，看对应包 `src/index.ts` 导出的定义和上面的注释也一样；上面四页和源码有出入时，以源码为准。

## 相关

- [平台支持](../platforms/support.md)
- [扩展事件一览](../extensions/events.md)
- [失败时怎么办](../embed/errors.md)
