# Stage 3 evidence

Task: CLO-685, parent CLO-682. Builds on CLO-653 (composer picker) and CLO-645 (backend chat lifecycle).

Candidate: `53bdbd6a8` plus the uncommitted Stage 3 paths below, macOS, Bun 1.4.4. Parent owns integration and commit. No app restart, full monorepo suite, Direct removal, plan edit or commit was performed.

## Behavior

A shared Space's chat screen (`SharedHistory`) has New chat, and shows the form on its own when the Space has no chats. The machine menu lists only the machines of the Space's own backend account (machine IDs belong to one backend), grouped personal and team with the shared `Menu` components. A machine is disabled with its reason when it is offline, its worker does not advertise `chat.create` ("Can't run shared chats"), or, in the owner's view, it is not added to the Space. This computer's own machine is preselected only when it is available; otherwise the user chooses.

Start chat calls the established `POST /v1/spaces/:space/chats` through the connection's credential: machine, folder (first by default, a menu when several), workspace (Folder, or New worktree for a Git folder) and the team Git identity for every Git folder of the Space (the backend requires one per Git folder; a personal identity is never assumed). The backend remains the authority for membership, machine use and Space grant. A refusal stays on the form with its reason and the text; a retry of the same message to the same place reuses its command ID, so a lost answer does not make a second chat; nothing goes to the local daemon. The created chat is selected at once and its fixed backend, Space and machine come from the backend record.

The selected chat polls its command states (`GET .../chats/:chat`, tolerant of failure so the transcript stays readable). A follow-up uses `POST .../chats/:chat/messages` with its own idempotent command ID, offered only when the chat is ready and its machine is in the member's directory, online and advertises `chat.send`. Otherwise one short line replaces the box: Starting on X, Couldn't start: reason, Read-only, or Read-only: X is offline. The member's newest undelivered command shows Not delivered: reason, or Waiting for the machine. The header no longer says Read-only on every chat.

The ordinary composer of a local Space still creates chats only on the window's daemon. Its directory rows now read Offline or Start from a shared Space.

Not offered in the shared view: cancel, edit, fork, question answers, approvals, attachments, private visibility, task start. They stay absent rather than disabled controls.

## Changed paths

- `apps/desktop/src/renderer/features/backends/sharedChatMachines.ts` (new)
- `apps/desktop/src/renderer/features/backends/SharedChatStart.tsx` (new)
- `apps/desktop/src/renderer/features/backends/SharedChatReply.tsx` (new)
- `apps/desktop/src/renderer/features/backends/SharedChat.module.css` (new)
- `apps/desktop/src/renderer/features/backends/SharedChat.test.tsx` (new)
- `apps/desktop/src/renderer/features/backends/SharedHistory.tsx`
- `apps/desktop/src/renderer/features/chats/MachinePicker.tsx`
- `.briefback/distributed-backend/machine-picker.md`
- `.briefback/unified-machine-connections/stage3-evidence.md`

No daemon, protocol or main-process file changed: the renderer already forwards member routes through `backends.request`, and the backend routes and their authorization are CLO-645's.

## Checks before independent review

All exit 0.

- From `apps/desktop`: `bun run test src/renderer/features/backends/SharedChat.test.tsx src/renderer/features/backends/SharedHistory.test.tsx src/renderer/features/chats/MachinePicker.test.tsx` — 12 passed in 3 files. New fixtures: two backends where the other backend's machine is never offered; offline, old-worker and ungranted machines disabled with reasons; creation goes to the Space backend's connection with the chosen machine, folder, workspace and team identity, and the daemon's `command` is never called; a 403 stays on the form, the retry reuses the command ID, no fallback; a follow-up goes to the chat's backend message route; an undelivered command is named; offline history keeps no message box (existing test).
- From `apps/desktop`: `bun run typecheck` — main/renderer and scripts.
- Scoped `bunx biome check` over the 7 changed source, style and test files.

## Gaps

No running app, visual Electron review of the new-chat row, real backend, real worker or second physical machine. Non-owner Space grant is not visible to the member, so such a refusal appears only after Start chat, from the backend. A local project linked to a backend Space still shows no backend chats; remote creation from the ordinary composer stays disabled until that history appears there (product decision for the parent). Workspace preparation on the machine (folder mapping, clone, worktree) is the worker's existing `chat.create`; its failure arrives as the chat's `failed` state and is shown, not tested here against a real worker.

## Independent review

Defects fixed (3):

- The follow-up box (`SharedChatReply`) was not keyed by chat, so its draft, refusal text and retry key carried over when the member switched chats, and a send finishing after a switch cleared the other chat's draft. `SharedHistory` now keys it by `chat.id`. New fixture: a draft typed in one chat is gone after selecting another (it fails without the key).
- Enter during IME composition sent the message in both `SharedChatStart` and `SharedChatReply`; both now ignore `isComposing`, as the other editors do.
- `replyBlock` lowercased the whole reason, so `Not added to this Space` read `(not added to this space)`; only the first letter is lowercased now.

Checked and found sound: identity isolation (`SharedHistory` is keyed by connection identity and Space, so Start and Reply unmount on a switch and their `mounted` guards drop late answers); create command ID is reused only for an identical body (Git identities included); the read loop restarts on the new `chatId` and the list read includes the created chat; command-state read failures leave the transcript; machine reasons; UI copy has no trailing periods or middle dots; shared `Menu`/`ListBox` components.

Final checks, all exit 0: `bun run test` (SharedChat, SharedHistory, MachinePicker) 13 passed in 3 files; `bun run typecheck`; scoped `bunx biome check` over the 7 changed source, style and test files; `git diff --check`.

Left unfixed, none blocking: command states refresh only on the 3 second poll, so a Not delivered or Waiting line can lag a send by up to 3 seconds (fix: refetch the chat detail right after a successful send); a failed command-state read keeps the previous notice.

## Linked local project slice

Requested by the parent after the first review: a local project linked to a backend Space reaches that Space's backend chats and its authorized remote machines.

**Behavior.** When the project's link names a backend whose connection is signed in (`linkedSpaceChoice`), the project rail shows Shared chats under New chat. It replaces the main area with the same shared chat screen (backend list, transcript, New chat, follow-ups), with a Local chats button back; local chats, drafts and data are untouched and remain the default view. The ordinary composer's machine menu in such a project enables the machines of the linked backend that pass the same checks (online, `chat.create`, owner-visible Space grant), described Shared chat; picking one opens the shared new-chat form with that machine preselected. Machines of another backend read Not this Space's backend; when the linked account is signed out, every remote row stays disabled and the view falls back to the local chats screen. The local composer never sends to a remote machine: the backend create route has no model, mentions or attachment upload of the local composer, so the form is explicit rather than silently dropping them. The typed draft is not carried into the form.

**Changed paths (in addition to the list above).**

- `apps/desktop/src/renderer/features/backends/linkedSharedChats.ts` (new: linked Space resolution and per-project shared view state)
- `apps/desktop/src/renderer/features/backends/SharedHistory.tsx` (`start`, `onLocalChats`)
- `apps/desktop/src/renderer/features/backends/SharedChatStart.tsx` (`initialMachineId`)
- `apps/desktop/src/renderer/features/chats/MachinePicker.tsx`, `MachinePicker.test.tsx`
- `apps/desktop/src/renderer/features/chats/Composer.tsx` (passes the project to the picker)
- `apps/desktop/src/renderer/features/agents/AgentList.tsx` (Shared chats entry)
- `apps/desktop/src/renderer/shell/Shell.tsx` (project screen shows the linked shared view)
- `apps/desktop/src/renderer/features/backends/SharedChat.test.tsx`

**Checks before review, all exit 0.** From `apps/desktop`: `bun run test src/renderer/features/backends/SharedChat.test.tsx src/renderer/features/backends/SharedHistory.test.tsx src/renderer/features/chats/MachinePicker.test.tsx src/renderer/features/chats/Composer.test.tsx src/renderer/features/agents/AgentListWorking.test.tsx src/renderer/features/agents/openNewChat.test.ts src/renderer/shell` — 378 passed in 19 files. New fixtures: linked Space resolves only for a signed-in account and not for an unlinked project; the linked picker enables only the linked backend's eligible machine, names the other reasons, and a pick opens the form without any write; signed-out linked backend keeps every remote row disabled; the linked shared screen opens on the picked machine, creates through the linked backend's connection with that machine, never calls the daemon, and Local chats returns. `bun run typecheck`; scoped `bunx biome check` over the 9 touched files; `git diff --check`.

**Gaps.** No Electron visual check of the rail entry or the switch. The per-project shared view state is in memory only (a reload returns to local chats). The shared screen's own rail repeats the project select in place of the local rail.

## Independent review of the linked slice

Defects fixed (1):

- The per-project shared view state survived a sign-out, a link change and an account switch, so signing in again (or as another account) reopened the shared view, and the new-chat form on the old pick, without a press. Entries now carry the identity of the account and Space they were opened for (`keyOf`): `linkedSharedChats.of(projectId, choice)` returns nothing for any other identity, and `show(projectId, choice, machineId)` records it. New fixture: an entry is not returned when signed out or for a different user.

Checked and found sound: `SharedHistory` key (`keyOf` includes connection, backend, user and Space, plus `start.at`, so an account switch, a link change and a repeated pick remount and drop late answers); `linkedSpaceChoice` reads only observable store fields and `linkedSharedChats.entries` is an observable map (components are observers through the Vite plugin); the picker's `onSelectionChange` fires for an unselected key under fixed `selectedKeys` (the existing fixture clicks a row), ignores `active` and any connection other than the linked one, and disabled rows cannot be picked; `SharedChatStart` falls back to this computer when a preselected machine is not a choice of the current account, so a stale id never routes anywhere; `project.source` of a linked project is the backend source of its link (assignees, machine names, tasks), with the directory's machine names as the fallback; UI copy has no trailing periods or middle dots; the rail entry is a button like New chat, the machine rows are shared `Menu` items.

Final checks, exit 0: from `apps/desktop`, `bun run test` over the listed files (18 files, 377 passed); `bun run typecheck`; scoped `bunx biome check` over the 9 slice files (after `biome format` on `MachinePicker.tsx`); `git diff --check`.

Left unfixed, none blocking: a project rename does not change the Space name the linked view shows (the picker passes an empty name; only the id is used); `JSON.parse` of a picked key assumes the machine row ids, which only enabled rows can produce (fix: wrap in try and ignore).

## Fix: no fallback from a chosen machine

Integration review (parent) found that `SharedChatStart` used `current ?? fallback`: a chosen or preselected machine that left the directory was replaced by this computer, so Start chat could target it silently.

**Fix.** This computer is only a default while no machine was chosen (`machineId === undefined`). A chosen machine (menu pick, or the linked composer's preselection) that is missing leaves the form without a machine: the pill reads Choose a machine (`Machine: none`), the line says The chosen machine is no longer available, choose another, and Start chat is disabled. When it reappears it is selected again. On send, the machine in the body is pinned as the explicit choice, so a directory change during or after the request cannot move the message or its retry elsewhere.

**Fixtures** (`SharedChat.test.tsx`, "fixed machine choice"): default This Mac → pick Build server → Build server leaves the directory → no machine, reason shown, Start chat disabled, no write → Build server returns → selected again, creation goes to `machine_build`; and a linked preselection of a machine that is not listed makes no write and does not show This Mac. Both fail with the old line restored (2 failed of 11) and pass with the fix.

**Checks, all exit 0.** From `apps/desktop`: the focused list (`SharedChat`, `SharedHistory`, `MachinePicker`, `Composer`, `AgentListWorking`, `openNewChat`, `src/renderer/shell`) — 381 passed in 19 files; `SharedChat.test.tsx` again after formatting — 11 passed; `bun run typecheck`; scoped `bunx biome check` over the 12 Stage 3 files; `git diff --check`.

**Review.** A two-line logic fix with a regression fixture proven to fail without it; reviewed by the implementer only, no separate reviewer thread.
