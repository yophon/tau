# Embedding

These pages explain how to put a tau agent inside your own program. Here your program is called the **host**: it creates the agent, passes user input to it, reads the events it produces to update the UI, and decides which tools it can use and which resources it can access.

If you have not run any example yet, start with [Quick start](../guide/quickstart.md). If you have not decided how to integrate, read [Choosing an entry point](../guide/entry-points.md) first. Apart from [The lightweight loop](loop.md) and [Composing your own parts](compose.md), every page in this section covers the default `Agent`.

## A complete example

`examples/embed/` is a notes assistant embedded in a command-line program, and most of the code on these pages comes from it. It includes custom tools, approval before deletion, streaming output, sessions that are saved and can be resumed, retries on failure, and cancellation with Ctrl+C. It runs without an API key: a script stands in for both the model and the user's key presses:

```bash
node examples/embed/main.ts
```

The demo keeps its notes and sessions in a temporary directory and deletes it at the end, leaving no files behind. With `--live`, it connects to your own model and starts a real interactive conversation. In that case set the environment variables `TAU_BASE_URL` and `TAU_MODEL` first (plus `TAU_API_KEY` for services that need a key); if they are missing, the program reports an error and exits. In interactive mode the notes and sessions are saved in `tau-example-notes` under the system temporary directory, and the next start picks them up again.

| File | What it contains |
|---|---|
| `main.ts` | The entry point. Without arguments it runs the demo; with `--live` it starts an interactive conversation |
| `notes.ts` | Three custom tools |
| `approval.ts` | The approval prompt |
| `session.ts` | Opens the most recent session, or creates one if there is none |
| `assistant.ts` | Assembles the parts above into an agent and turns its events into terminal output |
| `terminal.ts`, `demo.ts` | Terminal input and output, and the script for the demo |
| `assistant.test.ts` | Tests this host without an API key |

## What embedding involves

The tasks are listed in the usual order. Almost every host needs the first three; pick from the rest as needed.

| Order | Task | Page |
|---|---|---|
| 1 | Give the model tools: arguments, return values, progress, cancellation, concurrency | [Custom tools](tools.md) |
| 2 | Decide which tool calls need the user's permission first. An `Agent` constructed on its own has no approval, and every valid call runs without asking | [Approvals](approvals.md) |
| 3 | Read events and tell whether a prompt succeeded, failed or was cancelled | [When things go wrong](errors.md) |
| 4 | Save the conversation, continue it after a restart, and go back to an earlier point to try again | [Saving and resuming sessions](sessions.md) |
| 5 | Retry automatically when a request fails, and compact automatically when the conversation gets too long | [Retries and compaction](reliability.md) |
| 6 | Cancel a run, send steering messages during a run, queue follow-up messages, keep a run going after the window closes | [Run control](control.md) |
| 7 | Make a prompt return a value that matches a JSON Schema instead of text | [Structured output](structured-output.md) |
| 8 | Test your host without an API key | [Testing your host without an API key](testing.md) |

Items 2 and 5 are extensions. You can install them one at a time or all at once. Saving sessions (item 4) is not among them: whether or not you use the standard assembly, the host passes `session` to the agent itself:

| Page | What it covers |
|---|---|
| [The standard assembly](standard-assembly.md) | `createAssembly()` installs compaction, approval, retries and optional subagents in the right order |

The other two ways to integrate:

| Page | What it covers |
|---|---|
| [The lightweight loop](loop.md) | The host keeps the messages itself and uses one function to run a question and answer or a stretch of the tool loop |
| [Composing your own parts](compose.md) | Replace the loop, the session log or the tool executor |

## Things to know first

- **An `Agent` constructed on its own has no approval, retries or compaction.** All three are extensions. Without approval, the kernel only checks that the tool exists and the arguments are valid, and every call that passes runs without asking. So install approval before you give the agent tools that write files or run commands.
- **Failed requests usually do not throw.** A failed request becomes a reply whose `stopReason` is `"error"`, and the run ends normally. After the loop that reads events ends, the host looks at the last reply to judge the outcome; see [When things go wrong](errors.md).
- **Leaving a `for await` loop early cancels the run.** To keep a run going whether or not the UI is reading events, use `startPrompt()`; see [Run control](control.md#continuing-after-the-ui-closes).
- **An agent does one thing at a time.** The agent becomes idle and ready for the next prompt only after the `for await` loop that reads events ends. If you start a prompt before the previous one has finished, the second one throws `TauError("busy")`; see [Run control](control.md#only-one-run-at-a-time).

## Related

- [Quick start](../guide/quickstart.md)
- [Choosing an entry point](../guide/entry-points.md)
- [Event reference](../reference/events.md)
- [Package index](../reference/packages.md)
- [Writing extensions](../extensions/index.md)
