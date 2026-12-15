# Writing extensions

An extension is a function. When it is installed into an Agent it receives an `api`, which it uses to register tools, subscribe to events and offer features to other extensions. Approval, compaction, retry and subagents are all extensions written against this same interface; built-in features have no back door of their own.

The pages in this section follow the order in which you write an extension.

| Page | What it covers |
|---|---|
| [Your first extension](first-extension.md) | Write an extension from scratch, install it into an Agent and run it |
| [Registering tools and commands](tools-and-commands.md) | Add tools for the model and commands for the user |
| [Events](events.md) | Which events fire during a prompt, in what order, and what handlers can return |
| [Writing to the session](session-writes.md) | Add messages to the conversation, and make changes that affect only one request |
| [Background tasks](background-tasks.md) | Work that keeps running after a tool returns: how to register it, deliver its result and cancel it |
| [Services between extensions](services.md) | One extension offering a feature to another |
| [Lifecycle](lifecycle.md) | Setup, session start and end, cleanup, closing, and the host switching sessions |
| [When a handler throws](handler-errors.md) | Which errors are isolated, which ones fail the prompt, and where the host gets them |
| [Testing extensions](testing.md) | Test extensions without a key, using a scripted model |
| [Built-in extension packages](built-in.md) | What each extension package in the repository does |

## Related

- [Event reference](../reference/events.md): a condensed version for lookup.
- [The standard assembly](../embed/standard-assembly.md): how a host installs a set of extensions into an Agent.
- [Example: background build extension](../../../examples/extension/): all code in this section comes from here, and you can run it as is.
