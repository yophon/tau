# 平台

内核是纯 ECMAScript，不直接调用任何宿主接口。网络请求、文本解码、随机数和等待都由宿主通过一个叫 `Platform` 的对象传进来，所以同一套代码能在 Node、浏览器、React Native、微信小程序和没有任何内置接口的 QuickJS 引擎里运行。

先看支持表，再看你要用的那个环境。

| 页面 | 讲什么 |
|---|---|
| [平台支持](support.md) | 每个环境验证到哪一层，`Platform` 要提供什么，怎么给新环境写适配器 |
| [Node](node.md) | 默认平台和 Node 宿主包提供的文件系统、Shell |
| [浏览器](browser.md) | 默认平台、浏览器里的文件存储、跨域与密钥 |
| [React Native](react-native.md) | 适配器和要传入的 `fetch` |
| [微信小程序](weapp.md) | 基于 `wx.request` 的平台和打包注意事项 |
| [裸 QuickJS](quickjs.md) | 没有 `fetch` 和定时器的引擎里怎么接 |

## 相关

- [tau 是什么](../guide/what-is-tau.md)
- [三种入口怎么选](../guide/entry-points.md)
- [包索引](../reference/packages.md)
