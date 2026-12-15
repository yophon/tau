# Internals

This section is for maintainers and contributors to tau: how the code is organized, why it is designed this way, and what process a change goes through. If you only use tau, you do not need to read it.

Pages in this section keep phase numbers (P plus a number) and decision numbers (D plus a number). They refer to phases in the [roadmap](../../roadmap.md) (Chinese) and entries in the [decision log](../../decisions.md) (Chinese). The roadmap, the decision log, and the per-phase specs are available only in Chinese.

| Page | What it covers |
|---|---|
| [Development guide](development.md) | Commands, hard rules, the workflow for each phase, how to write tests |
| [Architecture](architecture.md) | The current architecture by package and module, code maps, glossary |
| [Kernel walkthrough](kernel.md) | The steps a prompt goes through inside the kernel, and where to start reading the source |
| [Baseline](baseline.md) | Timings for startup, replies, the resident server, and long sessions, and how they were measured |
| [On-device acceptance checklist](device-acceptance.md) | Scenarios that automation cannot cover and that a person has to check in a real terminal or on a real device |

## Related

- [Roadmap](../../roadmap.md)
- [Decision log](../../decisions.md)
- [Phase specs](../../specs/) (Chinese)
