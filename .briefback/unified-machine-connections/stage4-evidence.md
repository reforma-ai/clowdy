# Stage 4 evidence

Task: CLO-686, parent CLO-682. Builds on Stage 3 (CLO-685, `6ce9d2d3a`).

Candidate: `6ce9d2d3a` plus the uncommitted Stage 4 paths below, macOS, Bun 1.4.4. Parent owns integration and commit. No app restart, full monorepo suite, Direct removal, plan edit or commit was performed.

## What Direct is today

Direct is the remote environment (`apps/desktop/src/main/remote/`, contract `src/shared/remote.ts`, renderer `features/remote/`, guide `apps/desktop/AGENTS.md` > Remote environments): the whole window talks to one Clowdy daemon on a Linux host through an SSH local forward. Every daemon feature therefore works on that host as it does locally (chats, files, terminal, Git, servers, providers, worktrees), and the renderer only guards what needs *this* computer's disk or programs (`remoteMode()`, `useRemoteMode()`, `nativeFolderDialog()`, `remoteEnvironments`).

The collaboration-backend model does not move the window to another daemon. A shared chat is pinned to a machine at creation and reached only through backend routes. Parity is therefore not "the same features remotely": each Direct surface either maps to an existing scoped backend contract, stays local to this computer's own projects, or is unavailable for a remote machine.

## Supported scoped backend contracts (exact, at `6ce9d2d3a`)

Member routes of `apps/daemon/src/backend/server.ts`, types in `packages/protocol/src/backend.ts` (`BackendChatRoutes`, `BACKEND_MACHINE_OPS`), rules in `apps/daemon/src/backend/README.md` > Machines, Chats and `.briefback/distributed-backend/github-service.md`.

| Contract | Route | Authority |
| --- | --- | --- |
| Machine directory | `GET /v1/machines` | Owner, or team members it is shared with and not restricted from; others `404` |
| Space grant | `POST /v1/machines/:id/spaces` | Owner while a member of the Space's team, or admin |
| Ping | `POST /v1/machines/:id/requests` op `machine.ping` only; `chat.*` refused with `403` | User allowed on the machine |
| Folders | `GET/POST /v1/spaces/:space/folders` | Space team member; plain folders are mapped on the machine by its owner only |
| Chat list, detail, transcript | `GET .../chats`, `.../chats/:chat`, `.../items?after=` | Space member; private chats creator only; readable with the machine offline |
| Create | `POST .../chats` (`machineId`, `folderId`, `workspace`, `gitIdentities`, `taskId`, `mode`, `visibility`) | Machine use + Space grant, checked again before delivery; personal Git identity only on own machine |
| Send | `POST .../chats/:chat/messages` (`mode: steer`, attachments up to 40 KB) | Same as create |
| Cancel | `POST .../chats/:chat/cancel` | Same as a message |
| Respond | `POST .../chats/:chat/responses` (`answer` or `decision`) | Reader allowed on the machine; `allow_always` machine owner only (`403`) |
| Withdraw | `POST .../chats/:chat/commands/:command/withdraw` | The command's sender, while `pending` |
| Edit | `POST .../chats/:chat/edits` | Own message only; `409` when it would drop others' messages |
| Fork | `POST .../chats/:chat/forks` | Reader allowed on the machine; private source forks private |
| Task link | `GET/POST .../chats/:chat/tasks` | Chat reader |
| Team GitHub | `POST /v1/spaces/:space/github/execute` (`identity: team`, fetch, push, PR) | Ready chat, exact chat machine and folder, Space and installation grants; no personal fallback |

Worker operations are exactly `machine.ping`, `chat.create`, `chat.send`, `chat.cancel`, `chat.edit`, `chat.fork`, `chat.respond`. There is no backend contract for files, terminals, Git status/diff/commit, dev servers, browser, provider install or sign-in, or arbitrary commands on a machine, and this stage adds none.

## Inventory and disposition

"Shared view" is `SharedHistory` (backend-only Space, or a linked local project switched to Shared chats). "Local" is this computer's daemon, unchanged.

### Chat lifecycle

| Surface | Direct | Shared view disposition |
| --- | --- | --- |
| New chat (composer, machine pill `MachinePicker`) | Remote daemon's `chat.create` | Stage 3: backend `POST .../chats` on the chosen machine, fixed at creation, no fallback |
| Send follow-up | Remote daemon | Stage 3: backend messages route |
| Stop a running turn | Remote daemon `run.cancel` | **Wired (this stage)**: Stop beside Send while `runStatus` is active and the machine is usable for `chat.cancel` (`SharedChatReply`) |
| Answer a question, decide an approval | Remote daemon `run.answer`/`run.decide` | **Wired (this stage)**: `StreamView` `onAnswer`/`onDecide` → `responses`; only while the machine is usable for `chat.respond`, else the cards read "Waiting for an answer". Allow for session is shown only to the machine's owner (`useSharedResponses`) |
| Withdraw an undelivered message | n/a | **Wired (this stage)**: Withdraw beside "Waiting for the machine", also while the machine is offline |
| Edit, fork, steer, attachments, private visibility, task start, model choice, mentions | Remote daemon | Unavailable: controls absent in the shared view. Backend contracts exist for edit, fork, steer, small attachments and task start; they need product UI (see Gaps) |
| Archive, rename, delete a chat | Remote daemon | Unavailable: no backend contract |

### Files, terminals, servers, browser

| Surface | Direct guard | Shared view disposition |
| --- | --- | --- |
| Side panel (Files, Docs, Changes, Terminal, Servers, Browser, Info, Ask) | Works on the remote daemon | Backend-only Space: no panel (existing). Linked project switched to Shared chats: **panel now hidden (this stage)**; before, this computer's folder, terminal and Git sat beside a chat running on another machine |
| Quick file search, title-band search, panel/terminal/tab shortcuts, Cmd+N local new chat, Ask | Remote daemon | Off while shared chats show (`RootStore.sharedChatsShown`, `shellCommands`, `Shell`, `TitleBand`, `FloatingSideChats`) |
| Links to the built-in browser | Remote guard on file previews (`BrowserSitePreview`) | Shared chats send links to the system browser, as backend-only Spaces did (`BrowserLinks`) |
| Images, file chips, paths in transcript | Remote paths shown, not resolved | `machineContentUnavailable` (Stage 3): never resolved on this computer |
| Open with, Open in browser, folder repair, clipboard files, pasted files, Finder dialogs | `useRemoteMode`/`nativeFolderDialog` hide them on a remote daemon | Local projects only; not offered in the shared view (no file surface) |
| Dev servers (`serversAreRemote`) | Address on the host | Unavailable for remote machines: no backend contract |

### Git and workspaces

| Surface | Direct | Shared view disposition |
| --- | --- | --- |
| Workspace at creation (folder, new worktree, base) | Remote daemon | Stage 3: `workspace` + `gitIdentities` on create; team identity for every Git folder |
| Changes tab (status, diff, commit, push, PR, branch, discard) | Remote daemon | Unavailable for a remote machine. Routed chats running *on this computer* keep the local Changes with the chat's identity gate (`gitHubPolicy.ts`, `gitHubIdentityGate`), unchanged |
| Team fetch/push/PR (`github/execute`) | n/a | Contract exists, not wired: needs Changes-like status of the remote chat, which has no contract |
| Worktree menu, clone repository, add folder | Remote daemon, typed paths | Local projects only. Shared Space folders are portable (`POST .../folders`), mapped on each machine by its owner |

### Providers and settings

| Surface | Direct | Disposition |
| --- | --- | --- |
| Settings > Providers (install, sign in, models) | Lists and signs in the host's agents | Local only. Remote machines keep their providers and credentials worker-local by design (README > Scoped settings); no remote provider management contract |
| Shared preferences | n/a | Existing scoped settings UI (CLO-654) |
| Settings > Environments, RemoteBanner, RemoteIndicator, Unreachable page, launch dialog | Direct itself | Stage 5 removes |

### Navigation and identity

- `SharedHistory` remains keyed by connection, backend, user and Space; Stop, Withdraw and responses are inside it and name `chatPath(chat)` of the selected chat only, with `connection.id` of that identity. An account switch unmounts them.
- `sharedChatsShown` uses the same `linkedSharedChats.of(projectId, linkedSpaceChoice(...))` as the project screen, so a sign-out or account switch restores the local screen and its panel together.
- No new route, generic command, filesystem or execution path; nothing is sent to the window's daemon from the shared view (fixtures assert `transport.command` is never called).

## Changed paths

- `apps/desktop/src/renderer/features/backends/sharedChatActions.ts` (new: `chatPath`, `chatActionAllowed`, `chatRunActive`, `useCommandIds`, `useSharedResponses`)
- `apps/desktop/src/renderer/features/backends/SharedChatReply.tsx` (Stop, Withdraw, status under the read-only line)
- `apps/desktop/src/renderer/features/backends/SharedHistory.tsx` (responses into `StreamView`)
- `apps/desktop/src/renderer/features/backends/sharedChatMachines.ts` (`chat.cancel`, `chat.respond` in the op type)
- `apps/desktop/src/renderer/stores/RootStore.ts` (`sharedChatsShown`)
- `apps/desktop/src/renderer/shell/shellCommands.ts`, `shellCommands.test.ts`, `Shell.tsx`, `TitleBand.tsx`
- `apps/desktop/src/renderer/features/sidePanel/useSidePanel.ts`, `useChangesSummary.ts`
- `apps/desktop/src/renderer/features/browser/BrowserLinks.tsx`, `features/sideChats/FloatingSideChats.tsx`
- `apps/desktop/src/renderer/features/tasks/DetailPanel.tsx` (a task's local chats are not listed in the shared view, where opening one changed the hidden local selection)
- `apps/desktop/src/renderer/features/backends/SharedChat.test.tsx`
- `.briefback/unified-machine-connections/stage4-evidence.md`

No daemon, protocol or main-process file changed.

## Checks before independent review

All exit 0, from `apps/desktop`:

- `bun run test src/renderer/features/backends/SharedChat.test.tsx` — 15 passed. New fixtures: owner answers an approval and stops the run through the chat's routes, no daemon command; Allow for session absent on a colleague's machine; offline machine keeps the cards read-only ("Waiting for an answer"), no Stop, and Withdraw posts the sender's pending command; `sharedChatsShown` true only while the linked view shows and false after sign-out. With the owner check and the machine gate removed, 2 of the new fixtures fail.
- `bun run test` over `features/backends`, `features/sidePanel`, `shell`, `features/browser`, `features/sideChats`, `stores`, `features/remote`, `features/changes`, `MachinePicker`, `Composer`, `ApprovalCard`, `QuestionCard` — 126 files, 2081 passed.
- `bun run test src/renderer/shell src/renderer/stores/browserOff.test.ts src/renderer/features/agents/Screen.test.tsx src/renderer/features/settings/projects/ProjectsPage.test.tsx` — 16 files, 525 passed (after making `sharedChatsShown` required in `ShellCommandsRoot`).
- `bun run test src/renderer/features/tasks` — 35 files, 887 passed (after the `DetailPanel` guard).
- `bun run typecheck`; scoped `bunx biome check` over the 15 changed source and test files; `git diff --check`.

## Gaps (remaining, not parity)

1. **Edit, fork, steer, attachments, task start in the shared view.** Backend contracts exist; need message actions gated by `actorUserId` and `canEdit`/`canFork`, a fork target flow, a steer toggle and a 40 KB attachment limit in the UI. Reference: `BackendChatRoutes` edits/forks, README > Chats.
2. **Remote Changes, files, terminal, servers, browser.** No scoped backend contract; a remote machine's workspace is not visible. Any future contract needs separate review (out of plan scope).
3. **Team GitHub operations from the desktop.** `github/execute` is not wired; depends on (2) for status and branch facts. CLO-656, CLO-659 remain Review.
4. **Personal Git identity at creation on one's own machine.** Stage 3 always sends `team`; the backend permits `personal` on the requester's own machine. Needs the selector of CLO-656.
5. **Providers on remote machines.** No remote provider management; worker-local by design. Model choice is not offered at creation.
6. **Refused responses.** As for local chats, a refused answer shows a toast and the question card's custom text is cleared (`QuestionPanel` drops the draft after `onAnswer` resolves).
7. **Polling.** Command and run states refresh on the 3 s poll; Stop and Withdraw lag that long. No push of transcript changes exists.
8. **Not checked.** No running app or Electron visual review of Stop/Withdraw/cards, no real backend, worker, second machine or live provider run.

## Independent review

Separate reviewer agent (Sonnet), given the diff, the backend contract and the constraints, not the implementer's conclusions.

Defect fixed (1): Withdraw was hidden while an error showed, so a failed Stop or send hid the way to withdraw a still-pending message until the next action (`SharedChatReply`, status row). Withdraw now shows whenever the member's newest command is pending.

Taken from its notes: the Stop command ID was keyed `'cancel'` for the life of the box, so a much later Stop after a failed one could return the old command. The key is now `cancel:<runStatus>:<seq>`: a retry at the same point reuses its ID, a later Stop is a new command.

Checked and found sound by the reviewer: response idempotency keys (`<itemId> answer:<text>`, `<itemId> decision:<decision>`), owner-only Allow for session, gating on a ready chat and an online machine advertising the op, no stale closure across chats or accounts (`SharedChatReply` keyed by chat, `History` by identity), no `transport.command`, hook order, `sharedChatsShown` computed and consistent with `ProjectScreen`, local projects unchanged, copy rules, fixtures fail without the change.

Left unfixed, not blocking: Stop is hidden when a machine advertises `chat.cancel` but not `chat.send` (no such worker exists; `replyBlock` checks `chat.send` first).

## Final checks

All exit 0, from `apps/desktop` on `6ce9d2d3a` plus the paths above:

- `bun run test` over `features/backends`, `features/sidePanel`, `shell`, `features/browser`, `features/sideChats`, `stores`, `features/tasks`, `features/remote`, `features/changes`, `MachinePicker`, `Composer`, `ApprovalCard`, `QuestionCard`, `agents/Screen.test.tsx`, `settings/projects/ProjectsPage.test.tsx` — 163 files, 3241 passed.
- `bun run typecheck`; scoped `bunx biome check` over the 15 changed source and test files; `git diff --check`.
