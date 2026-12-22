---
layout: home
title: tau
titleTemplate: An agent kernel made to be embedded
hero:
  name: tau
  text: An agent kernel for your own program
  tagline: Give it a model and a few functions, and it has the model call them, step by step, until the job is done. No dependencies; the same code runs on a web page, a server, a phone and a bare QuickJS.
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
---

![Four traits of tau: it starts at 8 KB with no dependencies; it runs anywhere JavaScript runs; the model, tools, approvals, storage and even the loop can be replaced with your own; a conversation can go back to an earlier message and branch](/images/tau.svg)

Which model, which tools, what needs a person's approval and where conversations are stored are up to your program. Approvals, retries, compaction, subagents and MCP are separate [extension packages](extensions/index.md), added when you need them; without the approval package, whatever the model calls simply runs.

## Try it

No key needed: the model here answers from a script.

<!-- inject: examples/embed/bare-agent.ts#bare-agent -->

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
node examples/embed/bare-agent.ts
```

<!-- inject: examples/embed/bare-agent.expected.txt -->

The [playground](playground.md) runs the same kernel in this browser tab. To use your own model and add approvals and a saved session, continue with the [quickstart](guide/quickstart.md).

## Architecture

![The architecture of tau: your program calls prompt() and reads events; extensions attach to the hooks of the kernel; the kernel loop turns the session log into a context, asks the model, runs tools and writes the results back; below are four interfaces, SessionStore, ChatTransport, Tool and Platform, with the implementations provided for them](/images/architecture.svg)

The kernel never touches the network, files or a model protocol itself. They all come in through the four interfaces at the bottom, so changing the environment or the model service does not change the kernel. Approvals, compaction and the like are extensions on the kernel's hooks, written against the same interface as your own.

## Status

- **This is a development version.** These pages describe the code in the repository at the commit shown in the footer. The `@yophon/tau-*` packages on npm are an earlier release with different interfaces, and only some of the packages were published; for now, use tau from the repository as the [quickstart](guide/quickstart.md) shows.
- **Environments are verified to different depths.** Node 22 and 24 run the full test suite in CI; browsers and two generations of QuickJS run smoke scripts in CI; React Native and WeChat mini-programs are verified up to the adapter and the bundle, not on a device. See [platform support](platforms/support.md).
- **Which common protocols it implements** (MCP, editor integration, skills, instruction files and others), and how far, is listed in [protocol support](reference/protocols.md).
