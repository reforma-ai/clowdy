<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icon-light.svg">
    <img src="assets/icon-dark.svg" alt="Clowdy logo" width="96" height="96">
  </picture>
  <h1>Clowdy</h1>
  <p>Pronounced “cloudy” /ˈklaʊdi/</p>
  <p><strong>Build with a whole team of AI agents. Stay in control of everything.</strong></p>
  <p>Clowdy is an open-source Agentic Development Environment (ADE) that puts you in control of your agents, engineering process, Git worktrees and workspace — with the models and subscriptions you already use.</p>
  <p>This version works with Claude Code, Codex, Cursor, Kimi Code, OpenCode, Antigravity, GitHub Copilot CLI, Grok Build, Hermes Agent and Pi.</p>
  <p>macOS and Windows · <a href="./LICENSE">Apache 2.0</a></p>
  <p>
    <a href="https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-arm64.dmg"><strong>Download for Mac (Apple silicon)</strong></a> |
    <a href="https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-x64.dmg"><strong>Mac (Intel)</strong></a> |
    <a href="https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-Setup.exe"><strong>Windows</strong></a>
  </p>
</div>

![Clowdy workspace showing a chat, Git changes, tasks and agents](./assets/readme-workspace.png)

## More agents. More control. Less friction.

Running one coding agent is easy. Running a team of them across several projects without losing track of decisions, changes and responsibilities is a different challenge. That's why Clowdy exists.

- **Control your agents:** Choose providers and models, define roles, allocate work across subscriptions, and see what every agent is doing. Step in whenever you want.
- **Control the process:** Decide when agents should ask you for input, how they plan and review work, or when to let Autopilot take a job from start to finish. Keep responsibilities and progress visible through shared tasks.
- **Control your code:** Organize repositories inside Spaces, isolate parallel changes in worktrees, review the results and bring them together with integrated Git actions.
- **Control your workspace:** Keep your conversation in view, open the tools you need beside it, and configure how the app looks, behaves and notifies you.

And all of this is just convenient. Switch projects, inspect an agent's work, pull in terminal output, open a preview or merge a finished branch without juggling apps, tabs and terminal windows. The things you do dozens of times a day are right where you need them.

Clowdy gives you the freedom to delegate more work without giving up control of how your software gets built — and makes the everyday work genuinely enjoyable.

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

The table describes the development tree; some features require a newer desktop release. See the [feature changelog](./CHANGELOG.md) for recent additions.

| Feature | Description | Status |
| --- | --- | --- |
| Unified Agent Experience | Work with [supported agents](#supported-agents) through a consistent interface. | Available |
| Git Management | Manage commits, diffs, branches, stashes, merges and GitHub pull requests. Open GitLab merge requests in the browser. | Available |
| GitLab Integration | Native GitLab sign-in, repository publishing and merge request management. | In development |
| Worktree Management | Organize parallel development with connected chats, worktrees and repositories. | Available |
| Independent Task Chats | Agents can start local tasks in separate root chats with optional worktrees using `clowdy task start`. | Awaiting integration |
| Spaces | Group repositories, projects and working contexts into separate Spaces. | Available |
| Developer Tools | Browse and edit files, use a terminal and search across your work. | Available |
| Ask | Open side chats alongside your work, or ask about a specific message or selection. | Available |
| Built-in Browser | Browse with agents, preview responsive layouts and annotate pages with visual feedback. | Alpha |
| Computer Use | Give supported agents shared browser and local macOS application control through Clowdy. | Alpha |
| Voice Dictation | Compose prompts by speaking, with live offline transcription and microphone selection. | Available |
| Preview Servers | Start and stop development servers, run project commands and open configured links. | Available |
| Agent Orchestration | Build cross-provider teams with specialized roles, quota-aware delegation, shared tasks and inter-agent communication. | Available |
| Agent Workflows | Run recoverable, repeatable multi-agent workflows with parallel workers, structured results and visible activity. | Available |
| Task Management | Track work on a Kanban board or list with assignees, priorities, estimates, attachments, labels and dependencies. | Available |
| Agent Management | Install, sign in to and update supported agent CLIs; monitor usage limits and configure delegation roles. | Available |
| Spec-driven Development | Browse specifications, research, plans and documentation alongside tasks. | Available |
| Remote Execution | Connect to a self-hosted Linux server over SSH. | Preview |
| Team Collaboration | Self-hosted backends, shared Spaces, tasks and remote execution machines. | Preview |
| Scheduled Automations | Schedule unattended development work. | Planned |
| Software Factories | Pick up ready backlog tasks and turn them into working software automatically. | Planned |
| Mobile App | Monitor and manage ongoing development from your phone. | Future |

## What makes Clowdy different

### A polished interface, down to the smallest detail

Building software with agents should feel as good as the software you want to build. Clowdy takes its design inspiration from Linear: thoughtful typography, precise spacing, smooth transitions, responsive controls and consistent keyboard navigation. Every little interaction matters, from moving between chats to reviewing a diff or picking a model.

We care about how Clowdy feels just as much as what it can do. It's designed to be a beautiful, fast, genuinely pleasant app to spend your whole working day in.

Instead of turning every tool into another top-level tab, Clowdy gives your conversation a permanent home. Chats stay on the left, the conversation stays in the center, and dedicated panels on the right put Git changes, files, documents, the browser, the terminal and tasks within reach. Open what you need alongside the agent, then close it without losing your place. Keyboard shortcuts make switching between tools just as natural.

### Make Clowdy yours

A workspace should adapt to your habits, not the other way around. Clowdy gives you control over both its appearance and how it works:

- **Layout:** Choose your Space switcher layout, configure side rails, resize panels and decide what information appears beside or above your chats.
- **Appearance:** Pick your theme and even customize Clowdy's animated mascot.
- **Chat behavior:** Choose where new chats start, whether messages steer an active agent or queue for later, and how agent activity appears.
- **Notifications:** Decide which events deserve your attention, where activity is shown and which sounds play.
- **Agent behavior:** Set permissions, delegation roles, model preferences and Autopilot defaults.

Keep the essentials visible, hide the things you rarely need, and make the app feel like your own.

### Your agents. Your choice.

Bring the agents you already use and choose the right one for each task. Work with them in the same workspace, then hand context to another agent in a new chat when you want a different perspective. Your existing installations and subscriptions come with you.

### See what your agents are doing — and what they're spending

Let a dozen agents work while you focus on something else. Clowdy's activity overview shows who's working, which chats have new replies, and which agents need your attention — across all your Spaces. Jump directly into the relevant chat from the activity list or the native macOS menu bar indicator, even when you're working in another app. Choose which events trigger notifications or sounds so you never miss a completed task or a question that needs you.

See available subscription usage and reset times at a glance, alongside the context usage and measured prompt cache hit rate of supported agents. Clowdy also bundles RTK for agent sessions to reduce unnecessary terminal output in their context. It's easier to decide when to continue a conversation, compact it, or delegate work to another model.

### Give agents the right context, not another copy-paste

Mention files, documents, tasks and other conversations directly in the composer. Attach images, quote selected terminal output, code and chat messages, add Git diffs or bring the current browser page into your prompt. Your agent can find the relevant context without you having to repeat the project's entire history.

Quick Search takes you straight to a recent chat, document, file or matching line of code. Recall and edit earlier prompts with the arrow keys. If an agent needs a decision, answer its question directly in the chat, with the option to provide your own answer and attachments.

### Ask without losing your place

Open Ask beside your current chat to start a separate conversation, or select part of a message and ask about it. Keep multiple side chats open and dock the panel or let it float while you work.

### Browse alongside your agent

Open a site in Clowdy's built-in browser and work with an agent on the same page. The local browser alpha lets agents inspect pages and interact with them, shows their actions in chat and lets you take over when needed. Preview responsive layouts using device sizes, select an element or region to leave visual feedback, and keep a live browser preview beside the conversation.

Clowdy also provides local computer use as an alpha capability on macOS. Agents that can run Clowdy tools can interact with supported desktop applications and the browser without relying on a provider-specific computer-use integration. Browser and native app access are subject to permissions and platform limitations.

### Speak instead of typing

Dictate prompts directly in the composer with live, on-device speech recognition. Choose your microphone, review the transcription, and send it when ready. Speech recognition itself runs locally.

### Spaces, folders and worktrees — a whole new level of workspace management

A monorepo, a frontend and backend in separate repositories, or a dozen unrelated projects: organize them the way you actually work. Create a Space for each project and bring any number of local folders and Git repositories into it, wherever they live on disk.

- **Spaces** keep related chats, tasks, documents and repositories together. Switch between projects without interrupting agents already at work.
- **Folders** can be added, cloned and managed independently within a Space. Each Git repository has its own branches, changes and worktrees.
- **Worktrees** let you build several features in parallel without constantly switching branches or mixing uncommitted changes. Create and manage them directly in Clowdy, choose which one a new chat works in, and bring the changes together when they're ready.

You can see which agents are working where, jump straight to their changes and pull requests, and manage the entire development process from one window. Few things make working with multiple agents feel as natural as having a workspace built around them.

### Git, without the busywork

Clowdy makes everyday Git operations remarkably easy. The main action adapts to the state of your branch, so you don't have to remember a sequence of commands. One button can start a sync, fetch and integrate upstream changes, or bring a finished feature back into your main worktree.

- **Bring work together.** Merge a feature into the main worktree or merge changes from your base branch without leaving the current chat. Clowdy also supports syncing the resulting branch after a merge.
- **Stay up to date.** Fetch, pull, push, publish and sync from the same panel, with clear ahead/behind counts and progress.
- **Review and ship.** Inspect diffs and commit history, generate commit messages and pull request descriptions with AI, and create GitHub pull requests without switching apps.
- **Switch branches confidently.** Managed branch stashes preserve unfinished work so you can move between tasks and return to your changes later.

**Choose how you connect to GitHub.** Use native Git and the GitHub CLI (`gh`) by default, so you and your agents can work with your existing GitHub account and its permissions. Or opt into the GitHub App integration per repository, granting Clowdy access only to the repositories you select. App-scoped access applies to Clowdy's integrated GitHub operations; it does not restrict credentials already available to a local agent's shell.

It's a full Git workspace built into the place where you're already working with agents. GitLab repositories can open merge requests in the browser; native GitLab integration is in development.

### Your entire project, within reach

Browse and edit files, open a terminal in a chat's worktree, and search across chats, documents, files and code.

Start project commands and preview servers from the workspace, then open their URLs in the built-in browser. Chat Markdown also renders Mermaid diagrams.

For agent-first development, Clowdy replaces IDEs like VS Code and WebStorm: the code, commands and changes you need are right next to the agents doing the work.

### One goal. A whole team of agents.

Most coding agents can launch sub-agents within their own ecosystem. Clowdy takes orchestration across providers. Give one agent a goal and it can assemble a team of specialists, coordinate their work, and bring the results together. Imagine Codex implementing a feature, Claude reviewing the architecture, and another agent independently checking the result — all working on the same project.

- **Specialized roles.** Configure researchers, developers, reviewers, designers and your own roles, each with its own model pool, instructions and tool access. Agents can delegate work to the specialists best suited to the job.
- **Make the most of your subscriptions.** Clowdy can balance delegation across configured models and providers using available subscription limits and reset windows. When one agent is approaching its limit, another can take on the work.
- **Keep working when subscriptions reset.** If an agent hits a recognized usage limit, Clowdy can pause its work, wait for the quota to refill and resume automatically. Even if the entire team runs into subscription limits, you do not have to sit there waiting to restart every chat.
- **Agents that actually talk to each other.** Agents can discover other chats, read relevant conversations and send messages across the team when authorized, even outside the parent-child hierarchy. A shared, temporary coordination board lets them exchange discoveries, report progress and avoid stepping on each other's changes.
- **Full visibility.** Each delegated thread is a real chat. Open it to see its progress, inspect its decisions and outputs, or take over the conversation. Give independent workers their own worktrees when you need to keep changes separate.
- **No provider lock-in.** Hand off a conversation, even from a specific earlier answer, to a different model or provider. The new agent can pick up the work with the previous conversation as context, rather than starting from scratch.

### Multi-agent workflows, without the provider lock-in

For work that follows a repeatable pattern, Clowdy lets agents create and run scripted workflows using the providers and models you choose. Fan out research, run implementations in parallel, send them through independent review, collect structured results, or build a pipeline that moves each item through a series of stages.

Unlike a one-off prompt telling an agent to do everything, a workflow defines the actual sequence of work. Clowdy records every worker call and shows activity in the chat. If the daemon restarts, completed calls are preserved and the workflow can recover without repeating finished work. See the [workflow guide](./packages/system-skills/skills/workflows/SKILL.md).

### Better decisions, better software

In the default guided mode, Clowdy encourages agents to work like experienced engineers: investigate the existing project, ask you about meaningful design and scope decisions, agree on a plan for complex work, implement it, review the result and verify it. You decide what matters instead of having to micromanage how every change is made.

When you want to hand off the whole job, turn **Autopilot** on. The orchestrator can plan the work, delegate it, track tasks, review changes and carry the job through verification and delivery, stopping when it needs something only you can provide. You can still follow every step, steer a running agent or queue a follow-up.

The combination of a spec-driven process, independent review and visible task ownership makes Clowdy much more than a collection of chat windows.

### Know where the work stands

Tasks live alongside the agents doing the work. You and your agents share the same tasks, checklists and comments, with dependencies, responsibilities and completion criteria to keep larger efforts moving in order. When an agent hands off work or a conversation runs out of context, the task and its linked documents remain available. The next agent can see what was decided, what has been verified and what is still outstanding.

Follow progress on the Kanban board or filtered list. Assign tasks to people or AI members, attach files, set priorities and estimates, and link the chats and documents where the work happens. File attachments are currently supported for local tasks.

![Clowdy Tasks Kanban board with an open task and its completed sub-tasks](./assets/readme-tasks.png)

### Give good ideas a place to grow

Keep specifications, research, plans and technical documents close to the work they guide. The Docs view gathers documents across your Space, and tasks link to the files behind them, so decisions stay accessible as the work moves forward.

Clowdy is not tied to one framework. Briefback is particularly well integrated, with support for its plans, research and workflow. The Docs view also recognizes documents from Spec Kit, OpenSpec and Kiro, alongside Clowdy's own documents.

### Teach your agents how you work

Your engineering practices should travel with your project. Clowdy includes system skills that teach agents how to coordinate tasks, delegate, work with project tools and follow a delivery process. Browse and manage global and project-specific skills in Settings, and enable the ones that fit your workflow.

### No tracking. Your agents, your accounts.

Clowdy does not collect product analytics or track how you use the app. It is not an AI proxy: it communicates with your chosen agents through the Agent Client Protocol (ACP), using adapters where necessary, and those agents connect to their own providers. There is no Clowdy inference service between you and your agent.

Network access is used for functionality such as updates, Git hosting integrations, remote connections and the agent providers you choose. Your providers' own data policies still apply.

### Never stop coding — even when your laptop is closed

Run Clowdy on a remote Linux machine and connect to it from your desktop app. Your agents, chats, worktrees and terminals live on the server, not on the laptop you're using to supervise them. Start a job, close your laptop, and reconnect from Clowdy later to follow its progress and continue where you left off.

Use managed SSH connections to your own server, or pair execution machines with a self-hosted collaboration backend and share Spaces and tasks with your team. You choose where your work runs, which machines are accessible and which agents to use.

Remote execution and team collaboration are currently in preview; end-to-end remote operation and cross-device workflows are not yet fully verified. See the [Linux server guide](./apps/daemon/server/README.md) to get started.

On the roadmap:

- **Scheduled automations — planned:** Schedule unattended development work.
- **Software factories — planned:** Let agents pick up ready tasks from the backlog and turn them into working software automatically.
- **Mobile app — future:** Follow progress and manage ongoing development from your phone.

## Supported agents

This source tree supports **Claude Code, Codex, Cursor, Kimi Code, OpenCode, Antigravity, GitHub Copilot CLI, Grok Build, Hermes Agent and Pi**. Agent availability may differ in the latest release. To request another agent, [open an issue](https://github.com/reforma-ai/clowdy/issues/new).

Clowdy connects to locally installed agents through the Agent Client Protocol (ACP), using adapters where needed. Bring your existing agent installation and account or subscription. Capabilities and permissions vary by agent; for example, Pi does not ask for approval before running commands or changing files. You can also register a custom ACP agent through the daemon.

Clowdy can help install and update supported agent CLIs, guide sign-in and show available account usage limits. Configure delegation roles and model pools for different kinds of work.

Agents can run locally or on a connected execution host and keep working after you close the desktop window. Your prompts and code still go to the provider of the agent you choose.

## Built with Clowdy

Clowdy is developed using Clowdy itself. We use its agents, tasks, worktrees, Git tools and review workflows to build the app every day. The features you see here come from the problems we run into while using it to ship real software.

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

I'm building Clowdy because I want to work with more agents without feeling like I've handed over control of my project. I want to choose the agents, shape how they work, understand what they're doing, manage their changes, and make the workspace feel like mine. And I want all of that to feel easy, even on an ordinary day when I’m only working with one agent. Clowdy is the development environment I wanted for that.

If you like Clowdy, you might also want to check out [Reforma](https://reforma.ai), our AI-powered platform for building web projects.
