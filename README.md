<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icon-light.svg">
    <img src="assets/icon-dark.svg" alt="Clowdy logo" width="96" height="96">
  </picture>
  <h1>Clowdy</h1>
  <p>Pronounced “cloudy” /ˈklaʊdi/</p>
  <p><strong>The best desktop workspace for building software with agents.</strong></p>
  <p>Clowdy is an open-source Agentic Development Environment (ADE) where you can run a team of coding agents with your own accounts and subscriptions, alongside your code, Git, tasks and documents.</p>
  <p>This version works with Claude Code, Codex, Cursor, Kimi Code, OpenCode, Antigravity, GitHub Copilot CLI, Grok Build, Hermes Agent and Pi.</p>
  <p>macOS and Windows · <a href="./LICENSE">Apache 2.0</a></p>
</div>

![Clowdy workspace showing a chat, Git changes, tasks and agents](./assets/readme-workspace.png)

## Installation

On macOS, run in a terminal:

```sh
curl -fsSL https://reforma-ai.github.io/clowdy/install.sh | bash
```

On Windows, run in PowerShell:

```powershell
irm https://reforma-ai.github.io/clowdy/install.ps1 | iex
```

The installer downloads the latest release and checks its checksum. To install manually, download the latest build:

- [macOS — Apple silicon](https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-arm64.dmg)
- [macOS — Intel](https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-x64.dmg)
- [Windows](https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-Setup.exe)

See [GitHub Releases](https://github.com/reforma-ai/clowdy/releases/latest) for release notes and other files.

Install and sign in to a supported coding agent, then open Clowdy. Add a Space with one or more local folders, choose an agent and start a chat. You can select a worktree and turn Autopilot on or off in the composer.

## Features

| Feature | Description | Status |
| --- | --- | --- |
| Unified Agent Experience | Work with [supported agents](#supported-agents) through a consistent interface. | Available |
| Git Management | Manage commits, diffs, branches, merges and pull requests without leaving the app. | Available |
| Worktree Management | Organize parallel development with connected chats, worktrees and repositories. | Available |
| Spaces | Group repositories, projects and working contexts into separate Spaces. | Available |
| Developer Tools | Browse and edit files, use a terminal and search across your work. | Available |
| Ask | Open side chats alongside your work, or ask about a specific message or selection. | Available |
| Built-in Browser | Open sites alongside your chat and let an agent navigate and interact with them. | Alpha |
| Agent Orchestration | Delegate work to accessible child threads and let agents collaborate on complex tasks. | Available |
| Agent Workflows | Coordinate repeatable multi-agent work with scripts run by an agent through the Clowdy CLI. | Available |
| Task Management | Track work with integrated tasks, dependencies, checklists and a Kanban board. | Available |
| Spec-driven Development | Browse specifications, research, plans and documentation alongside tasks. | Available |
| Remote Execution | Run agents on your own remote server while your computer is offline. | Coming next |
| Scheduled Automations | Schedule unattended development work. | Planned |
| Software Factories | Pick up ready backlog tasks and turn them into working software automatically. | Planned |
| Mobile App | Monitor and manage ongoing development from your phone. | Future |

## What makes Clowdy different

### A workspace worthy of the work

Building software with agents should feel as good as the software you want to build. Inspired by Linear, Clowdy keeps navigation fast and interactions consistent. Move between chats, tasks, files and changes with keyboard shortcuts, without losing your place.

### Your agents. Your choice.

Bring the agents you already use and choose the right one for each task. Work with them in the same workspace, then hand context to another agent in a new chat when you want a different perspective. Your existing installations and subscriptions come with you.

### Ask without losing your place

Open Ask beside your current chat to start a separate conversation, or select part of a message and ask about it. Keep multiple side chats open and dock the panel or let it float while you work.

### Browse alongside your agent

Open a site in Clowdy's built-in browser and work with an agent on the same page. The local browser alpha lets agents inspect pages and interact with them, shows their actions in chat and lets you take over when needed. Availability may differ in the latest release.

### Give every agent room to work

Run parallel work in separate worktrees, with chats connected to the places they work in. See which changes belong to which worktree and bring them together when they're ready.

Clowdy replaces your Git client: review diffs and commits, create branches, merge changes and work with pull requests without leaving the app.

### Your entire project, within reach

Bring the repositories and folders for a project together in a Space, even when they live in different locations. Browse and edit files, open a terminal in a chat's worktree, and search across chats, documents, files and code.

For agent-first development, Clowdy replaces IDEs like VS Code and WebStorm: the code, commands and changes you need are right next to the agents doing the work.

### One goal. A team of agents.

Give an agent a goal and let it delegate independent work to child threads, each with its own agent, context and, when needed, worktree. One can build while another reviews. Each reports back to the parent, and you can open any thread to follow along or step in.

Turn **Autopilot** off to weigh in on significant decisions, or on to let agents proceed independently and involve you when needed. Steer a running agent or queue a follow-up whenever you have something to add.

For repeatable multi-agent work, agents can run scripted workflows that coordinate workers and record their results. Workflows can resume after a daemon restart; running calls may be retried. See the [workflow guide](./packages/system-skills/skills/workflows/SKILL.md).

### Know where the work stands

Tasks live alongside the agents doing the work. You and your agents share the same tasks, checklists and comments, with dependencies to keep larger efforts moving in order.

Follow progress on the Kanban board and open a task or conversation when you want the details. The context stays with the work.

![Clowdy Tasks Kanban board with an open task and its completed sub-tasks](./assets/readme-tasks.png)

### Give good ideas a place to grow

Keep specifications, research, plans and technical documents close to the work they guide. The Docs view gathers documents across your Space, and tasks link to the files behind them, so decisions stay accessible as the work moves forward.

Clowdy is not tied to one framework. Briefback is particularly well integrated, with support for its plans, research and workflow. The Docs view also recognizes documents from Spec Kit, OpenSpec and Kiro, alongside Clowdy's own documents.

### Development that doesn't stop — coming soon

These features are not available yet:

- **Remote execution — coming next:** Run the daemon on your own server so agents can continue working while your computer is offline.
- **Scheduled automations — planned:** Schedule unattended development work.
- **Software factories — planned:** Let agents pick up ready tasks from the backlog and turn them into working software automatically.
- **Mobile app — future:** Follow progress and manage ongoing development from your phone.

## Supported agents

This source tree supports **Claude Code, Codex, Cursor, Kimi Code, OpenCode, Antigravity, GitHub Copilot CLI, Grok Build, Hermes Agent and Pi**. Agent availability may differ in the latest release. To request another agent, [open an issue](https://github.com/reforma-ai/clowdy/issues/new).

Clowdy connects to locally installed agents through the Agent Client Protocol (ACP), using adapters where needed. Bring your existing agent installation and account or subscription. Capabilities and permissions vary by agent; for example, Pi does not ask for approval before running commands or changing files. You can also register a custom ACP agent through the daemon.

Agents run locally and can keep working after you close the desktop window. Your prompts and code still go to the provider of the agent you choose.

## Development and license

To run Clowdy from source, install [Bun](https://bun.sh) 1.4+, Node.js 22.12+, Git and a supported, signed-in agent. From a checkout:

```sh
bun install
./clowdy dev
```

On Windows, use `bun run clowdy dev`. To build an unpacked app, run `./clowdy build` (or `bun run clowdy build` on Windows); the result is in `apps/desktop/release/`. See the [development guide](./DEVELOPING.md) for builds, tests and project architecture.

Clowdy is licensed under the [Apache License 2.0](./LICENSE). See [NOTICE](./NOTICE) and [third-party licenses](./THIRD-PARTY-LICENSES.md) for attribution. The Clowdy name and logo are not licensed under Apache 2.0; see [TRADEMARKS.md](./TRADEMARKS.md).

## About the author

Hi, I'm [Maksim Kachurin](https://github.com/kachurun), the creator of Clowdy and co-founder of Reforma.

I'm building Clowdy because I wanted a better way to develop software with AI agents — a workspace that's powerful enough for complex engineering tasks, but still feels fast, simple and enjoyable to use.

If you like Clowdy, you might also want to check out [Reforma](https://reforma.ai), our AI-powered platform for building web projects.
