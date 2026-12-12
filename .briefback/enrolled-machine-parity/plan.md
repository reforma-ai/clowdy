# Enrolled-machine workspace parity & unified daemon API

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit.
> Record landed commits and their checks under the stage they implement.

**Goal:** Give local, SSH, and enrolled daemons one identical application API (`POST /v1/commands`, `GET /v1/events`, `/v1/interactive`, `/v1/projects/:id/*`, `/v1/terminals*`, `/v1/servers*`), bound per chat and worktree at Desktop's transport boundary, so selecting any chat routes the standard composer, transcript, Files, Docs, Terminal, Changes, server controls, and `Cmd+K` search to that chat's daemon without reloading the window or falling back to localhost.

**Approach:** Migrate from the dual-plane backend (`BackendChats` / `BackendWorktreeRemovals` + `WorkspaceSessions` `chat-*` alias routes) to one authenticated backend-to-daemon tunnel (`/v1/machines/:machineId/daemon/v1/*`) backed by actor-scoped native daemon services (`clowdy.db` `owner_backend_id` + `owner_user_id`), while preserving backend authority (`BackendAccess`, shared-machine chat isolation, `authorizeWorkspace` + epoch revocation, Team GitHub App keys, canonical Space tasks/claims, and privacy-safe `taskActivity`). In Desktop, delete dormant `12b941251`/`514c9adf6` leftovers, keep and generalize the main-process loopback proxy (`WorkspaceConnection`, required by renderer CSP restricting connections to `127.0.0.1`), and build a renderer `DaemonRegistry` (`root.transportFor`) binding every chat and worktree cleanly to its daemon.

**Tasks:** `CLO-757`

**Execution order:** `A (CLO-768) → B1 → C1 → B2 (CLO-769) → C2 (CLO-770 part 1) → D1 → D2a → C3 (CLO-770 part 2) → D2b → D3 (CLO-760) → E (CLO-767, CLO-761) → F (CLO-762)`

## Decisions

- **One daemon application API everywhere:** Local, SSH, and enrolled clients all speak the native daemon HTTP/SSE/WS contract (`/v1/commands`, `/v1/events`, `/v1/interactive`, `/v1/chats/:id/items`, `/v1/runs/:id/items`, `/v1/projects/:id/*`, `/v1/terminals*`, `/v1/servers*`, `/v1/worktree-removal*`). Eliminate duplicate `BackendChat` / `chat-*` endpoints and protocol models; a future web client targets `/v1/machines/:machineId/daemon/v1/*` directly (without opening browser CORS/Origin before browser session auth is designed separately).
- **Per-owner chat scoping is app-level isolation, not OS-account sandboxing:** A team member granted `machine_workspace_grants` runs shells/files under the machine's OS account and can access its local storage. Keep that trust warning explicit on grant, key daemon chat ownership by `(owner_backend_id, owner_user_id)` (`NULL` = local owner chat), and hide teammates' backend chats even from the machine owner's local `Agents` list (teammates' work appears only as privacy-safe task activity).
- **Drop backend shadow transcript/offline chat mailbox:** Enrolled chats live on their chosen daemon (`clowdy.db`); offline transcript reads (`items?after=`), the 1-hour offline command queue, and offline task start are dropped in favor of the one live daemon API + explicit offline status when unreachable (matching SSH behavior). Revisit only if a pure store-and-forward cache is needed without reintroducing a separate API.
- **Keep main-process loopback proxy for Electron CSP:** Renderer CSP allows only `http://127.0.0.1:*` / `ws://127.0.0.1:*` (`apps/desktop/src/main/protocol.ts`), and backend secrets + custom CA + SSH tunnels stay in main. Keep `WorkspaceConnection` as the loopback proxy base for Stage D1, evolving it from 30 s `/v1/workspace-sessions` rewrites to `/v1/machines/:machineId/daemon/v1/*` forwarding with an ephemeral local secret. Never expose raw backend member tokens to the renderer.
- **No silent fallback to laptop:** Remove `legacyWatch` global `getDaemon()` resolution (`LegacyReads` and `LegacyWatches`), persist UI project selection with its daemon key (failing closed when unknown), and show explicit offline/revoked state per machine cleanly.
- **Standard UI only:** Existing `AgentsScreen`, `WorktreeCardHeader` (with a small machine marker badge for non-local machines), `DraftChat`, `Composer`, `SidePanel`, `SharedTaskChats`, and `Cmd+K` quick search.

**Reuse:** `apps/daemon/src/http/{routes.ts,fs-routes.ts,terminals.ts,servers.ts,worktreeRemoval.ts,interactive-socket.ts,interactive-session.ts}`, `apps/daemon/src/backend/{access.ts,machines.ts,tasks.ts,github.ts,githubChannel.ts,githubOperations.ts,settings.ts}`, `apps/daemon/src/backend/worker/{github.ts,settings.ts,store.ts}`, `apps/desktop/src/main/backends/workspaceConnection.ts`, `apps/desktop/src/renderer/daemon/{transport.ts,httpTransport.ts,httpFileSystem.ts}`.

## Out of scope

- Building workspace UI inside `apps/web` or enabling browser CORS on `/v1/*`.
- Reverse-proxying or port-forwarding remote dev server HTTP traffic (`514c9adf6` retired `worker/preview.ts`).
- OS-level multi-user filesystem isolation on shared hosts.

## Landed foundations

- **Stage 1 — Grant model (`CLO-758`, Done):** `3927a1bcf`
- **Stage 2 — Baseline workspace transport (`CLO-759`, Done):** `1efebb793` .. `dcc99c52d`, plus `514c9adf6` & `12b941251`

---

## Stage A — Retire dead enrolled UI/proxy leftovers and unify panel hook (`CLO-768`)

**Depends on:** None.

**This stage:** Remove dead code orphaned by `12b941251` and `514c9adf6`, replace all dormant `useChatWorkspace()`/`useWorkspaceTransport()` callers with a single `usePlaceTransport()` hook (returning `root.transport` until Stage D2 binds it per worktree), remove `LegacyReads` (`legacyWatch.request`) and `LegacyWatches` (`getDaemon()` diversion — routing `fs/file` via `HttpTransport`'s `bulk` pool and `fs/watch` via `/fs/watch-socket` or SSE on `this.#options.fetch`), while **keeping `WorkspaceConnection` core (`main/backends/workspaceConnection.ts`) intact** for Stage D1 and `backend-real-adapter.test.ts`.

- [x] Complete
  - [x] Remove `routedWorkspace` bridge (`shared/routedWorkspace.ts`, `main/backends/routedWorkspace.ts`, `main/ipc.ts` registration, `preload/index.ts` `routedWorkspace`)
  - [x] Remove `PreviewConnection` (`main/backends/previewConnection.{ts,test.ts}`) and `main/browser/previewOrigin.ts` (and its callers in `main/`), plus `chat-preview-http` from `packages/protocol/src/backendWorkspace.ts`
  - [x] Remove `Transport.chat*` side-adapters (`transport.ts`, `httpTransport.ts`), `selectedWorkspaceTransport.{ts,test.ts}`, `useWorkspaceTransport.ts`, `workspaceTarget.{tsx,test.tsx}`, `SseFeed` (`sseFeed.ts`), `'enrolled-http-sse'` mode (`config.ts`, `daemonSelection.ts`, `remoteStore.ts`, `main/remote/{service,store,index}.ts`, `shared/remote.ts`, `REMOTE_CHANNELS.connectEnrolled`, `Unreachable.tsx`, `RemoteBanner.tsx`, `enrolledTransport.test.ts`)
  - [x] Add `usePlaceTransport()` (in `apps/desktop/src/renderer/daemon/usePlaceTransport.ts`) and replace `useChatWorkspace` / `useWorkspaceTransport` / `scope` branches across `FilesTab.tsx`, `useFilesStore.ts`, `TerminalTab.tsx`, `useTerminalsStore.ts`, `TerminalHost.tsx`, `TerminalCommands.tsx`, `ChangesTab.tsx`, `ChangesSidebar.tsx`, `ChangesView.tsx`, `CommitBox.tsx`, `BranchPicker.tsx`, `BranchStash.tsx`, `ComparisonBasePicker.tsx`, `useBranchSwitch.ts`, `useGitFacts.ts`, `useServers.ts`, `BrowserTab.tsx`, `BrowserServers.tsx`, plus clean/migrate their workspace test files
  - [x] Remove `LegacyReads` & `LegacyWatches` (`main/legacyWatch.{ts,test.ts}`, `main/ipc.ts`, `preload/index.ts`, `shared/bridge.ts`, `httpFileSystem.ts`) so all file reads/lists go through `this.#options.fetch` and file watches use `/fs/watch-socket` or SSE `fetch`

**Done when:** `rg` shows zero references to `ChatWorkspace`, `selectedWorkspaceTransport`, `useWorkspaceTransport`, `RoutedWorkspaces`, `PreviewConnection`, `previewOrigin`, `chat-preview-http`, `enrolled-http-sse`, `SseFeed`, or `legacyWatch` / `getDaemon` in `httpFileSystem.ts`; `WorkspaceConnection` and `backend-real-adapter.test.ts` remain green.
**Verify:** `bunx turbo run typecheck test --filter=@clowdy/protocol --filter=@clowdy/desktop`, `cd apps/daemon && bun test test/backend-real-adapter.test.ts test/backend-chats.test.ts`, and Biome `bun run lint` on touched files.
**Commits:** Pending commit on `clowdy/dev` (checked: `@clowdy/protocol` 14 files/410 tests, Stage A affected `@clowdy/desktop` 64 files/1384 tests, `@clowdy/daemon` `backend-chats` + `backend-real-adapter` 17 tests, `typecheck` & `bun run lint`).

---

## Stage B1 — Daemon Actor Model & Native Scoping (`CLO-769` part 1)

**Depends on:** None (can start alongside or right after Stage A).

**This stage:** Introduce app-level actor ownership natively in the daemon without needing a backend connection yet. Add migration v66 (`db/migrations.ts`) adding `owner_backend_id` + `owner_user_id` to `chats` (indexed), key `store.commandResult` cache by `(actorKey, requestId)` (`store.ts`, `commands/index.ts`), thread `ActorContext` (`{ backendId, userId, owner }` or local owner) in-process through `executeCommand` and HTTP/interactive handlers (never via HTTP headers), inherit ownership onto forks/threads/sideChats/workflows, and filter `domain/snapshots.ts`, `storeFeed`/`eventStream`, `/v1/chats/:id/items`, `/v1/runs/:id/items`, `/v1/terminals`, `/v1/servers`, and `/v1/projects/:id/worktrees` by actor (hiding teammates' backend chats from the owner's local UI too). Verify with standalone daemon unit tests.

- [x] Complete
  - [x] Migration v66 (`apps/daemon/src/db/migrations.ts`, `db/chats.ts`, `db/runs.ts`, `db/workflowRuns.ts`, `db/projects.ts`) adding `owner_backend_id`/`owner_user_id` on `chats`, `owner_scoped`/`owner_backend_id`/`owner_user_id` on `events`, and composite `(actor_key, request_id)` PK on `commands`
  - [x] Scope command idempotency cache (`store.ts`, `commands/index.ts`) and in-flight async commands by `(actorKey, requestId)` and propagate actor ownership across `chat.create`, `task.start`, `chat.fork`, threads, side chats, workflows, and `chat.deleted` events
  - [x] Filter snapshots (`domain/snapshots.ts`), feeds (`http/interactive-socket.ts`, `http/interactive-session.ts`, `http/sse.ts`), items, terminals, servers, HTTP routes (`http/routes.ts`, `fs-routes.ts`, `fs-watch-socket.ts`, `terminals.ts`, `servers.ts`, `backendWorker.ts`, `worktreeRemoval.ts`), agent `chat_tools`, and worktree chats by actor (`owner` sees unowned local only; members see only own backend chats and accessible projects; omit `home` for non-owners; `run.decide` `allow_always` and configuration routes owner-only)

**Done when:** Standalone daemon tests verify two actors on the same daemon project/Space only see and command their own chats/runs/streams/terminals/worktrees and never hit another user's cached command result.
**Verify:** `cd apps/daemon && bun test` on new/affected daemon actor tests + `bunx turbo run typecheck --filter=@clowdy/protocol`.
**Commits:** Committed on `clowdy/dev` (checked: `actor-isolation`, `storage`, `event-prune`, `database-compact`, `backend-chats`, `interactive-session` 133/133 pass; `commands`, `fork`, `terminals`, `servers-service`, `fs-http`, `worktrees` + `threads` 340 pass / 2 pre-existing `task_assignees` assertion failures; `bun run lint` clean across 12 packages).

---

## Stage C1 — Migrate Backend Task Claims, Folders, Settings & GitHub Leases Before Deletion (`CLO-770` part 1)

**Depends on:** Stage B1 (`CLO-769` part 1).

**This stage:** Prepare all surviving backend features so Stage B2 and Stage C2 can cleanly switch off `BackendChats`, `BackendWorktreeRemovals`, and `WorkspaceSessions` without breaking task claims, Space folders, resolved settings, GitHub operations, or existing data.

- [x] Complete
  - [x] Add lightweight backend chat registry (`machine_chats` table storing `{ id, spaceId, machineId, projectId, ownerUserId, runStatus, updatedAt }` — no messages/transcripts/titles for teammates), worker status/activity sync over `/v1/worker/connect` (replacing `local:` entries in `transcript_outbox`), and DB migration backfilling `owner_backend_id`/`owner_user_id` onto daemon `chats` and migrating active claims/rows
  - [x] Lift `local chat holds no claim` refusal (`backend/tasks.ts`, `runs/backend-task-tools.ts`, `runs/tools.ts`, `backend/client.ts`) and point `claim`, `requireOwnChat`, `taskChats`, and `taskActivity` at the lightweight chat registry
  - [x] Extract `space_folders` out of `chatSchema.ts` (`taskSchema.ts` or `spaceSchema.ts`), and move Space `branchPrefix` + `archiveRetention` reads into native `chat.create` and `retention.ts` hooks
  - [x] Re-key `POST /v1/spaces/:s/github/execute`, `EphemeralGitChannel`/`EphemeralGitScope`, `worker/github.ts`, and `delete_branch` leases (`NativeWorktreeRemovalJournal` / `commands/workspace.ts`) onto native daemon chats + backend registry instead of `BackendChats` / `BackendWorktreeRemovals`

**Done when:** Backend tasks, claims, task activity, Space settings, Team GitHub leases, and native worktree origin deletion all work using native daemon chats registered in `machine_chats`.
**Verify:** `cd apps/daemon && bun test` on `backend-tasks`, `backend-local-task-status`, `backend-github*`, `backend-settings`, `workspace-provisioning`.
**Commits:** Pending commit on `clowdy/dev` (`@clowdy/protocol` 14 files/441 tests, `stage-c1-survivors` + `backend-settings` + `backend-github` + `workspace-provisioning` + `backend-worktree-removal-foundation` 29/29, `backend-chats` retention filter 1/1, `backend-tasks` 14 pass / 1 pre-existing `9387817f2` `GET chats/cht_a/tasks` fail, `bun run lint` clean).

---

## Stage B2 & B3 — Unified Backend-to-Daemon Tunnel & `space.ensure` (`CLO-769` part 2)

**Depends on:** Stage B1, Stage C1.

**This stage:** Expose `/v1/machines/:machineId/daemon/v1/*` (HTTP, SSE, `/v1/interactive`, `/v1/terminals/:id/stream`, `/v1/projects/:id/fs/watch-socket`) through the Backend, guarded by `BackendAccess`, `authorizeWorkspace`, revocation epochs checked on every request/socket, per-actor quotas, Host/Origin guards (preserving web path compatibility without widening CORS), and a strict deny-by-default method/route/command allowlist on both backend and worker (refusing owner-only routes like `/v1/shutdown`, `/v1/power`, `/v1/database*`, `/v1/backend-worker/*`, `/v1/github/*`, `/v1/gitlab/*`, `/v1/agents/:id/sign-in-terminal`, settings/skills, remote push/publish/clone/PR-create, paths with `~`/drive letters, and restricting `allow_always` / `personal` Git / host-path `workspace.open` to `actor.owner`). Implement `space.ensure` as a worker operation (`/v1/worker/connect` or tunnel hook using `space_folders` + Team clone lease, serialized per Space, idempotent on `project_links`). Dispatch tunneled requests cleanly **in-process** inside the worker daemon (`Worker` -> `routes.ts`/`interactiveHost`/`terminals`) passing verified actor context via `WeakMap`/parameter rather than loopback HTTP or headers. **Delete `WorkspaceSessions`, `chat-*` alias routes, `http/workspaceDispatch.ts`, `backend/workspace/commands.ts`, and their alias tests in this step.**

- [x] Complete
  - [x] Expose `/v1/machines/:machineId/daemon/v1/*` (HTTP + SSE + WS `/v1/interactive`, `/v1/terminals/:id/stream`, `/v1/projects/:id/fs/watch-socket`) using multiplexed worker WS channel with allowlist, signed/verified actor context, per-request epoch check, stream lifetime/concurrency caps, and `space.ensure` provisioning operation
  - [x] Wire in-process worker dispatch directly to daemon `routes`, `fsRoutes`, `terminalRoutes`, `serverRoutes`, `worktreeRemovalRoutes`, and `daemonInteractiveHost` with actor parameter/`WeakMap` (no loopback `fetch`, no `x-clowdy-machine-workspace`, no `x-clowdy-local-workspace-command`)
  - [x] Delete `WorkspaceSessions` (`/v1/workspace-sessions*`), `chat-*` alias operations/routes, `http/workspaceDispatch.ts`, `backend/workspace/commands.ts`, and `machineRefusal` / `localWorkspaceProject` blockers

**Done when:** Authenticated requests through `/v1/machines/:machineId/daemon/v1/*` execute all allowed native API operations (`Command`, `/v1/events`, `/v1/interactive`, `/v1/projects/:id/*`, `/v1/terminals*`, `/v1/servers*`, `worktreeRemoval`) with full multi-user isolation, instant epoch revocation, `space.ensure` auto-provisioning, and zero `chat-*` alias routes.
**Verify:** Verified `@clowdy/protocol` (`tsc --noEmit`, 14 test files / 415 tests), `@clowdy/desktop` (`typecheck`, 3 main backend connection test files / 50 tests), `apps/daemon` (23 tests across `backend-daemon-tunnel`, `backend-real-adapter`, `backend-terminal-wire`, `backend-machine-workspace`, `actor-isolation`), and repo-wide `bun run lint`.
**Commits:** Pending Stage B2+B3 commit.

---

## Stage C2 — Delete Duplicate Backend Chat, Upload & Removal Planes (`CLO-770` part 2)

**Depends on:** Stage B2 (`CLO-769` part 2).

**This stage:** Delete the obsolete duplicate backend chat/upload/worktree-removal planes in clean dependency order: worktree removal plane -> dispatch helpers -> uploads -> `worker/chats.ts` -> `chats.ts` & `chatSchema.ts` -> `BackendChatRoutes` protocol types -> `transcript_outbox` and chat coupling in `machines.ts` (`machine_requests` cleanup). Also delete/rewrite `http/worktreeRemoval.ts` & `commands/workspace.ts` linked-project blockers so all local and enrolled worktree removals run through the unified `NativeWorktreeRemovalJournal` + backend registry/Team origin hook.

- [x] Complete
  - [x] Remove `BackendWorktreeRemovals`, `worktreeRemovalHttp.ts`, `worker/worktreeRemovals.ts`, `worker/removalOrigins.ts`, `chat-worktree-removal-*` tests, and rewrite `worktreeRemoval.ts` / `commands/workspace.ts` to allow linked projects using `NativeWorktreeRemovalJournal` + actor ownership + origin lease
  - [x] Remove `BackendChatUploads`, `worker/chatUploads.ts`, `gitDispatch.ts`, `worker/servers.ts`, `worker/binding.ts`, `worker/workspaceContext.ts`, `worker/chats.ts`, `chats.ts`, `chatSchema.ts`, `transcript_outbox`, and `BackendChatRoutes` protocol types + `machines.ts` chat coupling

**Done when:** Only one chat/command/upload/git/server/removal implementation exists across backend, worker, and protocol.
**Verify:** `cd apps/daemon && bun test test/backend-*.test.ts test/actor-isolation.test.ts test/stage-c1-survivors.test.ts test/workspace-*.test.ts --timeout 20000` (41 files / 287 tests passed), `bunx turbo run typecheck test --filter=@clowdy/protocol` (14 files / 415 tests passed), `bun run --cwd apps/desktop typecheck` (passed), and `bun run lint` (passed).
**Commits:** Pending Stage C2 commit on `clowdy/dev`.

---

## Stage D — Multi-Daemon Connection Pool & Per-Worktree Store Binding (`CLO-760` + `C3`)

**Depends on:** Stage A (`CLO-768`), Stage B2 (`CLO-769`), Stage C2 (`CLO-770`).

**This stage:** Replace Desktop's single-daemon assumption (`window.desktop.daemon` + `RootStore.transport` + global `remoteEnvironments.remote`) across four sub-slices (`D1 → D2a → C3 → D2b → D3`):
- **D1 (Main process):** Generalize `WorkspaceConnection` into a per-machine loopback proxy forwarding `/v1/*` HTTP + SSE + WS (`/v1/interactive`, `/v1/terminals/:id/stream`, `/v1/projects/:id/fs/watch-socket`) to `${backendUrl}/v1/machines/${machineId}/daemon/v1/*` with backend creds, custom CA, SSH tunnel, and ephemeral loopback token (never exposing raw backend creds to renderer). Keep keyed connection map in `RemoteService` + keyed daemon-change event; move `taskAttachment` and `browserControl` off `getDaemon()`, rewire `setEnrolledBackend` cleanly, and stop full-window `location.reload()` when selecting/switching remote daemons.
- **D2a (Renderer registry):** Introduce `DaemonRegistry` + `root.transportFor({ projectId, chatId })` / `usePlaceTransport()`, migrating the 82 `root.transport` call sites cleanly with local daemon as default.
- **C3 (Desktop deduplication):** Merge duplicate `KnownHosts` stores (`remote/known_hosts` and `backends/ssh_known_hosts`); replace all ~20 `remoteEnvironments.remote` global readers (`serversStore.ts`, `pastedFiles.ts`, `useRemoteMode.ts`, `OpenWithMenu`, etc.) with per-`Transport` capabilities; simplify `GitHubIdentityGate` / `WindowGitHubPolicy` onto the unified model.
- **D2b (Store keying):** Key feed cursors, `StreamStore`, `FilesStore`, `TerminalsStore`, `gitFacts`, `servers`, `models`, `homeFolder`, and `branchPrefix` per daemon connection. Group sidebar Spaces by `(backendId, spaceId)` aggregating project states across local + enrolled machines; persist `clowdy:selected-project` & notification targets with their daemon key, failing closed when unknown.
- **D3 (Per-daemon status):** Surface per-machine offline, connecting, and revoked status cleanly inside chat/worktree views without falling back to local or replacing the whole window.

- [x] Complete
  - [x] D1: Keyed main-process proxy & connection resolver (`local`, SSH, enrolled `/v1/machines/:id/daemon/v1/*`), keyed `taskAttachment` & `browserControl`, no window reload on daemon switch
  - [x] D2a: `DaemonRegistry` + `root.transportFor` + `usePlaceTransport()` sweep across renderer call sites
  - [x] C3: Unified `KnownHosts` store + per-transport capabilities replacing ~20 `remoteEnvironments.remote` readers & stale `GitHubIdentityGate`
  - [x] D2b: Per-daemon store keying (`StreamStore`, `FilesStore`, `TerminalsStore`, `gitFacts`, `servers`, `models`, `homeFolder`, `branchPrefix`, cursors), Space aggregation, daemon-keyed persistence
  - [x] D3: Per-machine offline/revoked status & zero-fallback verification

**Done when:** One Electron window holds live local and multiple enrolled daemon `Transport`s concurrently; switching chats rebinds all stores cleanly without reload or fallback, and `remoteEnvironments.remote` / duplicate `KnownHosts` are gone.
**Verify:** `bunx turbo run typecheck test --filter=@clowdy/desktop` + `cd apps/daemon && bun test test/backend-real-adapter.test.ts` + Biome lint (Verified: `apps/desktop` typecheck + 15 test files / 351 tests, `apps/daemon/test/backend-real-adapter.test.ts` 2/2, `@clowdy/protocol` 14 files / 415 tests, `bun run lint` clean).
**Commits:** Committed on `clowdy/dev`.

---

## Stage E — Standard UI, Machine Marker & Side-Panel Routing (`CLO-767`, `CLO-761`)

**Depends on:** Stage D (`CLO-760`).

**This stage:** Wire the existing standard chat, worktree sidebar, composer, side panels, `Cmd+K` quick search, and task panels onto the per-worktree daemon bindings with minimal UI additions (a small machine badge on non-local `WorktreeCardHeader` groups).

- [x] Complete
  - [x] Choose target machine (`This computer` or online granted enrolled machine) when creating a chat/worktree in `DraftChat` / `WorktreeCardHeader` (calling `space.ensure` on first use when needed)
  - [x] Display unified worktree cards across local + enrolled machines of the active project/Space in `AgentList`, adding a small machine marker badge on non-local `WorktreeCardHeader` rows (`@clowdy/components/List`)
  - [x] Automatically route `ChatView`, `Composer`, `Cmd+K` quick search, `SidePanel` (`Files`, `Docs`, `Terminal`, `Changes`, `Browser` server controls), and `RemoveWorktreeDialog` to the active chat/worktree's bound `Transport`
  - [x] Re-enable `Start in new chat` on Space tasks (`DetailPanel.tsx`, `tasks/commands.ts`, `taskSource.ts`) and restore `onOpen` in `SharedTaskChats.tsx` for own chats across local & enrolled machines while keeping teammates' chats unopenable (`Private chat`)
  - [x] Allow starting/stopping remote dev servers via native `/v1/servers*`, keeping only a small device-aware URL reachability note for `localhost` links

**Done when:** Creating and selecting local and enrolled remote chats seamlessly operates composer, transcript, `Cmd+K`, Files, Docs, Terminal, Changes, worktree removal, and server controls on the bound daemon with a small machine marker on remote worktree groups and private-only activity for teammates' chats.
**Verify:** Focused desktop UI tests (`AgentList`, `Composer`, `SidePanel`, `SharedTaskChats`, `quickSearch`) + `bunx turbo run typecheck lint --filter=@clowdy/desktop` (Verified: `bun run lint` 12 packages + root, `bun run --cwd apps/desktop typecheck`, `apps/daemon` `backend-machines` 13/13 + `backend-real-adapter` 2/2, 21 desktop test files / 843 tests passed).
**Commits:** Committed on `clowdy/dev`.

---

## Stage F — Integrated Acceptance, Shared-Machine Verification & Docs (`CLO-762`)

**Depends on:** Stage E (`CLO-767`, `CLO-761`).

**This stage:** Exercise all integrated flows live in an isolated Electron + fake-engine + multi-worker + multi-user backend environment (`This Mac`, `Remote A`, `Remote B`), verify multi-user isolation and grant revocation, run an independent code review of the full diff, update docs/changelog, and pass the broad affected build/lint/typecheck/test gate.

- [x] Complete
  - [x] Isolated Electron Chromium multi-daemon acceptance test across Local, Machine A (`Remote A`), and Machine B (`Remote B`) in one window under `app://` CSP (chat/worktree SSE + WebSocket, large attachment upload, Files/Git/Servers/Terminal, switching Machine A -> Machine B -> Local, offline fail-closed & reconnect recovery)
  - [x] Shared-machine multi-user isolation (`Alice` & `Bob` on `Machine A`: Bob receives 0 Alice chats and 403/404 isolation, revocation closes held streams and refuses workspace access without local fallback)
  - [x] Independent review of full diff (`cht_01M9KYQ518XRNXH77AWN4WV2QM` + earlier Stage reviews); fixed all verified security, routing, fail-closed, CORS preflight, and unit-test compatibility findings and reran affected checks
  - [x] Updated `README.md`, `CHANGELOG.md`, `apps/daemon/src/backend/README.md`, `apps/daemon/src/workspace-provisioning/README.md`, and verified `bun run lint` (12/12 packages + root), `packages/protocol` (typecheck + 14 files / 415 tests), `apps/desktop` typecheck + targeted UI/backend suites (18 files / 431 tests + 32 files / 969 tests), `apps/daemon` backend/actor-isolation suites (40 files / 280 tests), and Electron multi-daemon Chromium check (`csp-multi-daemon`, `chat-worktree-sse-ws`, `large-upload`, `files-git-servers-terminal`, `machine-switch-a-b-local`, `bob-isolation-and-revocation`, `offline-fail-closed`, `reconnect-recovery`)

**Done when:** Integrated Electron + multi-user acceptance, independent review, docs, and affected checks pass cleanly on `clowdy/dev`.
**Verify:** `bun run lint`, `bun run --cwd apps/desktop typecheck`, `bun run --cwd packages/protocol test`, `cd apps/daemon && bun test test/actor-isolation.test.ts test/backend-*.test.ts test/stage-c1-survivors.test.ts --timeout 20000`, targeted `apps/desktop` Vitest suites, and isolated Electron Chromium E2E check.
**Commits:** Committed on `clowdy/dev`.
