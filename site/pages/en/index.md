---
layout: home
title: tau
titleTemplate: An agent kernel made to be embedded
hero:
  name: tau
  text: An agent kernel made to be embedded
  tagline: Plain ECMAScript, zero runtime dependencies. You bring the model, the tools and the rules; the kernel runs the loop.
  actions:
    - theme: brand
      text: Quickstart
      link: /guide/quickstart
    - theme: alt
      text: Try it in the browser
      link: /playground
    - theme: alt
      text: GitHub
      link: https://github.com/yophon/tau
features:
  - title: Runs where JavaScript runs
    details: The kernel touches no host API. Give it a model transport and a platform, and the same loop runs in Node.js, browsers, React Native, WeChat mini-programs and a bare QuickJS engine.
    link: /platforms/support
    linkText: Platform support
  - title: Three ways in
    details: A lightweight loop for a host that keeps its own messages, the default Agent with sessions and extensions, or your own parts in place of the kernel's.
    link: /guide/entry-points
    linkText: Choosing an entry point
  - title: A predictable order
    details: Tool calls of one reply are checked one at a time, run in parallel, and written to the session in the order the model gave, whichever finishes first.
    link: /embed/tools
    linkText: Tools
  - title: The rest is extensions
    details: Approvals, retries and model fallback, compaction, subagents, MCP, skills and memory are packages outside the kernel. Install the ones you want, or write your own.
    link: /extensions/
    linkText: Writing extensions
  - title: Testable without a key
    details: A scripted model ships with the kernel, so your tools, approvals and retries are tested offline with the same answers every time. Every example in these pages runs without an API key.
    link: /embed/testing
    linkText: Testing
  - title: A coding agent on top
    details: The repository also holds a terminal coding agent built on the kernel, with sessions, approvals, MCP, LSP, subagents, hooks and a resident server for editors and other devices.
    link: /cli/
    linkText: CLI
---

## A complete example

One custom tool, one agent, one prompt. The model is a scripted stand-in, so no key is needed.

<!-- inject: examples/embed/bare-agent.ts#bare-agent -->

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
node examples/embed/bare-agent.ts
```

<!-- inject: examples/embed/bare-agent.expected.txt -->

The [playground](playground.md) runs the same kernel in this browser tab. To use your own model and add approvals and a saved session, continue with the [quickstart](guide/quickstart.md).

## Status

- **This is a development version.** These pages describe the code in the repository at the commit shown in the footer. The `@yophon/tau-*` packages on npm are an earlier release with different interfaces, and only some of the packages were published; for now, use tau from the repository as the [quickstart](guide/quickstart.md) shows.
- **Environments are verified to different depths.** Node 22 and 24 run the full test suite in CI; browsers and two generations of QuickJS run smoke scripts in CI; React Native and WeChat mini-programs are verified up to the adapter and the bundle, not on a device. See [platform support](platforms/support.md).
- **Which common protocols it implements** (MCP, editor integration, skills, instruction files and others), and how far, is listed in [protocol support](reference/protocols.md).
