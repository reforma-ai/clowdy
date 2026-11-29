<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icon-light.svg">
    <img src="assets/icon-dark.svg" alt="Clowdy logo" width="96" height="96">
  </picture>
  <h1>Clowdy</h1>
  <p><strong>Stay in control of development with a team of agents.</strong></p>
  <p>Clowdy is an open-source Agentic Development Environment (ADE) that brings agents, tasks, worktrees and project files together so you can move faster and see what everyone is working on.</p>
  <p>macOS and Windows · <a href="./LICENSE">Apache 2.0</a></p>
</div>

![Clowdy workspace showing tasks, agents and task details](./assets/readme-workspace.png)

## Your development, in view

Clowdy organizes your work into Spaces, with the folders, repositories, worktrees, chats and tasks that belong together. See which worktree a chat uses, follow its agents and their threads, and inspect the files and changes they work on. Tasks keep goals, dependencies and progress visible across the work.

Give Clowdy a goal and let an orchestrator coordinate the work. It can break the goal into tasks, delegate to other agents and review their work. Run work in parallel while you follow each thread, steer the agents and decide where to focus.

With **Autopilot** on, the orchestrator makes decisions within your request and works independently. If it stops with unfinished work linked to the chat, Clowdy can prompt it to continue. It may still need you for things only you can provide, such as an account or a missing decision. Turn Autopilot off to be consulted on significant product and scope decisions.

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
| Unified Agent Experience | Work with Claude Code, Codex and Cursor through a consistent interface. | Available |
| Git Management | Manage commits, diffs, branches, merges and pull requests without leaving the app. | Available |
| Worktree Management | Organize parallel development with connected chats, worktrees and repositories. | Available |
| Spaces | Group repositories, projects and working contexts into separate Spaces. | Available |
| Developer Tools | Browse and edit files, use a terminal and search across your work. | Available |
| Agent Orchestration | Delegate work to accessible child threads and let agents collaborate on complex tasks. | Available |
| Task Management | Track work with integrated tasks, dependencies, checklists and a Kanban board. | Available |
| Autopilot | The orchestrator makes decisions, and Clowdy can prompt it to continue unfinished work. | Available |
| Spec-driven Development | Browse specifications, research, plans and documentation alongside tasks. | Available |
| Remote Execution | Run agents on your own remote server while your computer is offline. | Coming next |
| Automations & Workflows | Automate repetitive development processes and define reusable agent workflows. | Planned |
| Software Factories | Pick up ready backlog tasks and turn them into working software automatically. | Planned |
| Mobile App | Monitor and manage ongoing development from your phone. | Future |

## What makes Clowdy different

### An interface you'll enjoy working in

Inspired by Linear, Clowdy keeps navigation fast and interactions consistent. Use keyboard shortcuts to move between chats, tasks, files and changes without losing your place.

### Your favorite agents, together

Choose the agent that suits each task without moving between applications. Work with Claude Code, Codex and Cursor in the same workspace, and hand a conversation to another agent when you need a different perspective.

### Git and worktrees done right

Clowdy replaces your Git client. Review diffs and commits, create branches, merge changes and work with pull requests in the app.

Chats are connected to repositories and worktrees, so you can see which code belongs to which conversation. Run work in parallel while keeping changes separate and easy to review.

### Everything in its place

Spaces bring the repositories and folders for a project or area of work together, even when they live in different locations. Browse and edit files, open terminals in a chat's worktree, and use Quick Search to find chats, documents, files and code.

For agent-first development, Clowdy replaces IDEs like VS Code and WebStorm: browse and edit files, run commands, and review changes without switching apps.

### A team of agents for your task

Give an agent a goal and let it delegate independent pieces to child threads, each with its own agent, context and, when needed, worktree. One agent can implement a change while another reviews it. Open any thread to follow its work or talk to the agent directly; each reports back to the parent.

Steer a running agent or queue a follow-up message. Switch Autopilot off when you want to weigh in on significant decisions.

### Tasks are part of the development process

Tasks live alongside the agents doing the work. They help preserve context, keep work focused and coordinate dependencies as a larger goal moves forward. Agents and people can work with the same tasks, checklists and comments.

Follow progress on the Kanban board, then open the relevant task or conversation when you want more detail instead of checking every chat for updates.

### Built for spec-driven development

Keep specifications, research, plans and technical documents close to the work they guide. The dedicated Docs view gathers documents across your Space, and tasks can link to the files behind them.

Clowdy is not tied to one framework. Briefback is particularly well integrated, with support for its plans, research and workflow. The Docs view also recognizes documents from Spec Kit, OpenSpec and Kiro, alongside Clowdy's own documents.

### Development that doesn't stop — coming soon

These features are not available yet:

- **Remote execution — coming next:** Run the daemon on your own server so agents can continue working while your computer is offline.
- **Automations and workflows — planned:** Automate repetitive development work and define reusable workflows for your agents.
- **Software factories — planned:** Let agents pick up ready tasks from the backlog and turn them into working software automatically.
- **Mobile app — future:** Follow progress and manage ongoing development from your phone.

## Supported agents

Clowdy currently supports **Claude Code, Codex and Cursor**. To request another agent, [open an issue](https://github.com/reforma-ai/clowdy/issues/new).

Clowdy connects to locally installed agents through the Agent Client Protocol (ACP), using adapters where needed. Bring your existing agent installation and account or subscription; provider capabilities vary. You can also register a custom ACP agent through the daemon.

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
