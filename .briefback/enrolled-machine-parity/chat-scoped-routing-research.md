# Chat-scoped machine routing: research (CLO-757 parity, correction)

Status: research only. No source, test, commit, full suite, live host or app restart. Snapshot of the shared worktree on 2026-12-11 (`d8827dcd3` plus uncommitted Stage 2/3 work from other agents). Sources were read directly; no CodeGraph index exists for this checkout, so search was by grep and file reads. Line numbers are approximate to the snapshot.

## 1. Correction

The product is one window in which the user creates a chat, picks a machine, and the chat's git worktree is created on that machine. Selecting any chat then routes that chat's side panels (Files, Docs, Terminal, Git, worktrees, previews) to its machine. Local and remote chats are interleaved in one window. The chat (and its worktree) owns the machine choice. No Settings > Machines "Open workspace" step is required. The whole-window enrolled mode in the current parity plan (Stage 3 `connectEnrolled`, `enrolled-http-sse`, reload on switch) is superseded for this path. SSH and tunnel environments are unaffected.

## 2. What exists today (facts)

**Window-level machine selection (the thing to retire for this path).**
- `apps/desktop/src/renderer/root.ts:73` creates one transport per window from `createTransport(config)`. `config.mode === 'enrolled-http-sse'` means the whole window talks to one remote daemon (`root.ts:52-58`, `:98-103` disables canonical local Spaces).
- `apps/desktop/src/main/remote/service.ts:116-119` `windowAddress()` returns the enrolled loopback address for the whole window; `:95-110` `select`; `:280-315` `connectEnrolled`; `:358-413` `#activate`, which calls `reloadWindows()` when `windowsMustReload` says so.
- `apps/desktop/src/main/remote/source.ts:24-31` `windowsMustReload` treats any selection change or enrolled address/token change as a reload.
- `apps/desktop/src/main/index.ts:895-905` `getDaemon` returns the remote address for the whole window; `:859-868` the browser control follows it.
- `apps/desktop/src/renderer/features/remote/EnrolledSelection.tsx`, `enrolledActions.ts`: the "Working on <machine>" banner, "Use This Mac", "Retry workspace". `enrolledActions.ts` `openEnrolledWorkspace` re-checks account, Directory and `workspace.access in owner|granted` before `bridge.connectEnrolled`.
- `apps/desktop/src/renderer/features/chats/MachinePicker.tsx:27-…` `active` label is a window-level concept (`remoteEnvironments`, `thisComputerName()`). Selecting a machine only calls `linkedSharedChats.show` for a linked Space; other choices are disabled.

**Routed (backend-pinned) chats already exist and are per chat.**
- Creation: `apps/desktop/src/renderer/features/backends/SharedChatStart.tsx:26-…` takes `choice: SharedSpace`, a `machineId` picked in the form, a folder, `worktree` boolean and `visibility`. It posts to the backend route `POST /v1/spaces/:space/chats` (`packages/protocol/src/backend.ts:~355-369`, body `{ commandId, machineId, folderId?, gitIdentities?, visibility?, workspace?: BackendChatWorkspace, taskId?, text?, mode? }`). It never falls back to this computer.
- Backend: `apps/daemon/src/backend/chats.ts:386` `preflightCreate` checks member, Space writable, machine identities (`initialIdentities`), folder, worktree needs Git (`:399`), task start. `BackendChat` (`packages/protocol/src/backend.ts:290-312`) carries `machineId`, `folderId`, `workspace` (`root` or `worktree{base?}`), `visibility`, `state`, `runStatus`, `seq`. It has no worktree path or local chat id.
- Machine side: `apps/daemon/src/backend/worker/chats.ts:239` `create` validates Git identity (`personal` needs owner; `team` needs a scoped folder link), serializes per Space, then `prepare` (`:323`) runs `WorkspaceProvisioner` for every Space folder (managed clone root, scoped Git access via `folderLinks`), creates or finds the local project for the Space (`project()`), and runs the local daemon command `chat.create` with `workspace: { mode: 'new', base? , branchPrefix? }`. For `team` identities the base is resolved by `teamWorktreeBase` (`worker/teamBase.ts`) after a scoped fetch, to an immutable commit.
- Mapping: worker SQLite (`apps/daemon/src/backend/worker/store.ts:73-87`): `memberships`, `project_links(projectId → backendId, spaceId)`, `folder_links`, `chat_links(backendId, chatId → localChatId, projectId, folderId, gitIdentity)`, `transcript_outbox`, `local_task_chats`. The worktree path lives only on the worker, in the local project.
- Transcript: backend stores `BackendChatItem` rows (`GET .../items`, readable while the machine is offline per `backend.ts:371`). Chat content is not live from the worker to the desktop; the worker pushes outbox entries.
- Continuation: `packages/protocol/src/backend.ts` says a team chat is read by every team member and continued by "those allowed on its machine". Reading never grants machine access. Commands are `chat.send|edit|cancel|respond|fork|…` as `machine` requests (`BackendMachineOp`).
- Desktop display: `apps/desktop/src/renderer/stores/RootStore.ts:328-…`; shared Spaces are separate "projects" with `backendOnly = true` (`RootStore.ts:417`, `sharedProject`, `sharedSpaces` `:79`, `:83` concatenates them after local projects). `apps/desktop/src/renderer/shell/Shell.tsx:119-121` renders `SharedHistory` instead of `ProjectScreen` for `backendOnly`. `linkedSharedChats.ts` lets a linked local project show its Space's chats in place of local chats, but only while the backend account is connected (`linkedSpaceChoice`).
- Side panels are disabled for backend-only projects: `shellCommands.ts:104,246`, `BrowserPreview.tsx:43`, `BrowserLinks.tsx:33,42,64`, `tasks/DetailPanel.tsx:254-269`, `tasks/Screen.tsx:447`.

**Per-project store seam.**
- `RootStore.ts:412` `new ProjectState(this.transport, project)`: each project's state takes the single window transport at construction. `ProjectState.ts:130` constructor `(transport, project)`. `ProjectState` drives chats, tasks, runs and `BackendTaskSource` for backend-only projects.
- Side-panel stores are not per project: `streams: new StreamStore(transport)`, `models`, `projectIcons`, `github`, `gitlab`, `browserSettings` all take the window transport (`RootStore.ts:~245-250`). About 74 renderer modules import the transport or `root`; the true seam size is not measured.
- `currentPlace` (`features/sidePanel/currentPlace.ts`) already models a Place = folder + optional worktree (`chatPlace`, `placeKey`), which is reusable for a remote place.

**Backend workspace transport (the route table).**
- `packages/protocol/src/backendWorkspace.ts:9-135` lists the finite operations; `LIVE` includes file read/write/watch/search, `project-*`, `chat-workspace` (`GET /v1/chats/:id/workspace`, `:320`), `chat-items`, `run-items`, `task-*`, `git-*` reads and local Git writes, `terminal-*`, `workspace-command`. Paths and IDs are daemon-local (`/v1/chats/${ID}`), not backend chat IDs.
- `apps/desktop/src/main/backends/workspaceConnection.ts:118` listens on `127.0.0.1` with a random per-instance token; `#serve` forwards only routes the table classifies. This is a finite adapter, not a generic proxy, and it is the seam to reuse. Its status maps 401/403/404 to `revoked`, else `offline` (after d8827dcd3).
- `apps/desktop/src/main/backends/service.ts:320-380` `openWorkspace`-style flow: saved connection, `#target`, identity check (`client` principal, same `userId`, same `backendId`), epoch guard, `WorkspaceConnection`.
- Authorization: `apps/daemon/src/backend/machines.ts:192` `authorizeWorkspace(actor, machineId)`: `not_found` unless the caller can use the machine, `forbidden` unless `owner` or `granted`. It is machine-scoped, not chat-scoped. `apps/daemon/src/backend/workspace/sessions.ts:161-…` `create(token, machineId)` binds a 30-second session to `machineId`, the peer and epochs.
- Command guard: `apps/daemon/src/backend/workspace/commands.ts:11-35` `localWorkspaceCommand` refuses any command touching a linked project or a routed chat (or its parents and threads). `:38` `localWorkspaceProject` is the machine-side check. Routed chats are therefore excluded from the workspace command path on purpose.

**Commit d8827dcd3** (what it fixed, reusable): `WorkspaceConnection` preflight now allows `x-clowdy-protocol` (required by the renderer's HTTP transport); 401/403/404 map to `revoked`; `RemoteService.address()` returns none while failed; reconnect reloads the window only when `windowsMustReload` says so; the Machine sheet copy no longer says "not available yet". Acceptance `stage3-electron-acceptance.md` (on `2a403a301`) had confirmed the loopback adapter, credentials and file read/write/terminal over a real remote daemon, but only on the whole-window path.

## 3. Reusable from the current work

- `WorkspaceConnection` (route-table adapter, session lifecycle, status, preflight headers, revocation mapping): reuse per machine and per chat scope.
- `BackendService` workspace epochs and identity checks (`service.ts` `#assertWorkspace`, `#identity`, `#target`): reuse, keyed by chat binding rather than the window's one selection.
- Backend `authorizeWorkspace`, `machine.workspace` grants, session invalidation, route classification (`classifyBackendWorkspaceRoute`), strict body parsing, `workspace-command` guard: reuse as the authority layer; add a chat-scoped authorization next to it.
- Worker `chat_links`, `project_links`, `folder_links`, `WorkspaceProvisioner`, `teamWorktreeBase`, `chat.create` with `workspace: { mode: 'new' }`: already provision a remote worktree per chat. Reuse unchanged.
- `SharedChatStart`, `chatMachineBlock`, `chatMachineGroups`, `sharedChatMachines.ts`, `MachinePicker` grouping (`groupMachines`) and the "no fallback" rule: reuse for the machine choice in the new-chat composer.
- `currentPlace`/`Place`, `placeKey`, `chatPlace`: reuse for remote places.
- `linkedSharedChats` (per-project view state keyed by account and Space): reuse for the link-and-start path; its per-project keying must not block interleaving.
- `EnrolledSelection` banner pattern (failed/offline/revoked copy): reuse as a per-chat status, not as a window banner.

## 4. Must be redesigned or removed for this path

- Window-level `remoteEnvironments.enrolled` as the active environment, `enrolled-http-sse` window mode, `getDaemon` returning the enrolled address for the whole window, and `windowsMustReload` for enrolled selections. Keep SSH and tunnel behavior unchanged.
- `RemoteService.connectEnrolled` and "Open workspace" on the Machines page as the way to reach a remote workspace. It may remain as a full-machine view only if the product still wants it (Decision 4).
- `EnrolledSelection` "Use This Mac" and reload-on-switch; `sameDaemonSelection`; `canonicalLocalSpaces` disabled for enrolled windows (`root.ts:98-103`).
- The `active` machine label in `MachinePicker` (a window concept). The label becomes the selected chat's machine.
- The separation of routed chats into `backendOnly` "projects" that replace the screen (`Shell.tsx:119`). Routed chats must appear in the same list as local chats, selected by chat.
- `ProjectState` and the side-panel stores receive one window transport. They need a transport chosen from the selected chat's binding (`ProjectState` per project remains; panels resolve transport per chat).
- Unpair blocked while an enrolled selection is active (Stage 3 defect 3): disappears when the window stops selecting a machine.
- Backend workspace routes keyed only by daemon-local IDs: a chat-scoped route must accept a backend `chatId` and let the worker translate it through `chat_links`, so the desktop never learns local IDs for routed work.

## 5. Per-chat binding and lifecycle

**Binding (desktop, per chat).** `{ kind: 'local' }` or `{ kind: 'routed', connectionId, backendId, userId, spaceId, chatId, machineId, folderId, workspaceMode: 'root' | 'worktree' }`. The binding is fixed at creation: a routed chat cannot move to another machine (`machineId` is immutable in `BackendChat`). "Switching machines" means selecting another chat, or starting a new routed chat on another machine.

**Transport per binding.** One loopback `WorkspaceConnection` per (connectionId, machineId, scope), created when a routed chat is first selected and closed when no selected or open UI needs it. Two machines are two adapters with separate addresses and tokens, so no window reload is needed. The renderer receives a `Transport` built from that adapter's address for its panels; the window transport stays the local daemon.

**Lifecycle.**
- Create: composer pick machine → `POST /v1/spaces/:space/chats` (backend) → `pending` → worker `chat.create` → `ready` with `chat_links`. The worktree exists after provisioning; `BackendChat.state` shows `failed` with `error` if not. Worktree base is an immutable commit for team identities.
- Select: the chat's binding opens (or reuses) the adapter; the session is checked by `authorizeChatWorkspace` (new); panels read the chat's place. Offline or missing worker: the transcript still shows (backend items), panels show an offline state.
- Switch local↔routed or routed↔routed: no reload. The old adapter stays open for a grace period only if a panel has a stream; otherwise it closes.
- Revocation: chat-scoped session ends when the member loses chat read, machine use, Space membership or the chat's visibility changes; full-grant revocation does not affect chat-scoped reads unless the grant was the basis.
- Worker restart: streams end; `chat_links` survives; the adapter reconnects like `WorkspaceConnection.reconnect` does (never replaying writes).
- Chat archive/delete: routed chat deletion with workspace removal is refused (`commands.ts`); the worktree removal stays a worker action with explicit confirmation.

## 6. Shared scoped chat versus explicit full workspace grant

Three tiers, with the intended authority each implies:

1. **Chat continuation (exists).** Team members read the chat and send messages if they may use the machine. The agent runs on the machine as its owner's OS account. This is already the design; it means shared chats can make the agent act on the machine. Flag this to the user as an existing fact, not a new grant.
2. **Chat place reads (proposed).** Files list/read, Git status/diff/head, docs and worktree list, limited to the chat's own place (its folder or worktree). Requires: chat readable by the caller, machine usable, chat not private to another member, and the worker translating the backend chat ID. No terminal, no paths outside the place, no project-wide tree, no machine files.
3. **Full workspace (exists).** `authorizeWorkspace` owner or `granted`: terminals, arbitrary paths, Git writes outside a chat, Browser/previews of arbitrary ports, provider login.

Recommendation: tier 2 for reads, and the terminal is tier 3 only, because a shell is not confined to a worktree. Tier 2 writes (file save, Git commit) are a decision (Decision 2).

## 7. Unlinked local project provisioning

A remote worktree needs code on the machine. Requirements found in the code:
- The folder must be a Git repository with a remote the worker can fetch with its own or scoped credentials (`WorkspaceProvisioner`, `folderLinks`, `denyClone`). A non-Git folder cannot use a worktree (`preflightCreate` `:399`).
- Uncommitted local changes do not travel. The remote uses the committed base (or a team base after scoped fetch).
- A project must become a Space folder first (`folders` on the backend, `folder_links` on the worker, `project_links` through `apps/daemon/src/backend/worker/cli.ts link`). Today only a member's explicit link does this; the composer cannot create it.
- Publishing a local path to a Space exposes its name, remote URL and Git identity choice to Space members. This is a product decision with a privacy cost (Decision 3).

## 8. Product decisions needed

1. **Machine choice for unlinked projects.** Offer "link to a Space and start on machine" in the composer, or require the project to be linked first? Recommendation: explicit link step, one confirmation naming the Space and the remote URL.
2. **Tier 2 writes for shared chats.** Allow file save and Git commit in a routed chat's worktree for members who may use the machine, or read-only? Recommendation: read-only first; writes after a separate review, since they run as the machine owner's OS account.
3. **Publishing local paths to a Space.** Confirm what is shared (folder name, remote URL, identities) and who may publish.
4. **Retire or keep Open workspace.** Keep the full-machine view for owner and granted members as a separate entry, or remove it? Recommendation: keep it, but off the chat path, labelled as full machine access.
5. **Terminal in routed chats.** Tier 3 only (recommended) or per-chat shell confined to the worktree (not a real confinement).
6. **Sidebar grouping.** One list sorted by time with machine chips, or grouped by machine? Recommendation: one list, machine chip per routed chat, offline shown in the row.
7. **Previews.** Managed servers on the chat's machine only; keep the "no arbitrary destination" rule.
8. **Offline behavior.** Keep the transcript readable and disable panels, or freeze the chat? Recommendation: transcript readable, panels show offline state with the machine name.

## 9. Ordered stages (proposal, each separately reviewed and committed)

Each stage lists owned paths and acceptance. Sizes are rough.

**S0. Decisions (no code).** Settle 1 to 5 above with the user. Blocks S1 and S5.

**S1. Chat-scoped authority (backend and protocol).**
- Owns: `packages/protocol/src/backendWorkspace.ts` (+ test), `packages/protocol/src/backend.ts` (chat-scoped session shape), `apps/daemon/src/backend/workspace/sessions.ts`, `apps/daemon/src/backend/workspace/commands.ts`, `apps/daemon/src/backend/machines.ts` (new `authorizeChatWorkspace` beside `authorizeWorkspace`, no change to it), `apps/daemon/src/backend/chats.ts` (read helper only), `apps/daemon/src/backend/worker/workspace.ts` (chat ID translation via `chat_links`).
- Acceptance: a chat-scoped session opens only for a chat the caller reads and may use on the machine; private chat of another member refused; scoped non-member refused; terminal and arbitrary-path operations not admitted under chat scope; chat-membership or machine-share removal closes sessions; full grant untouched; daemon tests for each refusal.

**S2. Per-machine adapter and binding (desktop main).**
- Owns: `apps/desktop/src/main/backends/workspaceConnection.ts` (reuse, add scope), `apps/desktop/src/main/backends/service.ts` (open per machine/chat, close policy), `apps/desktop/src/main/ipc.ts` and `preload/index.ts` (one IPC to open a chat place, typed).
- Acceptance: two machines open at once with separate addresses; no window reload; revocation maps to `revoked`; adapter closed when unused; no fallback to local.

**S3. Renderer transport per binding.**
- Owns: `apps/desktop/src/renderer/daemon/` (factory keyed by binding), `apps/desktop/src/renderer/stores/RootStore.ts` and `ProjectState.ts` (transport selection by selected chat), `apps/desktop/src/renderer/root.ts`.
- Acceptance: a selected routed chat's stores read its machine; local chats keep the window transport; `backendOnly` screen no longer replaces the local screen.

**S4. Create on machine from the composer.**
- Owns: `apps/desktop/src/renderer/features/chats/MachinePicker.tsx`, `Composer.tsx`, `features/backends/SharedChatStart.tsx`, `linkedSharedChats.ts`, `sharedChatMachines.ts`; backend `apps/daemon/src/backend/chats.ts` only if decision 1 needs it.
- Acceptance: choose machine, create worktree chat, worktree exists on the remote worker (checked on the worker); folder not Git refused; offline machine refused with reason; no fallback.

**S5. One list, interleaved chats.**
- Owns: `features/agents/` (list), `shell/` (selection), `stores/UiStore.ts`.
- Acceptance: local and routed chats in one list; selection switches panels without reload; machine chip and offline state.

**S6. Side panels per place.**
- Owns: `features/sidePanel/`, `features/files/`, `features/changes/`, `features/worktrees/`, `features/terminal/` (terminal only if decision 5 allows), `features/browser/` (managed previews only).
- Acceptance: Files read, Docs, Git status and diff for the routed worktree; each panel shows offline/revoked state; no write unless decision 2 allows it.

**S7. Unlinked project provisioning (conditional on decision 1 and 3).**
- Owns: `apps/desktop/src/renderer/features/backends/LinkedPreferences.tsx`, `SpaceBackendSection.tsx`, backend folder routes in `apps/daemon/src/backend/` (Space folders), worker `link` path.
- Acceptance: non-Git and no-remote folders refused with reason; link confirmation names the Space and remote; a linked folder clones and creates a worktree.

**S8. Retire the whole-window enrolled path (conditional on decision 4).**
- Owns: `apps/desktop/src/main/remote/service.ts`, `source.ts`, `apps/desktop/src/main/index.ts` (`getDaemon`), `features/remote/EnrolledSelection.tsx`, `enrolledActions.ts`, `root.ts` `enrolled-http-sse` branch.
- Acceptance: SSH and tunnel environments unchanged; no reload on chat switch; Use This Mac and Unpair flows no longer depend on the enrolled window.

**S9. Integrated acceptance.** Owner, granted member, scoped member, non-member; two machines; revoke during use; worker restart; offline; local chats unchanged. Disposable worker, real Electron window, the chat path. Packaged build is a Stage 5 item.

## 10. Unresolved assumptions and gaps

- I did not run anything. The claims that the worker creates the worktree and that `chat_links` is the only mapping come from reading `worker/chats.ts`, `teamBase.ts` and `store.ts`; the daemon's `chat.create` workspace branch was not traced.
- I did not trace `apps/daemon/src/backend/workspace/commands.ts` beyond the guard, nor each route handler, nor `WorkspaceProvisioner` internals.
- Whether `BackendChat` exposes a worktree identity to clients is inferred: it does not. Chat-scoped reads therefore need the worker to resolve place, and the place identifier shape is undecided.
- The renderer seam size (about 74 importers of transport or root) was counted by grep, not by a dependency graph.
- Whether the agent run on a routed chat already requires machine use for each message is taken from the README and `backend.ts` comments, not from the send path.
- The Electron acceptance of the chat path has never run; `stage3-electron-acceptance.md` covers only the whole-window path.
- Concurrent changes (uncommitted Stage 2/3 work and `apps/desktop/src/main/backends/service.ts` activation) may move these lines. Reconcile with final reviews before S1.
- No decision was made here. The product decisions in section 8 are open and block S1 (decisions 2, 3) and S7 to S8.
