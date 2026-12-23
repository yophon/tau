# Services between extensions

When an extension wants other extensions to call its features, it offers them as a "service": the provider registers a value with `api.provide(key, value)`, and the consumer gets it with `api.service(key)`. The two sides share only a service key and never import each other's implementation. This page covers service keys, providing, consuming, and what the consumer gets when the provider is not there.

In the example, the `build-watch` extension provides "how many builds are running" and the `build-status` extension uses it. The only module the two share holds the service key and the types:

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

The provider registers it during setup:

<!-- snippet: examples/extension/build-watch.ts#provide -->
```ts
// Offer the count to the other extensions of this registry. Only allowed here, during setup;
// the value becomes visible once this setup has finished without throwing.
const service: BuildWatchService = { running };
api.provide(buildWatchKey, service);
```

The consumer looks it up when needed:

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

Run `node examples/extension/main.ts`. In step 4 the model calls `build_status`, which gets the count from `build-watch` through the service:

```text
== 4. Another extension asks build-watch through a service ==
user: How many builds are running?
  request 3: 6 messages, the last is custom(build_watch_status): [build-watch] 1 build running
  model calls build_status({})
  tool build_status -> 1 build running
```

## Service keys

`createServiceKey<T>(name)` creates a service key, where `T` is the type of the service.

- **Keys match by object identity.** A key is an object, and the registry compares whether it is the same object, not its name or contents. Two calls to `createServiceKey("build-watch")` give two different objects: a service provided under one cannot be looked up with the other. A module is loaded only once per process, so the key it exports is the same object for every file that imports it. Put the key in a module that both the provider and the consumer import, like `build-contract.ts` in the example.
- **`name` is used only in error messages.** It need not be unique, but it cannot be an empty string.
- **The type travels with the key.** `api.provide(buildWatchKey, value)` requires `value` to match `BuildWatchService`, and `api.service(buildWatchKey)` returns `BuildWatchService | undefined`.

Put only the key and types in the key's module: no state, and no imports from the provider's implementation. That way the consumer depends only on a contract.

## Providing

`api.provide(key, value)`:

| Rule | Details |
| --- | --- |
| Callable only during setup | Calling it after setup has ended throws `TauError("invalid_extension")`: `api.provide() of "<name>" only works while its setup runs; …` |
| Visible only after setup succeeds | The value is held back; other extensions can get it only once this extension's setup has completed and everything it registered takes effect together. A service provided by an extension whose setup fails never appears |
| One provider per key | In a registry, a second extension that provides the same key fails to load: `Service "build-watch" provided by "<later extension>" is already provided by "<earlier extension>"`. It fails to load even if its setup function catches this exception. The first provider is not affected |
| `value` cannot be `undefined` | `undefined` means "no provider", so it cannot be a value |
| Follows the provider's lifecycle | When the provider is unloaded or the registry closes, the service is withdrawn automatically |

`value` can be anything; usually it is an object with methods. The methods can read and write state in the provider's closure, like `running` in the example.

## Consuming

`api.service(key)` returns the value registered for this key in the current registry, or `undefined` when there is none.

**Look the service up each time you use it; do not get it once during setup and store it.** There are two reasons:

- During setup, the provider may not be loaded yet. Extensions are set up one at a time in order, so when the consumer comes before the provider, a lookup during setup gets `undefined`, while a lookup at run time finds the service.
- The provider may be unloaded later. A stored value keeps pointing at an extension that has been unloaded.

Looking it up each time works regardless of load order. In the example, `build_status` calls `api.service(buildWatchKey)` every time the tool runs and returns an error result when the service is missing.

When it returns `undefined`:

| Situation | Details |
| --- | --- |
| No extension provides the key | The provider is not installed, or it was installed with a different key object |
| The provider is still being set up | This includes the provider looking up its own service in its own setup function |
| The provider failed to load | What it registered did not take effect. Exception: if it failed because it provided this key a second time, the first provider's service is still available |
| The provider has been unloaded | After `registry.unload`, the lookup fails immediately |
| The registry is closed | On the host side, `registry.service` returns `undefined`; on the extension side, `api.service` throws `stale_extension` at this point, because `api` itself is no longer valid |

The last step of the example unloads `build-watch`, and the `build-status` command then reports that the service is unavailable:

```text
/builds -> 1 build running
  the build of app was asked to cancel
tools after the unload: build_status, build_all
/builds -> build-watch is not loaded
```

Passing `api.service` a key that was not created by `createServiceKey` throws `TauError("invalid_options")`.

## Reading services from the host

The host reads the same value with `registry.service(key)`, under the same rules:

<!-- snippet: examples/extension/main.ts#host-service -->
```ts
// The host reads a service with registry.service(key); undefined when no loaded extension provides it.
print(`builds running, as the host sees it: ${registry.service(buildWatchKey)?.running()}`);
```

`registry.hasProvider(key, name)` answers "is the extension named `name` currently the provider of this key?". `name` is the name in the load entry, that is, the name of the top-level extension: when the service is provided by a child extension it installed with `api.plugin`, the service still counts under the top-level name, and passing the child extension's own name gives `false`.

## Load order and dependencies

Services do not require the provider to load first, as long as the consumer looks the service up each time. If the consumer makes no sense without the provider, declare the dependency in the load entry:

```ts
{ name: "build-status", factory: buildStatus, requires: ["build-watch"] }
```

When you load directly with `ExtensionRegistry.load`, the extensions listed in `requires` must already be loaded, that is, come earlier in the array; otherwise the extension fails to load: `Missing required extension: build-status -> build-watch`. When you load with `assembly.load` from [the standard assembly](../embed/standard-assembly.md), you do not have to order them yourself; it moves the depended-on extensions to the front according to `requires`. Once a dependency is declared, the depended-on extension cannot be unloaded before the extension that depends on it: `registry.unload("build-watch")` throws `Cannot unload required extension: build-status -> build-watch`, so unload the consumer first.

The example does not declare `requires`, because `build-status` still loads when the provider is missing; its tool then returns "not loaded". Choose between the two approaches based on the nature of the consumer.

## Why not a module-level variable

Putting a variable at the top level of the provider's module and exporting a function that reads it looks simpler. It has three problems:

- **A process can have several registries.** Sessions running at the same time each have their own registry, and so does each test case. A module is loaded only once, so a module-level variable is shared by every registry, and one session's state shows up in another session. Variables inside the setup function, by contrast, exist once per registry.
- **The variable does not follow the extension's lifecycle.** After the provider is unloaded or fails to load, the module-level function can still be called, and the consumer gets stale data from an extension that is no longer working. A service is withdrawn automatically when its provider goes away, and the consumer gets a clear `undefined`.
- **The consumer has to import the provider's implementation.** That ties the two extensions together: without the provider installed, the consumer cannot even load. With a service key, the consumer imports only the key and the types.

## Services compared with tool calls

There is another way for extensions to work together: a tool calls another extension's tool through `ctx.executeTool`; see [Registering tools and commands](tools-and-commands.md#tools-that-call-other-tools). The differences:

| | Service | `ctx.executeTool` |
| --- | --- | --- |
| What gets called | Any value or function the provider offers | A registered tool |
| Goes through tool checks | No, it is an ordinary function call | Yes: argument checks, `tool_call` handlers and approval |
| Where you can use it | Anywhere after setup | Only inside a tool's execute function |
| Suited for | Querying state, sharing capabilities | Letting one tool orchestrate other tools while keeping approval |

When you only need to send a notification and do not need a return value, you can also use the message bus `api.events`; see [Events](events.md#a-message-bus-between-extensions).

## Common pitfalls

- **Getting a service in the setup function and storing it.** Change the load order and you get `undefined`; unload the provider and it becomes a stale value.
- **The provider and the consumer each calling `createServiceKey`.** Even with the same name, these are two keys.
- **Catching the duplicate-provider exception and expecting to carry on.** The extension still fails to load; see the table above.
- **Calling `api.provide` in a handler.** It can only be called during setup.
- **Putting session-specific state directly into a service.** A service belongs to the registry, not to a session. In the example, `running(sessionId?)` lets the caller pass a session id; see [Lifecycle](lifecycle.md#closure-state-across-sessions).

## Related

- [Registering tools and commands](tools-and-commands.md)
- [Lifecycle](lifecycle.md)
- [Events](events.md)
- [When a handler throws](handler-errors.md)
