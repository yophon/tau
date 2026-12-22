# @yophon/tau-ext-resources

An extension that loads skills (`SKILL.md` files) and prompt templates from directories and tells the model which skills exist.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it to let the people who use your agent extend it with Markdown files instead of code. A skill is a set of instructions for one kind of task, with a name and a description. The extension lists every skill's name, description and file location in the system prompt, and the model reads the file when a task matches, so the agent also needs a tool that reads files, such as `read` from [`@yophon/tau-tools`](../tools/README.md). A prompt template is a Markdown file that becomes a slash command; its text, with the command's arguments filled in, is sent as the user's message.

The file formats follow pi's skills and prompt templates. The `tau` command line already includes this extension. Install it yourself when you build your own host and want the same files to work there.

## Runs on

Pure ECMAScript: it runs wherever the kernel runs. It reads files through `ctx.capabilities.fs`, which the host passes as `capabilities.fs` when it creates the `Agent`; without a file system nothing is loaded. Slash commands (`/skills`, `/skill:<name>`, one per template) are registered only on a host that has commands, see [`@yophon/tau-host-ext`](../host-ext/README.md).

Runtime dependencies: `@yophon/tau-kernel` and `@yophon/tau-host-ext`.

## Install

npm has `@yophon/tau-ext-resources@0.2.0`, which was built from older code than this repository holds; this page describes the repository. Until a newer version is published, install from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-resources
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once a current version is on npm:

```bash
npm install @yophon/tau-ext-resources
```

## Usage

First a skill, saved as `skills/release-notes/SKILL.md` in the directory you run from:

```md
---
name: release-notes
description: Write release notes from the commits since the last tag.
---

List the commits since the last tag and group them by kind.
```

Then an agent that loads it. The file system comes from `@yophon/tau-host-node`; the model is scripted, so no API key is needed.

```ts
import { createResourcesExtension } from "@yophon/tau-ext-resources";
import { NodeFileSystem } from "@yophon/tau-host-node";
import { Agent, defaultPlatform, ExtensionRegistry, getCurrentSystemPrompt } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// Load the skills under ./skills only; without includeDefaults the conventional directories load too.
const resources = createResourcesExtension({ skillPaths: ["skills"], includeDefaults: false });
const extensions = await ExtensionRegistry.load([resources], { strict: true });
const transport = scriptedTransport(["Hello."]);
const capabilities = { fs: new NodeFileSystem(process.cwd()) }; // the extension reads files through this
const model = { id: "scripted" };
const agent = new Agent({ platform: defaultPlatform(), model, transport, extensions, capabilities });

for await (const _ of agent.prompt("Hi"));
console.log(getCurrentSystemPrompt(transport.requests[0].messages)); // what the model was told about skills
```

It prints the section added to the system prompt: a short instruction and an `<available_skills>` list with the name, description and absolute path of `release-notes`.

## Exports

| Export | What it is |
| --- | --- |
| `createResourcesExtension()` | The extension. A second copy in the same registry does nothing |
| `ResourcesExtensionOptions` | `skillPaths` and `promptPaths` (explicit files or directories, always loaded), `includeDefaults` (`false` skips the conventional directories), `defaultSkillPaths` and `defaultPromptPaths` (the host's own conventional directories), `configuredSkillPaths`, `configuredPromptPaths`, `noSkills` and `noPrompts` (`true`, or a function that returns it: only the explicit paths load), `skillCommands` |
| `loadSkills()`, `loadPromptTemplates()` | Reading skills and templates from a `FileSystem` without the extension; each returns the items and the warnings |
| `Skill`, `PromptTemplate`, `ResourceDiagnostic` | The loaded items, and a warning about a file that could not be used |
| `formatSkillsForSystemPrompt()` | The system prompt section for a list of skills |
| `formatSkillInvocation()`, `formatPromptTemplateInvocation()` | The user message that `/skill:<name>` and a template command send |
| `ResourcesDiscoverEvent`, `runResourcesDiscover()` | The `resources_discover` event this extension defines: another extension subscribes to it to contribute skill and template directories |

## Documentation

- [Skills and instruction files in the CLI](../../docs/en/cli/skills.md): the file formats, the conventional directories, project trust
- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [Events](../../docs/en/extensions/events.md): how an extension subscribes to an event another extension defines
- [All packages](../../docs/en/reference/packages.md)
