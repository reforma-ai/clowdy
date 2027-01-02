<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icon-light.svg">
    <img src="assets/icon-dark.svg" alt="Clowdy logo" width="96" height="96">
  </picture>
  <h1>Clowdy</h1>
  <p>Pronounced “cloudy” /ˈklaʊdi/</p>
  <p><strong>Build with a whole team of AI agents. Stay in control of everything.</strong></p>
  <p>Clowdy is a free, open-source Agentic Development Environment (ADE). Run agents across providers and worktrees in one workspace using the models and subscriptions you already have.</p>
  <p>Works with Claude Code, Codex, Antigravity, Grok Build, Kimi Code, OpenCode, GitHub Copilot CLI, Hermes Agent, Pi and Oh My Pi (omp).</p>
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
- **Isolate agents on Linux (preview):** Open a device's settings to limit agent sessions to their Space's folders, its worktrees and any paths you grant. Choose how those processes can connect to Clowdy, local models and the device network.
- **Background command check-ins (awaiting integration):** Clowdy asks a waiting agent to check commands that have been running in the background for 15 minutes.
- **Developer tools (preview, awaiting integration):** Check each device’s developer tools in Settings, Xcode, the Android SDK and Flutter included, install or ignore missing ones, and recover a failed worktree setup by installing its missing tool from the card.
- **Set up tools once:** Share skills and MCP servers across supported agents. Give each Space the tools its projects need.
- **Keep context across agents:** One memory shared by Claude, Codex and every other agent, and a chat that can move to another provider mid-conversation without losing its history.
- **Control the process:** Define how agents plan, review and deliver. Decide when they need your input.
- **Control your code:** Organize repositories and worktrees, review changes and merge them when ready.
- **Control your workspace:** Make the layout, notifications and behavior your own.

And it all feels effortless: the tools you use dozens of times a day are right beside the conversation, not scattered across apps and terminal windows.

The Capacitor app for **iPhone, iPad and Android** is in development preview, awaiting device verification. It bundles the workspace UI with Clowdy Cloud and self-hosted sign-in, native networking, secure credentials and system sharing. System notifications cover activity received while the app is running. On Android, Clowdy Cloud also sends push notifications while it is closed, and iPhone and iPad follow with their TestFlight release. Develop it with `./clowdy mobile dev` and build with `./clowdy mobile build`. Once [mobile signing is configured](apps/mobile/RELEASING.md), an approved [Stable release](GITFLOW.md#releases) publishes Android APKs to the mobile GitHub prerelease and uploads iPhone and iPad builds to TestFlight (release workflow awaiting integration). One unified mobile app lets you switch between Stable and Canary Mobile Web OTA in Settings. Canary web bundles build from `main` without rebuilding the native shell (awaiting release integration). The GitHub APK also checks for native shell updates in Settings.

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

Open Clowdy, install or sign in to a supported agent, add a Space with your project folders, and start a chat. Choose a worktree and an agent mode in the composer.

On Desktop, **Continue without signing in** opens a local workspace for your folders and configured agents (awaiting release integration). Sign in for tasks, shared memory, sync and collaboration. To use an existing local Space with your account, open its settings and choose **Connect**. The folders and chats already on the device stay with that Space.

The **Release channel** setting in **About** lets you choose Stable or Canary updates that build after changes land on `main` (workflow change awaiting integration). The choice belongs to your account. Your other desktop apps and the managed Linux servers you own follow it. Compatible desktop updates apply on relaunch (awaiting release integration).

## What makes Clowdy different

### One goal. A whole team of agents.

Give one agent a goal and let it assemble a cross-provider team. Imagine Codex implementing a feature, Claude reviewing the architecture and a third agent independently checking the result.

- **Specialized roles:** Configure researchers, developers, reviewers, designers or your own specialist roles, with model pools, instructions and tool access.
- **Make the most of your subscriptions:** Balance delegation across providers based on available usage limits and reset windows, with an optional preference for the parent chat’s provider. When supported agents hit a recognized quota limit, Clowdy can wait for it to reset and resume their work automatically.
- **Automatic agent selection for new chats (preview):** Clowdy compares usage limits for the last model you chose from each agent. Settings also let you start with a fixed agent or your last choice.
- **Agents that actually talk to each other:** Agents can discover other chats, read relevant conversations and exchange messages when authorized. A temporary shared coordination board helps them share findings, track activity and avoid overlapping changes.
- **Full visibility:** Each delegated thread is a real chat. See its decisions and outputs, steer it directly, or give it a separate worktree.
- **Readable shell activity:** See Git operations, code searches, file reads and project checks in chat. Expand a row for the original command and output, including for calls that run several commands together.
- **Forked threads:** With a provider that supports chat forks, an agent can start a thread with the conversation through a selected answer and give it a new assignment.
- **Parallel run limits** (awaiting integration): Set how many agent turns can run at once per device and per provider in Settings → Delegation → Limits.
- **Continue with another agent:** Hand off a conversation to another provider, including from an earlier answer.
- **Refresh context after inactivity:** Set a token threshold to continue a large idle chat in a fresh session with access to earlier messages.

![Demo of opening delegated Codex and Claude agent chats and returning to the orchestrator](./assets/readme-orchestration.gif)

### Set up skills and MCP servers once

Keep shared skills in Clowdy and add project-specific skills where you need them. Built-in skills cover how agents research, plan, delegate, test, review, verify and document work across every supported provider.

Add MCP servers in Settings globally or for a single Space, or keep a project's server definitions in `.clowdy/.mcp.json` alongside its code. Clowdy passes enabled servers to supported agent sessions and can handle OAuth sign-in for compatible remote HTTP servers. If you're developing an MCP server, keep it in the Space where you test it without editing each provider's configuration.

Organization administrators can [share an MCP server](./docs/shared-mcp-servers.md) with selected members, for one Space or the whole Organization.

You can also ask an agent to add an MCP server from its URL or command. Confirm the registration in chat, complete any required sign-in in Settings → MCPs, then reconnect or start a supported agent session to load the tools.

### One memory, any agent

Most coding agents keep their own memory, so what you teach Claude stays with Claude and Codex starts from zero. Clowdy keeps one memory for all of them.

- **Shared across agents:** Your preferences, corrections and project decisions are visible to every agent in every run, whichever provider it uses. Teach one agent once, and the next one already knows.
- **Personal and per Space:** Notes about you follow you across projects and every computer you sign in to. Notes about a Space are shared by every chat, thread and teammate working in it, and synced Spaces keep them in the cloud.
- **Yours to review:** See which agent wrote each note, then edit or delete it, or turn memory off, in Settings → Memory. Agents save only what matters later, never secrets.
- **Switch providers mid-chat:** Choose another provider in the model picker. The chat keeps its history, worktree and task links. On the next message, the new provider starts a session with access to earlier messages and the same Clowdy memory.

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

**Automations in Cloud Spaces (preview, awaiting integration):** Set up agents and scripts that run on a shared device by hand, on a schedule, when a task starts to fit your conditions, or from a pull request on GitHub. Edit the steps as a graph or let an agent change them in a chat, then follow each run with its chats, logs, cost and pull requests.

**Task retention:** Space settings control when closed tasks leave the board and when archived tasks and their attachments are deleted. Clowdy Cloud also shows the Organization's shared task attachment usage.

### Better decisions, better software

In guided mode, Clowdy encourages agents to work like experienced engineers: investigate the project, ask about important decisions, plan complex work, implement, review and verify. Instead of micromanaging every edit, you decide what matters. Answer an agent’s interactive questions right in chat, including custom answers and attachments.

Choose how far the agent can go on its own:

- **Manual** finishes the current request, delivers changes locally if configured, and waits for your next message.
- **Copilot** can carry work through verification, open a pull request and address feedback when configured. You decide when to merge.
- **Autopilot** can also post replies to pull request comments and merge once checks pass and review rules allow it, if you enable those actions. The agent does the merge itself and follows the deployments and releases it starts.

Set when the agent asks you to make a decision, which reviews to run and how to deliver the changes. You can step in at any point.

**Steer or queue — your choice.** Keep writing while an agent is working. Steer sends new instructions as soon as the agent can receive them; Queue lets it finish its current turn before starting the next. Queue several follow-ups, reorder or edit them, or send one early. Choose your preferred behavior in Settings → Chat and use Cmd+Enter on macOS or Ctrl+Enter on Windows for the other option, or right-click Send (hold it on a phone) to pick one for a single message.

**Outputs in one place** (awaiting integration): The Info panel lists the files, folders, links and generated images a chat, its threads and its tasks produced, so a plan, report, image preview or link is one click away.

**Image generation from any agent** (awaiting integration): Agents without an image tool of their own can generate and edit images through Codex or Antigravity. Choose the image provider and an optional fallback in Settings → Chat. Generated images appear as native cards in the conversation and open in the gallery preview from Outputs.

**Screenshots in chat** (awaiting integration): Open an image an agent shares from the conversation or its Outputs while the original file is available.

**Generative UI in chat** (awaiting integration): Agents can render interactive cards, tables, charts, live custom previews and inline local images right inside their answers. Use controls to switch a range or filter data on the spot, expand complex visual previews to a full view, and reopen everything from chat history. Turn it off with Widgets in answers in Settings → Chat.

**Live work progress** (awaiting integration): When an agent reports a structured checklist, the Info panel shows every step above Tasks and Agents, the message box can show the same panel based on Settings → Chat, and chat rows plus the activity menu wrap their status dot in a progress pill with a step-list card on hover. Short requests without a checklist show the regular working indicator.

![Demo of answering an interactive agent question and enabling Autopilot](./assets/readme-autopilot.gif)

### A workspace built for parallel development

A monorepo, frontend and backend in separate repositories, or a dozen unrelated projects: organize them the way you actually work.

- **Spaces:** Group related conversations, tasks, documents and repositories. Switch projects without interrupting agents already at work.
- **Folders:** Add, clone, remove or reorder folders together in the Space's folder editor. Manage each repository's branches and worktrees independently. On each device, new default paths are grouped by Space (awaiting integration). When a repository moves, an Organization administrator changes its address once and everyone's clones follow (awaiting integration).
- **Delete or hide a Space (awaiting integration):** Deleting erases a Space with its tasks, attachments, notes and settings for everyone, after you type its name. Chats and files stay on each device. Hiding only takes a Space out of the sidebar and menus of one device.
- **Shared Spaces on a new device (awaiting integration):** Open the Space and start working. Clowdy links the folders it finds on this computer and prepares a place for each of the others, which stay grey in the sidebar until they have files, or in one row when you have the Space on another device. In **Edit folders** you choose this computer or an enrolled device, locate a folder that is somewhere else, and clone the missing repositories in the background. New users can learn how Spaces work and create their first one from Personal.
- **Commands and links:** Keep commands, preview servers, and links for a repository. Add scripts from `package.json` in Info and configure commands to ask for arguments before starting.
- **Worktree groups:** Chats are grouped by the folder and worktree they run in. Select a group heading to see its path, open Files or Terminal, browse archived chats, and manage that checkout even if it has no active chats. The checkout overview highlights chats that need your attention, running commands and servers, and Git and pull request status for the selected device (awaiting integration). The worktree menu can save a custom name for the sidebar on this device (awaiting integration). Use the chevron to fold the group. By default, the side panel remembers whether it's open and which tab you're using for each checkout. Leave Files open in one worktree and Changes in another, or remember the panel by Space, by chat or across the app.
- **Background Git updates:** On a schedule you choose, clean and idle checkouts pull from origin and merge their base when there are no conflicts. Turn on Sync to also push commits to published non-default branches (awaiting integration).
- **Worktree setup and cleanup:** When Clowdy creates a worktree, it can copy local files such as `.env` and run setup commands such as `bun install`. Share these defaults in your repository. Remove worktrees from Settings or let Clowdy clean them up once their changes are merged, their checkouts are clean, and their chats have been archived long enough. [Configure worktree setup](./docs/worktree-setup.md).
- **Move chats between checkouts:** Drag an idle chat onto a folder or worktree heading in the same Space and on the same machine, or use its worktree menu to choose a checkout or create one. The next turn uses the destination and keeps the chat history.

#### Git, without the busywork

The main Git action adapts to your branch. Start a sync, fetch and integrate upstream changes, or merge a finished feature into the main worktree with a single action. Merge from your base branch and optionally sync the result. No need to remember a chain of terminal commands.

Fetch, pull, push and publish with visible ahead/behind counts and progress. Review diffs and commits, generate commit messages and pull request descriptions, publish repositories and create GitHub pull requests in the same panel. Follow pull request checks, releases and deploys as a live card in the chat, and Clowdy wakes the agent when they end. Managed branch stashes preserve unfinished changes while you switch branches. Stashing directly from Source Control is awaiting integration.

The GitHub Actions card groups jobs by workflow run and shows which jobs depend on one another when the workflow definition is available. Open a reusable workflow or inspect a job's live steps in the graph, including from a narrow chat or a phone (awaiting integration).

Sync can recommend a pull or merge request for a protected comparison branch and a local merge preview for an unprotected branch. Merge into also offers request generation against the published branch selected in the dialog (awaiting integration).

Use native Git and the GitHub CLI (`gh`) with your existing account, or opt into GitHub App access for selected repositories. For those repositories the app access covers the Source control actions and the `git push`, `git pull` and `git fetch` an agent types, which Clowdy runs without showing the agent the credential; `gh` keeps its own sign-in. Members of an Organization can push, sync and open pull requests on a device shared with them, with their own name on their commits. Use the GitLab CLI (`glab`) to sign in to GitLab.com or self-managed hosts, see merge request status and history, create merge requests and publish repositories. Merge requests can also be opened in the browser. Clowdy discovers existing authenticated `glab` hosts, and you can also register a host manually. For Bitbucket, Codeberg, Azure DevOps and other Git servers, Clowdy lets you create a device SSH key and copy the public key to add to your account. In Settings → Security you can also replace the device’s SSH key after confirming the path (awaiting integration). Pull requests on Bitbucket, Codeberg and Azure DevOps open in the browser.

![Demo of switching between the main checkout and a feature worktree, reviewing a diff and opening Git actions](./assets/readme-worktrees.gif)

With **Merge when ready** in Full Autopilot, a chat can merge a linked PR through its Clowdy GitHub App connection once the PR is ready. A Team installation needs an explicit merge grant for the repository (awaiting integration).

### Multi-agent workflows

For repeatable jobs, define a scripted workflow using the providers and models you choose: fan out research, implement in parallel, run independent review, collect structured results or move each item through a pipeline.

Clowdy records every call and shows workflow activity in chat. If the daemon restarts, completed calls are preserved and the workflow can recover without repeating finished work. See the [workflow guide](./packages/system-skills/skills/workflows/SKILL.md).

**Local CLI (preview, awaiting integration):** Start a new chat from a terminal and get its reply as JSON or follow run events as JSON Lines. On macOS and Windows, **Settings → About → Install CLI** adds the command to PATH and lets it start the daemon when needed. [Install and use the CLI](./docs/local-cli.md).

### Tasks and specifications that keep everyone on track

The shared task board makes the task-driven process visible and editable for both you and your agents.

Follow a Kanban board or filtered list, assign work to people, set priorities and estimates, and attach files to tasks. Agents claim, update, and complete tasks in independent chats with optional worktrees using `clowdy task`. [Work on a task with an agent](./docs/tasks.md).

Project documentation folders such as `.clowdy`, `.briefback`, `.specify` and `.kiro` stay visible directly in the Files panel and file search.

### A polished interface, down to the smallest detail

Inspired by Linear, Clowdy pays attention to typography, spacing, transitions, responsive controls and keyboard navigation. It should feel genuinely enjoyable to spend your day here.

Rather than turning every tool into another top-level tab, your conversation has a permanent home. Dedicated panels put Git, files, the browser, terminal and tasks within reach. Open what you need without losing your place.

Make Clowdy yours: customize the Space switcher, side rails, panel sizes, theme, animated mascot, chat layout, agent permissions, notification sounds and default behavior.

**Interface language (preview).** Choose English, Español or Русский in Desktop Settings → Appearance or in your Web profile. You can also follow your device’s language. Your signed-in Web profile can save a language for future account emails.

**Know when your attention is needed.** See which agents are working and which chats have new replies or are waiting for you. Jump straight to the chat from the app or from the native macOS activity indicator, with menu bar, notch and Dynamic Island placements on supported Macs. Choose in-app or system notifications. Monitor subscription reset times, context usage and prompt cache hit rates where supported. Settings → Usage charts the tokens, API-price cost, chats, messages, agent runs and worktrees of your devices over the last year (awaiting integration). The server your devices are connected to, Clowdy Cloud or your own, keeps these totals for your account, so devices that are offline still count. It gets dates, agents, models, counts and the IDs of its Spaces, never texts, titles or paths, and you can switch it off on the same page. Clowdy also bundles RTK to reduce unnecessary terminal output in agent context.

![Demo of the Space switcher, opening a worktree file beside the conversation and returning to the chat layout](./assets/readme-workspace-layout.gif)

### Your entire project, within reach

Clowdy brings the developer tools and the conversation together:

- **Context-rich prompts:** Mention files, documents, tasks and chats; quote terminal output, selected code or messages; attach images, Git diffs and browser context. Recall and edit earlier prompts with the arrow keys.
- **Quick Search:** Jump to tasks, chats, documents, files or matching lines of code. Find tasks on the current Space's board by key, title or description. Browse and edit files and run terminals in the chat's worktree.
- **Runnable commands:** When an agent suggests a command for you to run, press play on it. It runs in a terminal in the chat's worktree, which stays open for the next one (awaiting integration).
- **Syntax highlighting:** Edit files and review diffs with support for Bash, YAML, SCSS, Python, Go, Rust, SQL and dozens of other languages.
- **Ask:** Open a separate side conversation or ask about selected text. Dock it or let it float without interrupting your main chat.
- **Browser and computer use (alpha):** Browse alongside the agent, watch the floating live preview, test responsive layouts and annotate elements or regions with screenshots. New tabs show project shortcuts and recent pages from the current session, with matches in the address bar as you type (awaiting integration). Background use of tabs the agent already controls while you switch Spaces is awaiting integration. Agents using Clowdy tools can also interact with supported local macOS apps, subject to permissions and platform limits. Manage app approvals in Computer Use settings.
- **Device browser (preview, awaiting integration):** Open pages using the selected device's network, including its `localhost`. On macOS, Desktop opens a native Browser tab over verified SSH or Clowdy Cloud for eligible devices. Tabs stay open when you hide the panel or switch worktrees. The Linux device preview streams page updates, supports typing, in-page drag and drop and responsive layouts, and offers browser installation to the device owner. See [Linux server setup](apps/daemon/server/README.md#device-browser-preview).
- **Your Mac's tabs on the web (awaiting integration):** Open Clowdy in a browser anywhere to see and use the tabs that are open in the Clowdy app on your Mac, with their pages and sign-ins, also while the Mac is locked. The app has to be running there.
- **Shared native tabs (macOS preview, awaiting integration):** With an authorized Cloud connection, an agent running on an enrolled device can open an approved page in the native Browser or attach to the selected tab. Take over the same page when you need it. Chats connected through SSH continue to send their messages over SSH.
- **Shared hosted tabs (preview, awaiting integration):** On a supported Linux device connected through Cloud, an agent can open a hosted page or attach to the selected hosted tab after approval. Open the same page in Browser, leave the agent working while the panel is hidden, or interact with the page to take back control.
- **Preview servers:** Start project commands and development servers, then open their configured URLs. Chat Markdown renders Mermaid diagrams.
- **Voice dictation:** Speak your prompt with live offline transcription and microphone selection.

![Demo of opening the responsive browser preview, selecting an element and sending a visual comment to the agent](./assets/readme-browser-feedback.gif)

### Never stop coding — even when your laptop is closed

In the remote execution preview, connect to a Linux machine over managed SSH or pair execution machines with your self-hosted collaboration backend. Start a remote chat and use the same Files, Terminal, Changes and project controls from your desktop. Agents can keep working on the server while your laptop is closed. Reconnect to pick up the same chat and worktree. Share Spaces and tasks with your team in the collaboration preview.

Managed Linux devices have shared **Check for server updates**, **Update server** and **Automatic updates** controls in **Devices**, over SSH or an authorized Cloud connection (awaiting release integration). The server can download and verify a release while chats are active and apply it when the device can restart safely (awaiting integration). Manual updates use the host’s signed release channel and retain their outcome after reconnect. Initial SSH setup installs a verified published package. Source installations require replacement with a supported package. Updated native shells are required for the SSH host-update bridge.

Each device keeps its own agents, permissions, limits, memory and storage settings. Choose the device in **Settings** and change them as you do for this computer (awaiting integration).

Your own preferences follow your account to every device: panel order, language, chat and diff behavior, Autopilot profiles, delegation and Git habits (awaiting integration). The color theme, the Space switcher and the side rails stay on each device, so a tablet and a computer can look different.

The web version works on a phone too (awaiting integration). Swipe right from the left half of the chat to open the chat list, or swipe left from the right half to open the tools. You can also use the buttons at the top or swipe with two fingers. Review and commit changes, manage tasks, edit files, and use Terminal. Browser and Ask need a larger screen.

A Linux device connected through Cloud can log in to your servers and sign commits with the SSH keys of your Mac, without having them (awaiting integration). The keys stay in Secretive, 1Password, your SSH agent or `~/.ssh`, and your Mac asks you before it signs. Switch it on under **SSH keys from this Mac** in Settings → Security.

**Where you work** in **Settings → Devices** says which devices the desktop app uses: this computer and other devices, only this computer, or only other devices (awaiting integration). **Only this computer** pauses the other devices and keeps them saved. **Only other devices** hides this computer and runs nothing on it, as in the web version. Its chats and folders stay and come back when you switch back.

**Remote control (preview):** Approve each new browser or desktop session once for all your enrolled machines with Remote access enabled. Approve the first session from an enrolled machine. For later sessions, enter the number shown by the new client in Clowdy on a trusted device. Review sign-ins and revoke remote access in **Account → Active sessions**.

The backend tunnels requests from authorized desktop clients directly to an enrolled machine's native daemon API (`POST /v1/machines/:id/daemon/v1/*`), so standard chats, worktrees, Files, Terminal, Changes, search, and dev server controls work across machines from one window. Machine workspace access is private by default. An explicit grant gives another member access as the machine’s OS account, scoped to their own chats on shared Spaces.

Hosted backends can opt into public account registration, verified email, password recovery, Google and GitHub sign-in, and self-service Organizations. Each backend keeps its own accounts. Verified public accounts receive a Personal organization, and signed-in browsers and Desktop clients share Cloud Account, Organization, People and Space settings—with canonical Personal Space merging, synced Space icons, cross-Organization Space moves, an Organization switcher for multi-Organization accounts, and sidebar invitation cards—leaving chat creation locked in a web Space until a paired execution machine is online. Clowdy Cloud sign-in, remote device pairing, remote execution and team collaboration are in preview; end-to-end cross-device workflows are not yet fully verified. Persistent interactive connections support incremental chat recovery after reconnect. See the [installation guide](./INSTALL.md#linux) and [server reference](./apps/daemon/server/README.md).

Organization invitations can be sent by email on backends with mail configured. Recipients sign in or create an account with the invited address and can only accept with that verified address (awaiting integration).

### No tracking. Your agents, your accounts.

Clowdy does not collect product analytics or track how you use the app. It is not an AI proxy: it communicates with your chosen agents through the Agent Client Protocol (ACP), using adapters where necessary. Those agents connect to their own providers.

Network access serves functionality such as updates, Git hosting integrations and remote connections. Your chosen providers' data policies still apply.

## Supported agents

**Claude Code, Codex, Antigravity, Grok Build, Kimi Code, OpenCode, GitHub Copilot CLI, Hermes Agent, Pi and Oh My Pi (omp).** Bring your existing accounts and subscriptions. Clowdy can help install, sign in to and update supported agent CLIs; you can also register a custom ACP agent.

Windows installation of built-in provider CLIs through WinGet and vendor PowerShell installers is awaiting integration. Clowdy offers official setup instructions when the selected computer cannot run the installer.

Capabilities and permissions vary by agent. For example, Pi does not ask for approval before running commands or changing files. To request another agent, [open an issue](https://github.com/reforma-ai/clowdy/issues/new).

## What's next — the bigger vision

Clowdy starts with one developer and a team of agents. The ambition is to bring that same level of control to the entire software development process, from the first product specification to shipped code, across people, agents and machines.

Here's where we want to take it:

- **Teams and Clowdy Cloud:** Build together in shared Spaces, coordinate people and agents on the same tasks, and manage access to shared repositories and execution machines. Build on the self-hosted collaboration preview with a managed cloud option.
- **Mobile app (development preview):** Check on your agents, answer their questions and steer work from your phone. Side-by-side chat and tool panes for wide phones and foldables are awaiting integration.
- **Software factories:** Turn a ready backlog into an engineering pipeline. Set rules that trigger agents when tasks are ready, coordinate implementation and review, and keep delivery under your control.
- **Scheduled automations:** Run recurring or one-off agent jobs, with execution history, progress, and the ability to stop them.
- **A built-in engineering knowledge base:** Create rich, nested documents attached directly to tasks, like a lightweight Confluence. Bring specs, research, plans, decisions and handoffs into one place where people and agents can collaborate alongside external specification workflows.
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

**Can I start a chat from a script?**

The local CLI preview can start a chat with the app window closed, collect its result from another process, and send a follow-up. The [local CLI guide](./docs/local-cli.md) covers installation, script examples, and using JSON Lines events for evaluations.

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

I was paying for four agent subscriptions and juggling four main projects, twelve side projects, and sometimes five worktrees in a single project. I'd switch back to a project and have to remember which agent was working on what, which checkout it was in, and whether it had the same skills and MCP setup as the others.

I built Clowdy to make that routine manageable. Now I work in Clowdy and keep Zed around as a backup editor.

If you like Clowdy, you might also want to check out [Reforma](https://reforma.ai), our AI-powered platform for building web projects.
