# Feature changelog

Major product additions by date, newest first. Dates describe implementation milestones rather than desktop shell releases. Features awaiting integration are marked accordingly. Preview features may have platform or deployment limitations; availability in the latest installer can differ. Routine fixes, styling changes and internal refactors are omitted.

## 2026-12-12

- Added a Worktrees settings page for new-chat and branch defaults, folder setup, and worktree management by space (implemented on the development branch, awaiting integration).

- Updated `ask_user` to ask 1–4 questions at once with single- and multi-select options, per-question rich text and file attachments, Reforma-style bordered cards with a sticky footer, and inline answered cards showing picked rows at full strength (implemented on the development branch, awaiting integration).

## 2026-12-11

- Unified enrolled machine workspaces onto the native daemon API over a multiplexed backend tunnel, giving enrolled chats and worktrees the standard Desktop chat composer, Files, Docs, Terminal, Changes, Cmd+K search, full-size attachments, and dev server controls (implemented on the development branch, awaiting integration).
- Added per-worktree daemon binding in the desktop app, a machine selector when starting drafts, a small machine badge on non-local worktree groups, Space provisioning on first use, and direct opening of your own chats from shared tasks while teammates' chats stay private (implemented on the development branch, awaiting integration).
- Worktree removal can also delete the branch from origin through an explicit switch, including in bulk cleanup. An enrolled workspace with Personal identity uses the machine’s configured GitHub or GitLab credentials. Team identity uses the authorized GitHub App (implemented on the development branch, awaiting integration).
- Automatic Personal organizations and browser profile settings, with editable names, uploaded avatars, Gaze and optional Gravatar, appearance and session management (implemented, awaiting integration).
- Per-chat fast mode on supported models, with a lightning toggle in the model picker (implemented, awaiting integration).
- Optional parent-provider preference for delegated threads and workflow workers, with quota-aware fallback (implemented, awaiting integration).

## 2026-12-10

- Automatic cleanup of clean, merged Clowdy chat worktrees after 12 idle hours in the archive, keeping branches and chat history (implemented, awaiting integration).
- Persistent desktop connections for interactive requests and events, with bounded background traffic and incremental chat recovery after reconnect (implemented, awaiting integration; remote execution remains in preview).
- Public backend account registration, verified email and password recovery, configurable Google and GitHub sign-in, self-service Organizations and redesigned authentication pages (implemented, awaiting integration).
- Awaiting integration (`CLO-743`): recognize self-managed GitLab hosts from existing authenticated `glab` logins before opening Settings or Changes, with discovery refreshed for repository reads.
- Agents can start existing local tasks in independent root chats, optionally with a new worktree and provider/model overrides (implemented, awaiting integration).
- Native GitLab integration through the GitLab CLI (`glab`): install and sign in from Settings for GitLab.com and self-managed hosts you add, merge request status and history with target branch, approvals and pipelines, Create MR and Publish repository to GitLab, nested groups included.
- Managed branch stashes preserve uncommitted work when switching branches and can be inspected in the native diff viewer.
- Reopen recently closed browser tabs with a keyboard shortcut.

## 2026-12-09

- Offline voice dictation in the chat composer with live transcription, microphone selection and local voice activity detection.
- Redesigned Tasks workspace: filtered list and Kanban views, task priorities and estimates, local file attachments, inline sub-task creation, label management and a date-grouped archive.
- Live compact browser preview beside agent conversations.
- Recall, edit and browse previous prompts using the arrow keys.
- Native macOS menu bar activity indicator and configurable activity placement.
- Measured prompt cache hit rate in chat context usage.
- Smarter cross-provider delegation balancing when an agent approaches its subscription limit.

## 2026-12-08

- Self-hosted collaboration backend preview: shared Spaces and task boards, machine pairing, remote chat execution and scoped member preferences.
- Task assignment to human members and persistent AI members.
- Mermaid diagram rendering in chat Markdown.

## 2026-12-07

- Optional repository-scoped GitHub App access alongside the default native GitHub CLI integration.
- Native and Clowdy workflow configuration, configurable delegation role contexts and quota-aware model selection.
- Browser annotations with editable element and region selection and saved hover previews.

## 2026-12-06

- Project preview servers, commands and links from launch configuration, with integrated start and stop controls.
- Responsive browser device previews, page annotations with screenshots, downloads and browser data controls.
- Configurable delegation roles, model pools and role-specific tool access.

## 2026-12-05

- Agent browser control with page observations, visible actions and user takeover (alpha).
- Local macOS computer use through Clowdy, independent of a provider's own computer-use integration (alpha).
- GitHub repository initialization and publishing from the workspace.
- Shared agent permission settings and automatic chat archive retention.

## 2026-12-04

- Built-in browser with per-Space tabs, local HTML previews and chat-linked browser previews.

## 2026-12-03

- Dockable side chats and inline attachment references.
- Agent installation, sign-in and interactive operations from integrated terminals; configurable agent-generated chat titles and Git text.

## 2026-12-02

- Expanded agent catalog and managed CLI setup, updates, sign-in and model discovery.
- In-app chat notifications and notification settings.

## 2026-12-01

- Recoverable scripted agent workflows with parallel workers and configurable concurrency.
- GitLab merge request creation in the browser.
- Task work locations that link back to the relevant checkout and pull request.

## 2026-11-30

- Cross-Space agent activity overview and per-worktree Git comparison base.
- Link existing tasks to chats and send image attachments to capable agents.

## 2026-11-29

- SSH remote server setup and signed Linux server packages (preview).
- Autopilot can continue an orchestrator when tracked tasks remain open.
- Task labels, task-to-chat launch and file attachments in agent question answers.

## 2026-11-28

- Remote environments over managed SSH tunnels (preview).
- Task references to files and folders, and the ability to move a child thread into its own root chat.

## 2026-11-27

- Configurable thread delegation, usage-limit countdowns and guarded worktree cleanup.
- Thin desktop shell with signed application bundle updates.
- Spaces replace projects as the workspace organization model.

## 2026-11-26

- Independent new-chat drafts and switching between recent chats.
- Branch switching directly from worktree cards and visible agent counts in chat rows.
