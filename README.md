<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icon-light.svg">
    <img src="assets/icon-dark.svg" alt="Clowdy logo" width="96" height="96">
  </picture>
  <h1>Clowdy</h1>
  <p>Pronounced “cloudy” /ˈklaʊdi/</p>
  <p><strong>Build with a whole team of AI agents. Stay in control of everything.</strong></p>
  <p>Clowdy is an open-source Agentic Development Environment (ADE). Orchestrate agents across providers, manage parallel development, and stay in control of your entire engineering process — using the models and subscriptions you already have.</p>
  <p>Works with Claude Code, Codex, Cursor, Kimi Code, OpenCode, Antigravity, GitHub Copilot CLI, Grok Build, Hermes Agent, Pi and Oh My Pi (omp).</p>
  <p>macOS and Windows · <a href="./LICENSE">Apache 2.0</a></p>
  <p>
    <a href="https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-arm64.dmg"><strong>Download for Mac (Apple silicon)</strong></a> |
    <a href="https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-x64.dmg"><strong>Mac (Intel)</strong></a> |
    <a href="https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-Setup.exe"><strong>Windows</strong></a>
  </p>
</div>

![Demo workspace showing active development chats, agent activity, tasks and worktree information](./assets/readme-workspace.png)

## More agents. More control. Less friction.

Running one coding agent is easy. Running a whole team across several projects without losing track of decisions, changes and responsibilities is a different challenge. That's why Clowdy exists.

- **Control your agents:** Pick providers, models and roles. Delegate, monitor and steer their work. Enable fast mode in supported chats.
- **Keep context across agents:** One memory shared by Claude, Codex and every other agent, and a chat that can move to another provider mid-conversation without losing its history (awaiting integration).
- **Control the process:** Define how agents plan, review and deliver. Decide when they need your input.
- **Control your code:** Organize repositories and worktrees, review changes and merge them when ready.
- **Control your workspace:** Make the layout, notifications and behavior your own.

And it all feels effortless: the tools you use dozens of times a day are right beside the conversation, not scattered across apps and terminal windows.

## Installation

On macOS, run in a terminal:

```sh
curl -fsSL https://reforma-ai.github.io/clowdy/install.sh | bash
```

On Windows, run in PowerShell:

```powershell
irm https://reforma-ai.github.io/clowdy/install.ps1 | iex
```

The installer downloads the latest release and checks its checksum. You can also use the download links above, browse [GitHub Releases](https://github.com/reforma-ai/clowdy/releases/latest), or follow the [installation guide](./INSTALL.md) for macOS, Windows, Linux servers, and building from source.

Open Clowdy, install or sign in to a supported agent, add a Space with your project folders, and start a chat. Choose a worktree and turn Autopilot on or off in the composer.

## What makes Clowdy different

### One goal. A whole team of agents.

Give one agent a goal and let it assemble a cross-provider team. Imagine Codex implementing a feature, Claude reviewing the architecture and a third agent independently checking the result.

- **Specialized roles:** Configure researchers, developers, reviewers, designers or your own specialist roles, with model pools, instructions and tool access.
- **Make the most of your subscriptions:** Balance delegation across providers based on available usage limits and reset windows, with an optional preference for the parent chat’s provider. When supported agents hit a recognized quota limit, Clowdy can wait for it to reset and resume their work automatically.
- **Agents that actually talk to each other:** Agents can discover other chats, read relevant conversations and exchange messages when authorized. A temporary shared coordination board helps them share findings, track activity and avoid overlapping changes.
- **Full visibility:** Each delegated thread is a real chat. See its decisions and outputs, steer it directly, or give it a separate worktree.
- **Readable shell activity (awaiting integration):** See Git operations, code searches, file reads and project checks in chat. Expand a row for the original command and output, including for calls that run several commands together.
- **Forked threads (awaiting integration):** With a provider that supports chat forks, an agent can start a thread with the conversation through a selected answer and give it a new assignment.
- **No provider lock-in:** Hand off a conversation to a different model or provider, even from an earlier answer, without starting from scratch.
- **Refresh context after inactivity (awaiting integration):** Set a token threshold to continue a large idle chat in a fresh session with access to earlier messages.

![Demo of opening delegated Codex and Claude agent chats and returning to the orchestrator](./assets/readme-orchestration.gif)

### One memory, any agent

Most coding agents keep their own memory, so what you teach Claude stays with Claude and Codex starts from zero. Clowdy keeps one memory for all of them (awaiting integration).

- **Shared across agents:** Your preferences, corrections and project decisions are visible to every agent in every run, whichever provider it uses. Teach one agent once, and the next one already knows.
- **Personal and per Space:** Notes about you follow you across projects and every computer you sign in to. Notes about a Space are shared by every chat, thread and teammate working in it, and synced Spaces keep them in the cloud.
- **Yours to review:** See which agent wrote each note, then edit or delete it, or turn memory off, in Settings → Memory. Agents save only what matters later, never secrets.
- **Switch providers mid-chat:** Choose another provider in the model picker and keep going. The chat keeps its conversation, worktree and task links, and the new agent picks up with the same memory.

### Task-driven agent orchestration

Clowdy's orchestrator does more than launch agents. For substantial work, it organizes them around tasks: durable units of engineering work with a defined outcome, ownership, dependencies and completion criteria.

Imagine asking Clowdy to implement a new feature:

1. The orchestrator investigates the project, settles important decisions with you and breaks the work into tasks.
2. It assigns independent tasks to specialized agents, which can work in parallel in their own chats or worktrees.
3. As tasks become ready, the orchestrator starts dependent work, coordinates integration and arranges independent review.
4. Agents record findings and verification results on their tasks, so the orchestrator can see what is ready, what is blocked and what still needs attention.

**Why task-driven orchestration works:** the task is the durable record of the work, not the conversation that happens to be running it. If an agent reaches its context limit, another agent can pick up the task with its decisions, references and remaining work intact. Dependencies give the orchestrator a way to reason about ordering; explicit ownership reduces overlapping changes; completion criteria give reviewers something concrete to verify.

This is how Clowdy turns a collection of capable agents into a coordinated engineering team, with you in control. Simple requests can still be handled in one chat without unnecessary task overhead.

![Demo task board with a selected engineering task, its dependency, linked agent chats and results](./assets/readme-task-orchestration.png)

**Task retention (awaiting integration):** Space settings control when closed tasks leave the board and when archived tasks and their attachments are deleted. Clowdy Cloud also shows the Organization's shared task attachment usage.

### Better decisions, better software

In guided mode, Clowdy encourages agents to work like experienced engineers: investigate the project, ask about important decisions, plan complex work, implement, review and verify. Instead of micromanaging every edit, you decide what matters. Answer an agent’s interactive questions right in chat, including custom answers and attachments.

Turn **Autopilot** on to delegate an entire job, from planning through verification and delivery. The orchestrator manages tasks and coordinates agents, stopping when it needs something only you can provide. You can still step in whenever you need to.

**Steer or queue — your choice.** Keep writing while an agent is working. Steer sends new instructions as soon as the agent can receive them; Queue lets it finish its current turn before starting the next. Queue several follow-ups, reorder or edit them, or send one early. Choose your preferred behavior in Settings → Chat and use Cmd+Enter on macOS or Ctrl+Enter on Windows for the other option.

Built-in system skills teach agents the engineering process and coordination tools. Manage global and project-specific skills in Settings to make your own practices part of the workflow.

![Demo of answering an interactive agent question and enabling Autopilot](./assets/readme-autopilot.gif)

### A workspace built for parallel development

A monorepo, frontend and backend in separate repositories, or a dozen unrelated projects: organize them the way you actually work.

- **Spaces:** Group related conversations, tasks, documents and repositories. Switch projects without interrupting agents already at work.
- **Folders:** Add, clone, remove or reorder folders together in the space's folder editor. Manage each repository's branches and worktrees independently.
- **Commands and links:** Keep commands, preview servers, and links for a repository. Add scripts from `package.json` in Info and configure commands to ask for arguments before starting (awaiting integration).
- **Worktrees:** Give parallel features separate checkouts, choose where each chat works, see exactly which changes belong to which agent, and bring completed work together. Move an idle chat by dragging it onto a folder or worktree heading. Its worktree menu also lets you choose an existing worktree or create one from its current checkout (awaiting integration). [Share worktree setup in your repository](./docs/worktree-setup.md). Manage defaults, folder setup, and worktrees in Settings. Clowdy can automatically clean up merged, clean worktrees belonging to long-archived chats.

#### Git, without the busywork

The main Git action adapts to your branch. Start a sync, fetch and integrate upstream changes, or merge a finished feature into the main worktree with a single action. Merge from your base branch and optionally sync the result. No need to remember a chain of terminal commands.

Fetch, pull, push and publish with visible ahead/behind counts and progress. Review diffs and commits, generate commit messages and pull request descriptions, publish repositories and create GitHub pull requests in the same panel. Managed branch stashes preserve unfinished changes while you switch branches.

Use native Git and the GitHub CLI (`gh`) with your existing account, or opt into GitHub App access for selected repositories. App-scoped access applies to integrated GitHub operations, not existing agent-shell credentials. Use the GitLab CLI (`glab`) to sign in to GitLab.com or self-managed hosts, see merge request status and history, create merge requests and publish repositories. Merge requests can also be opened in the browser. Awaiting integration: existing authenticated `glab` hosts are discovered automatically before Changes opens; manual host registration remains available.

![Demo of switching between the main checkout and a feature worktree, reviewing a diff and opening Git actions](./assets/readme-worktrees.gif)

### Multi-agent workflows

For repeatable jobs, define a scripted workflow using the providers and models you choose: fan out research, implement in parallel, run independent review, collect structured results or move each item through a pipeline.

Clowdy records every call and shows workflow activity in chat. If the daemon restarts, completed calls are preserved and the workflow can recover without repeating finished work. See the [workflow guide](./packages/system-skills/skills/workflows/SKILL.md).

### Tasks and specifications that keep everyone on track

The shared task board makes the task-driven process visible and editable for both you and your agents.

Follow a Kanban board or filtered list, assign work to people or AI members, set priorities and estimates, and attach files to local tasks. Agents can start local tasks in independent chats with optional worktrees using `clowdy task start`.

The Docs view keeps research, plans and specifications beside the work. Clowdy integrates with Briefback and recognizes Spec Kit, OpenSpec and Kiro documents.

### A polished interface, down to the smallest detail

Inspired by Linear, Clowdy pays attention to typography, spacing, transitions, responsive controls and keyboard navigation. It should feel genuinely enjoyable to spend your day here.

Rather than turning every tool into another top-level tab, your conversation has a permanent home. Dedicated panels put Git, files, documents, the browser, terminal and tasks within reach. Open what you need without losing your place.

Make Clowdy yours: customize the Space switcher, side rails, panel sizes, theme, animated mascot, chat layout, agent permissions, notification sounds and default behavior.

**Interface language (preview).** Choose English, Español or Русский in Desktop Settings → Appearance or in your Web profile. You can also follow your device’s language. Your signed-in Web profile can save a language for future account emails.

**Know when your attention is needed.** See working agents, new replies and questions across Spaces. Jump straight to a chat from the activity list or native macOS menu bar. Monitor subscription reset times, context usage and prompt cache hit rates where supported. Clowdy also bundles RTK to reduce unnecessary terminal output in agent context.

![Demo of the Space switcher, opening a worktree file beside the conversation and returning to the chat layout](./assets/readme-workspace-layout.gif)

### Your entire project, within reach

Clowdy brings the developer tools and the conversation together:

- **Context-rich prompts:** Mention files, documents, tasks and chats; quote terminal output, selected code or messages; attach images, Git diffs and browser context. Recall and edit earlier prompts with the arrow keys.
- **Quick Search:** Jump to chats, documents, files or matching lines of code. Browse and edit files and run terminals in the chat's worktree.
- **Syntax highlighting:** Edit files and review diffs with support for Bash, YAML, SCSS, Python, Go, Rust, SQL and dozens of other languages (awaiting integration).
- **Ask:** Open a separate side conversation or ask about selected text. Dock it or let it float without interrupting your main chat.
- **Browser and computer use (alpha):** Browse alongside the agent, watch the floating live preview, test responsive layouts and annotate elements or regions with screenshots. Agents using Clowdy tools can also interact with supported local macOS apps, subject to permissions and platform limits. App approval and the Computer Use settings page are awaiting integration.
- **Preview servers:** Start project commands and development servers, then open their configured URLs. Chat Markdown renders Mermaid diagrams.
- **Voice dictation:** Speak your prompt with live offline transcription and microphone selection.

![Demo of opening the responsive browser preview, selecting an element and sending a visual comment to the agent](./assets/readme-browser-feedback.gif)

### Never stop coding — even when your laptop is closed

Connect Clowdy to a remote Linux machine over managed SSH, or pair execution machines with your self-hosted collaboration backend. Agents, worktrees and terminals can run on the server while you close your laptop; reconnect later to continue. Share Spaces and tasks with your team.

**Remote control (preview, awaiting integration):** Approve each new browser or desktop session once for all your enrolled machines with Remote access enabled. Approve the first session from an enrolled machine. For later sessions, enter the number shown by the new client in Clowdy on a trusted device. Review sign-ins and revoke remote access in **Account → Active sessions**.

The backend tunnels requests from authorized desktop clients directly to an enrolled machine's native daemon API (`POST /v1/machines/:id/daemon/v1/*`), so standard chats, worktrees, Files, Docs, Terminal, Changes, search, and dev server controls work across machines from one window. Machine workspace access is private by default. An explicit grant gives another member access as the machine’s OS account, scoped to their own chats on shared Spaces.

Hosted backends can opt into public account registration, verified email, password recovery, Google and GitHub sign-in, and self-service Organizations. Each backend keeps its own accounts. Verified public accounts receive a Personal organization, and signed-in browsers and Desktop clients share Cloud Account, Organization, People and Space settings—with canonical Personal Space merging, synced Space icons, cross-Organization Space moves, an Organization switcher for multi-Organization accounts, and sidebar invitation cards (awaiting integration)—leaving chat creation locked in a web Space until a paired execution machine is online. Clowdy Cloud sign-in, remote device pairing, remote execution and team collaboration are in preview; end-to-end cross-device workflows are not yet fully verified. Persistent interactive connections support incremental chat recovery after reconnect. See the [installation guide](./INSTALL.md#linux) and [server reference](./apps/daemon/server/README.md).

### No tracking. Your agents, your accounts.

Clowdy does not collect product analytics or track how you use the app. It is not an AI proxy: it communicates with your chosen agents through the Agent Client Protocol (ACP), using adapters where necessary. Those agents connect to their own providers.

Network access serves functionality such as updates, Git hosting integrations and remote connections. Your chosen providers' data policies still apply.

## Supported agents

**Claude Code, Codex, Cursor, Kimi Code, OpenCode, Antigravity, GitHub Copilot CLI, Grok Build, Hermes Agent, Pi and Oh My Pi (omp).** Bring your existing accounts and subscriptions. Clowdy can help install, sign in to and update supported agent CLIs; you can also register a custom ACP agent.

Capabilities and permissions vary by agent. For example, Pi does not ask for approval before running commands or changing files. To request another agent, [open an issue](https://github.com/reforma-ai/clowdy/issues/new).

## What's next — the bigger vision

Clowdy starts with one developer and a team of agents. The ambition is to bring that same level of control to the entire software development process, from the first product specification to shipped code, across people, agents and machines.

Here's where we want to take it:

- **Teams and Clowdy Cloud:** Build together in shared Spaces, coordinate people and agents on the same tasks, and manage access to shared repositories and execution machines. Build on the self-hosted collaboration preview with a managed cloud option.
- **Mobile app:** Check on your agents, answer their questions and steer development from your phone, while the work continues elsewhere.
- **Software factories:** Turn a ready backlog into an engineering pipeline. Set rules that trigger agents when tasks are ready, coordinate implementation and review, and keep delivery under your control.
- **Scheduled automations:** Run recurring or one-off agent jobs, with execution history, progress, and the ability to stop them.
- **A built-in engineering knowledge base:** Create rich, nested documents attached directly to tasks, like a lightweight Confluence. Bring specs, research, plans, decisions and handoffs into one place where people and agents can collaborate. Deepen the integration with Briefback and other specification workflows.
- **Space dashboards:** Get an overview of a project's development activity, including branches, worktrees, merges and task progress, without opening every repository or chat.
- **Agent-powered code review:** Find open pull requests, request independent agent reviews and inspect findings alongside your code.
- **Connected issue trackers:** Bring external work into Clowdy through integrations such as Linear, with the goal of letting issues trigger and participate in software factory workflows.

The roadmap describes our direction, not release commitments. Some foundations are already in preview; other ideas are still at the design stage. Follow the [feature changelog](./CHANGELOG.md) for what's actually available in the development tree and what is awaiting integration.

## Built with Clowdy

Clowdy is developed using Clowdy itself. We use its agents, tasks, worktrees, Git tools and review workflows every day. The features you see here come from the problems we encounter while building and shipping real software.

## FAQ

**Do I need a Clowdy subscription or separate API keys?**

No Clowdy subscription is required. Bring your existing agent accounts and subscriptions, or API keys when your chosen provider requires them. Clowdy does not proxy or sell model access.

**Can I use Clowdy with just one agent?**

Absolutely. Start an ordinary chat in any folder or worktree. Delegation, task boards and Autopilot are available when you need them, not mandatory.

**Can I mix agents from different providers in one project?**

Yes. Choose the provider and model for each chat or delegated role, and hand off conversations between providers without starting over.

**Can I prepare follow-up instructions while an agent is busy?**

Yes. Choose Queue to let the current turn finish first, or Steer to deliver your instructions as soon as the agent can receive them. Set your preferred default in Settings → Chat.

**Will agents interfere with each other's code?**

You can give each parallel job its own Git worktree. Clowdy shows the changes for that checkout, and you decide when to merge them. Agents sharing a checkout still need to coordinate their edits.

**Does Clowdy upload my code or chat history?**

Clowdy does not collect product analytics or route prompts through its own AI service. Your chosen agents communicate with their providers under their respective data policies. Connecting to a remote or shared backend also means data may be stored on that infrastructure.

**Can I run agents on another machine?**

Remote Linux execution and self-hosted collaboration are available in preview. See the [Linux installation guide](./INSTALL.md#linux) and [server reference](./apps/daemon/server/README.md) for setup.

**Is Clowdy open source? Can I contribute?**

Yes. The code is licensed under Apache 2.0. Explore the [development guide](./DEVELOPING.md), report issues or submit contributions on GitHub.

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
