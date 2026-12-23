# 扩展间服务

一个扩展想让别的扩展调用它的功能时，把功能作为“服务”提供出来：提供方用 `api.provide(key, value)` 登记一个值，使用方用 `api.service(key)` 取到它。两边只共用一个服务键，互相不导入对方的实现。这一页讲服务键、提供、使用，以及提供方不在时使用方会拿到什么。

示例里 `build-watch` 扩展提供“有几个构建在跑”，`build-status` 扩展使用它。两者共用的模块只有服务键和类型：

<!-- snippet: examples/extension/build-contract.ts#contract -->
```ts
import { createServiceKey } from "@yophon/tau-kernel";

/** What build-watch offers to the other extensions of the same registry. */
export interface BuildWatchService {
	/** Builds still running. With a session id: only the builds that session started. */
	running(sessionId?: string): number;
}

/**
 * The provider and every consumer import this one object. Keys are compared by identity; the name
 * only appears in error messages.
 */
export const buildWatchKey = createServiceKey<BuildWatchService>("build-watch");
```

提供方在初始化时登记：

<!-- snippet: examples/extension/build-watch.ts#provide -->
```ts
// Offer the count to the other extensions of this registry. Only allowed here, during setup;
// the value becomes visible once this setup has finished without throwing.
const service: BuildWatchService = { running };
api.provide(buildWatchKey, service);
```

使用方在需要的时候取：

<!-- snippet: examples/extension/build-status.ts#consume -->
```ts
api.registerTool({
	name: "build_status",
	description: "How many background builds are running right now.",
	parameters: { type: "object", properties: {} },
	// Only looks: with the standard approval step, such a tool runs without asking.
	effects: { changes: "nothing" },
	async execute(_args, _signal, _onUpdate, ctx) {
		// Look the service up each time it is needed. Do not keep the value from setup: it is
		// undefined until the provider is loaded, and again once the provider is unloaded.
		const watch = api.service(buildWatchKey);
		if (!watch) return errorResult("build-watch is not loaded");
		return textResult(`${plural(watch.running(ctx?.sessionManager?.getSessionId()))} running`);
	},
});
```

运行 `node examples/extension/main.ts`，第 4 步里模型调用 `build_status`，它通过服务从 `build-watch` 得到数量：

```text
== 4. Another extension asks build-watch through a service ==
user: How many builds are running?
  request 3: 6 messages, the last is custom(build_watch_status): [build-watch] 1 build running
  model calls build_status({})
  tool build_status -> 1 build running
```

## 服务键

`createServiceKey<T>(name)` 创建一个服务键，`T` 是服务的类型。

- **按对象本身匹配。** 键是一个对象，注册表比较的是“是不是同一个对象”，不比较名字或内容。两次调用 `createServiceKey("build-watch")` 得到两个不同的对象，用其中一个提供的服务，用另一个取不到。一个模块在一个进程里只加载一次，它导出的键对所有导入它的文件都是同一个对象，所以键要放在提供方和使用方都导入的模块里，像示例的 `build-contract.ts`。
- **`name` 只用于报错信息**，不要求唯一，但不能是空字符串。
- **类型跟着键走。** `api.provide(buildWatchKey, value)` 要求 `value` 符合 `BuildWatchService`，`api.service(buildWatchKey)` 的返回类型是 `BuildWatchService | undefined`。

放键的模块里只放键和类型，不放状态，也不导入提供方的实现。这样使用方依赖的只是一份约定。

## 提供

`api.provide(key, value)`：

| 规则 | 说明 |
| --- | --- |
| 只能在初始化期间调用 | 初始化结束后再调用抛 `TauError("invalid_extension")`：`api.provide() of "<扩展名>" only works while its setup runs; …` |
| 初始化成功后才可见 | 值先暂存，这个扩展初始化完成、登记的内容一起生效时，别的扩展才取得到。初始化失败的扩展提供的服务从不出现 |
| 一个键只能有一个提供者 | 同一个注册表里，第二个提供同一个键的扩展加载失败：`Service "build-watch" provided by "<后来的扩展>" is already provided by "<先来的扩展>"`。即使它的初始化函数捕获了这个异常，加载仍然失败。先来的不受影响 |
| `value` 不能是 `undefined` | `undefined` 表示“没有提供者”，所以不能作为值 |
| 跟随提供方的生命周期 | 提供方被卸载或注册表关闭后，服务自动撤回 |

`value` 可以是任何东西，通常是一个带方法的对象。方法里可以读写提供方闭包里的状态，像示例的 `running`。

## 使用

`api.service(key)` 返回当前注册表里为这个键登记的值；没有时返回 `undefined`。

**每次用的时候现取，不要在初始化时取一次存起来。** 原因有两个：

- 初始化时提供方可能还没加载。扩展按顺序逐个初始化，使用方排在提供方前面时，初始化期间取到的是 `undefined`，而运行时再取就有了。
- 提供方可能之后被卸载。存下来的旧值会一直指向一个已经卸载的扩展。

现取的写法不受加载顺序影响。示例的 `build_status` 在工具每次执行时调用 `api.service(buildWatchKey)`，取不到时返回一条错误结果。

返回 `undefined` 的几种情况：

| 情况 | 说明 |
| --- | --- |
| 没有扩展提供这个键 | 提供方没装，或者装的是另一个键对象 |
| 提供方还在初始化 | 包括提供方在自己的初始化函数里取自己的服务 |
| 提供方加载失败 | 它登记的内容没有生效。例外：它是因为重复提供这个键而失败的话，先来的那个提供者的服务仍然取得到 |
| 提供方已被卸载 | `registry.unload` 之后立刻取不到 |
| 注册表已关闭 | 宿主一侧的 `registry.service` 返回 `undefined`；扩展一侧的 `api.service` 这时抛 `stale_extension`，因为 `api` 本身已经失效 |

示例的最后一步卸载了 `build-watch`，`build-status` 的命令随即报告取不到服务：

```text
/builds -> 1 build running
  the build of app was asked to cancel
tools after the unload: build_status, build_all
/builds -> build-watch is not loaded
```

传给 `api.service` 的不是 `createServiceKey` 创建的键时，抛 `TauError("invalid_options")`。

## 宿主读取服务

宿主用 `registry.service(key)` 读取同一个值，规则相同：

<!-- snippet: examples/extension/main.ts#host-service -->
```ts
// The host reads a service with registry.service(key); undefined when no loaded extension provides it.
print(`builds running, as the host sees it: ${registry.service(buildWatchKey)?.running()}`);
```

`registry.hasProvider(key, name)` 回答“名为 `name` 的扩展现在是不是这个键的提供者”。`name` 是加载条目里的名字，也就是顶层扩展的名字：服务是由它用 `api.plugin` 装的子扩展提供的时候，也算在它名下，传子扩展自己的名字得到 `false`。

## 加载顺序和依赖

服务不要求提供方先加载，只要使用方是现取的。如果使用方离了提供方就没有意义，可以在加载条目里声明依赖：

```ts
{ name: "build-status", factory: buildStatus, requires: ["build-watch"] }
```

用 `ExtensionRegistry.load` 直接加载时，`requires` 列出的扩展必须已经加载，也就是在数组里排在前面，否则这个扩展加载失败：`Missing required extension: build-status -> build-watch`。用[标准组合](../embed/standard-assembly.md)的 `assembly.load` 加载时不要求你排好顺序，它会按 `requires` 把被依赖的扩展排到前面。声明了依赖之后，被依赖的扩展不能先于它卸载：`registry.unload("build-watch")` 会抛 `Cannot unload required extension: build-status -> build-watch`，要先卸载使用方。

示例没有声明 `requires`，因为 `build-status` 在提供方不在时仍然能加载，只是工具返回“没有加载”。两种做法按使用方的性质选。

## 为什么不用模块级变量

在提供方的模块顶层放一个变量、导出一个读它的函数，看起来更省事。它有三个问题：

- **一个进程里可以有多个注册表。** 同时进行的几个会话各有一份注册表，测试里每条用例也各建一份。模块只加载一次，模块级变量被所有注册表共用，一个会话的状态会出现在另一个会话里。初始化函数里的变量则是每个注册表各有一份。
- **变量不跟随扩展的生命周期。** 提供方被卸载或加载失败后，模块级的函数照样能调用，使用方得到的是一个已经不在工作的扩展的旧数据。服务在提供方离开时自动撤回，使用方拿到明确的 `undefined`。
- **使用方要导入提供方的实现。** 这样两个扩展就绑在了一起，提供方没装时使用方连加载都做不到。用服务键时，使用方只导入键和类型。

## 服务和工具调用的区别

扩展之间还有一种配合方式：一个工具通过 `ctx.executeTool` 调用另一个扩展的工具，见[注册工具和命令](tools-and-commands.md#工具调用别的工具)。两者的区别：

| | 服务 | `ctx.executeTool` |
| --- | --- | --- |
| 调用的是什么 | 提供方给的任意值或函数 | 一个已注册的工具 |
| 是否经过工具的检查 | 不经过，是普通的函数调用 | 经过参数检查、`tool_call` 处理器和审批 |
| 在哪里能用 | 初始化之后的任何地方 | 只在工具的执行函数里 |
| 适合 | 查询状态、共享能力 | 让一个工具编排别的工具，并保留审批 |

只需要发通知、不需要返回值时，还可以用消息总线 `api.events`，见[事件一览](events.md#扩展之间的消息总线)。

## 容易踩的坑

- **在初始化函数里取服务并存下来。** 加载顺序一变就取到 `undefined`，提供方卸载后又成了旧值。
- **提供方和使用方各自调用 `createServiceKey`。** 名字相同也是两个键。
- **捕获重复提供的异常以为能继续。** 这个扩展仍然加载失败，见上表。
- **在处理器里调用 `api.provide`。** 只能在初始化期间调用。
- **把会话相关的状态直接放进服务。** 服务属于注册表，不属于某个会话。示例的 `running(sessionId?)` 让调用方传入会话 id，见[生命周期](lifecycle.md#闭包里的状态跨会话)。

## 相关

- [注册工具和命令](tools-and-commands.md)
- [生命周期](lifecycle.md)
- [事件一览](events.md)
- [处理器抛错时会怎样](handler-errors.md)
