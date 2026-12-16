---
title: Playground
aside: false
editLink: false
---

# Playground

This page runs the tau kernel in your browser. The model is a scripted stand-in from `@yophon/tau-kernel/testing`: it answers the n-th request with the n-th reply of a script, so nothing is sent over the network and no key is needed.

Each scenario runs twice, side by side: once with the [lightweight loop](embed/loop.md), which has no extensions, and once with the default [`Agent`](embed/index.md). Where the two differ (retries, approvals), the difference is the point.

<TauPlayground lang="en" />

## What to read next

- [Quickstart](guide/quickstart.md): the same kernel in your own project, with a real model.
- [Choosing an entry point](guide/entry-points.md): when the lightweight loop is enough and when you want the `Agent`.
- [Testing](embed/testing.md): the scripted model this page uses, in your own tests.
