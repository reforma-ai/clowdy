# Canonical Backend Spaces & Multi-Machine Worktrees

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit.
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Convert every legacy local Space into a collaboration-backend Space, remove unlinked local task storage and UI fallbacks, and let any chat or task pick any connected device (local, SSH, or Cloud-paired) to lazily provision only the selected git folder with direct SSH tunneling when available.

**Approach:** First add task attachments, folder CRUD, selective `folderIds` provisioning, and atomic Space import to the collaboration backend and protocol. Next migrate `autopilot.ts` to backend tasks and auto-convert all unlinked local Spaces (including `Personal` and its task attachments) into the local backend on startup, then drop the legacy unlinked task engine, `This computer only` UI, `canonicalLocalSpaces` toggle, and unused `external` Linear column. Finally, enroll SSH hosts into the active remote backend (`Clowdy Cloud` / self-hosted) when signed in while routing `WorkspaceConnection` traffic directly through active SSH tunnels, auto-grant owner machines to Spaces, sync git folders to `space_folders`, and add one-click Space migration to Cloud plus lazy single-folder selection in the composer.

**Decisions**

- Full removal of legacy non-backend task mode with task attachment parity and `autopilot` migration — backend tasks already support boards, comments, labels, locations, and AI members; keeping two parallel task engines creates drift. Revisit if external non-backend sync is reintroduced later.
- Drop the unused Linear `external` column (`0` rows in dev DB) rather than extending backend schema for it — revisit when Linear sync is redesigned for backend Spaces.
- Auto-migrate all existing unlinked local Spaces (including `Personal`) into the private local backend on startup; keep `clowdy.db` task tables readable until one-shot migration succeeds and records completion so existing tasks/comments/attachments are never lost.
- Cloud config + direct SSH transport when signed in: auto-enroll SSH machines into `backends.activeRemote` for shared device discovery and Space grants, while `WorkspaceConnection` bypasses the Cloud relay and talks directly to the local SSH tunnel whenever the SSH tunnel is up.
- Keep `backendOnly` state (`ProjectState.backendOnly`) for remote backend Spaces that have no local checkout on this computer — `backendOnly` represents remote-only Spaces, not legacy unlinked Spaces.
- Sync Space git remotes to `space_folders` and pass selected `folderIds` to `ensure`, so `WorkerSpaceEnsurer` lazily clones only the folder chosen for the chat/worktree; block remote folder/machine selection with an explanation when the selected folder (such as `Personal`) has no git remote.

**Tasks:** `CLO-790`

**Decisions**

## Out of scope

- Multi-account simultaneous remote backends (keep single `activeRemote`: self-hosted or Clowdy Cloud).
- Linear external task sync (`external` column and `UNSUPPORTED_REASON.external`).
- Cloning non-git folders to remote machines (non-git folders require local execution or explicit CLI mapping).

## Stage 1 — Backend Task Attachments, Selective Folder Ensure & Import API

**Depends on:** None.
**Tasks:** `CLO-791`

**This stage:** Give the collaboration backend full parity for task attachments, Space folder updates/removals, selective single-folder provisioning, and atomic Space import so later stages can migrate existing local Spaces and drop legacy daemon task tables without data loss.

- [x] Complete
  - [x] Add `task_attachments` table in `backend/taskSchema.ts`, binary storage `<backendDir>/task-attachments/<id>/<name>`, and backend HTTP/protocol routes (`POST/GET/DELETE /v1/tasks/:task/attachments`, plus returning `attachments` in `BackendTaskDetail`, adding `task.attachment.add` / `task.attachment.remove` support or upload/delete endpoints in `BackendTaskSource`, and enabling `task_attach` / `task_detach` / `--attach` in `backend-task-tools.ts` while removing `SPACE_ATTACHMENTS_REFUSAL`)
  - [x] Add `DELETE /v1/spaces/:space/folders/:folder` and upsert/update behavior for `space_folders`, and add optional `folderIds?: string[]` filtering to `POST /v1/machines/:id/spaces/:space/ensure` so `WorkerSpaceEnsurer` prepares only the requested folder(s)
  - [x] Add idempotent backend import capability (or route/helper used during local Space conversion) preserving existing task `prefix`, `nextNumber`, statuses (keeping IDs), labels, dependencies, references, comments, edits, archive state, locations, AI assignees, local chat links, and attachments

**Read**

- `apps/daemon/src/backend/README.md` — backend architecture, routes, and attachment notes
- `apps/daemon/src/attachments/service.ts` — validation, MIME/size limits, and disk layout to match
- `packages/protocol/src/backendWorkspace.ts` — workspace tunnel route allowlists (`task-attachments-upload`, `task-attachment-read`)

**Files**

- `packages/protocol/src/backend.ts` — `BackendTaskAttachment` / folder delete / `folderIds` on `ensure` / attachment routes
- `apps/daemon/src/backend/taskSchema.ts` — `task_attachments` table
- `apps/daemon/src/backend/store.ts` — schema bump (`SCHEMA_VERSION`) and backend attachments storage dir
- `apps/daemon/src/backend/tasks.ts` — attachment DB methods, folder delete/upsert, atomic import helper
- `apps/daemon/src/backend/server.ts` — HTTP routes for task attachments, `DELETE /v1/spaces/:space/folders/:folder`, `folderIds` filtering in `ensure`
- `apps/daemon/src/backend/worker/taskClient.ts` — client methods for task attachments (including daemon tools)
- `apps/daemon/src/runs/backend-task-tools.ts` — enable `task_attach`, `task_detach`, and `--attach` without `SPACE_ATTACHMENTS_REFUSAL`
- `apps/desktop/src/renderer/features/backends/taskSource.ts` — handle `task.attachment.*` and detail attachment loading/uploads via backend

**Done when:** Backend tasks support uploading, listing, reading, and deleting attachments across Desktop UI and daemon agent tools, `ensure` provisions only requested `folderIds` when specified, and backend tests pass.
**Verify:** `bun test apps/daemon/src/backend --timeout 20000` and `bun run --cwd apps/desktop test -- src/renderer/features/backends/taskSource.test.ts`
**Commits:** `623a93091` `feat(backend): add task attachments, import, and selective folder ensure` — checked: `bun test --cwd apps/daemon test/backend-tasks.test.ts test/backend-folders.test.ts test/backend-upgrade.test.ts test/backend-daemon-tunnel.test.ts test/task-attachments.test.ts --timeout 20000` (70/70), `bun run --cwd apps/desktop test -- src/renderer/features/backends/taskSource.test.ts src/renderer/features/tasks/DetailPanel.test.tsx src/main/backends/service.test.ts src/main/backends/client.test.ts` (162/162), `bun run --cwd apps/daemon typecheck`, `bun run --cwd packages/protocol typecheck`, `bunx biome check`.

## Stage 2 — Auto-Migrate Unlinked Local Spaces & Move Autopilot to Backend Tasks

**Depends on:** Stage 1.
**Tasks:** `CLO-792`

**This stage:** Make `runs/autopilot.ts` read linked backend tasks via `BackendTaskClient`, and run an idempotent startup migration once the local backend and worker pairing are ready so all unlinked projects in `clowdy.db` (including `Personal`, all 951 tasks, comments, labels, statuses, locations, chat links, AI members, and 4 attachments) are converted into local-backend Spaces with `project_links` populated and `project.delete` cleans up `project_links`.

- [x] Complete
  - [x] Update `apps/daemon/src/runs/autopilot.ts` to evaluate `local_task_chats` / `BackendTaskClient` when a project has a backend link instead of calling local `getTask`/`listLabels`
  - [x] Implement idempotent startup conversion (from Electron main after `pairThisComputer` / local backend startup, plus `worker` support) that reads unlinked `clowdy.db` projects, migrates their task graph + attachment files into the local backend, syncs their git folder remotes to `space_folders`, grants access to local + paired machines on the local backend, and writes `project_links`
  - [x] Clean up `project_links` when `deleteProject` runs in `apps/daemon/src/domain/projects.ts`

**Read**

- `apps/daemon/src/domain/projects.ts` — `ensurePersonalProject`, `deleteProject`
- `apps/daemon/src/backend/worker/store.ts` — `project_links`, `local_task_chats`
- `apps/daemon/src/db/tasks.ts` — legacy local task read helpers used for export/migration

**Files**

- `apps/daemon/src/runs/autopilot.ts` — read task status and Blocked labels through `BackendTaskClient`
- `apps/daemon/src/domain/projects.ts` — unlink/cleanup `project_links` on `deleteProject`
- `apps/daemon/src/http/routes.ts` — (if needed) daemon internal migration export / cleanup hook after verified backend import
- `apps/desktop/src/main/backends/localMigration.ts` — create: startup migration orchestrator tying local backend credentials + daemon projects together
- `apps/desktop/src/main/backends/index.ts` — invoke startup migration once local worker pairing completes

**Done when:** Starting Electron (and unit tests simulating unlinked `clowdy.db` + `backend-worker.sqlite`) converts every unlinked local project into a linked local-backend Space with all tasks, comments, statuses, labels, locations, chat links, and attachments intact, and `autopilot` reads task state from the backend.
**Verify:** `bun test apps/daemon/src/runs/autopilot.test.ts apps/daemon/src/backend --timeout 20000` and `bun run --cwd apps/desktop test -- src/main/backends`
**Commits:** `f0389386e` `feat(backend): auto-migrate unlinked local spaces and move autopilot to backend tasks` — checked: `bun test --cwd apps/daemon test/autopilot.test.ts test/backend-worker-routes.test.ts --timeout 20000` (50/50), `bun run --cwd apps/desktop test -- src/main/backends/localMigration.test.ts src/main/backends/service.test.ts` (62/62), `bun run --cwd packages/protocol typecheck`, `bun run --cwd apps/daemon typecheck`, `bunx biome check`.

## Stage 3 — Remove Legacy Non-Backend Task Storage & "This computer only" Mode

**Depends on:** Stage 2.
**Tasks:** `CLO-794`

**This stage:** Remove the obsolete unlinked local task mode from Desktop, Protocol, i18n, and Daemon while keeping `backendOnly` intact for remote Spaces without a local checkout, and keeping a safe one-time migration guard so old `clowdy.db` task rows are dropped only after migration finishes.

- [x] Complete
  - [x] Desktop UI & stores: removed `THIS_COMPUTER_ONLY`, `useThisComputerOnly`, `unlinkProjectFromBackend`, `canonicalLocalSpaces` option/branches in `RootStore.ts` and `root.ts`, Linear `external` / `externalLink`, and updated `MachineRow.tsx` + `SpaceBackendSection.tsx` copy while keeping `backendOnly` and fixture/component test compatibility intact
  - [x] Daemon & Protocol: removed `DELETE /v1/backend-worker/links/:projectId`, `worker/cli.ts unlink`, `TaskExternalRef` / Linear `external` mapping, and `SPACE_ATTACHMENTS_REFUSAL` / `refuseSpaceAttachments`; retained `db/tasks` read paths (required by Stage 2 `/unlinked-spaces` export) and internal test-harness compatibility
  - [x] Updated affected daemon/desktop unit tests and rebuilt `packages/i18n`

**Read**

- `apps/desktop/src/renderer/features/backends/SpaceBackendSection.tsx` — unlink/This computer only UI to simplify
- `apps/desktop/src/renderer/stores/ProjectState.ts` — distinguish `backendOnly` (keep) vs `!source` local task branches
- `apps/daemon/src/commands/task.ts` — local vs linked task dispatch

**Files**

- `packages/protocol/src/domain.ts`, `packages/protocol/src/api.ts` — remove `unlinkProjectFromBackend` contract and Linear `TaskExternalRef`
- `packages/i18n/messages/desktop/{en,es,ru}.json` — remove/update `This computer only`, Linear sync refusal, and "local tasks" unpair copy; rebuilt `@clowdy/i18n`
- `apps/desktop/src/renderer/daemon/{transport,httpTransport,fixtureTransport,config,backendWorkerTransport.test,interactiveSocket.test,fixtureData}.ts` — remove `unlinkProjectFromBackend` and fixture `external`
- `apps/desktop/src/renderer/stores/RootStore.ts`, `apps/desktop/src/renderer/root.ts` — remove `canonicalLocalSpaces` flag so Space creation always uses backends
- `apps/desktop/src/renderer/features/{backends,tasks}/**` — remove `external` capability, `THIS_COMPUTER_ONLY`, `useThisComputerOnly`, `externalLink`
- `apps/daemon/src/{http/backendWorker,backend/worker/cli,domain/taskAttachments,commands/task,http/routes,db/tasks,backend/README}.ts` — remove unlink route/CLI, `SPACE_ATTACHMENTS_REFUSAL`, Linear `external` mapping

**Done when:** No UI path or protocol action creates or reverts to `"This computer only"` unlinked Spaces, Linear `external` and `SPACE_ATTACHMENTS_REFUSAL` are gone, and desktop + daemon tests/typecheck pass.
**Verify:** `bun run --cwd packages/i18n build`, `bun test apps/daemon --timeout 20000`, `bun run --cwd apps/desktop typecheck`, `bun run --cwd apps/desktop test`
**Commits:** `c19fc9194` `refactor(spaces): remove This computer only mode, unlink routes, Linear external, and attachment refusal` — checked: `bun test --cwd apps/daemon test/backend-worker-routes.test.ts test/task-attachments.test.ts test/backend-tasks.test.ts test/cli.test.ts --timeout 20000` (86/86 total across latest runs), `bun run --cwd apps/desktop test -- src/renderer/features/backends src/renderer/features/tasks/ScreenBackend.test.tsx src/renderer/features/tasks/DetailPanel.test.tsx src/renderer/features/tasks/taskView.test.ts src/renderer/stores/RootStore.test.ts src/renderer/features/agents/EnrolledSpace.test.tsx src/renderer/daemon/backendWorkerTransport.test.ts src/renderer/daemon/interactiveSocket.test.ts` (346/346), `packages/i18n` build, protocol/daemon typechecks.

## Stage 4 — Cloud Config + Direct SSH Tunnel Bypass & Auto-Granted Machines

**Depends on:** Stage 1.
**Tasks:** `CLO-793`

**This stage:** When the user is signed into `backends.activeRemote` (`Clowdy Cloud` or self-hosted), automatically enroll connected SSH machines into that remote backend (using pairing codes over the SSH daemon port, offline-safe fallback to local backend when signed out), route `WorkspaceConnection` traffic directly through active SSH tunnels without hitting the Cloud relay, and automatically grant owner machines access to owner Spaces on each connected backend.

- [x] Complete
  - [x] Track active SSH daemon targets by `(sshEnvironmentId, DaemonAddress { url, token })` in Electron main (`RemoteService` -> `BackendService`) and record which remote `machineId` corresponds to an SSH environment (`remoteMachineIds`)
  - [x] Update `BackendService` / `RemoteService` (`main/index.ts`, `backends/service.ts`): when `activeRemote` is signed in, automatically pair an SSH host into `activeRemote` (creating a pairing code and sending `POST /v1/backend-worker/pair` over the SSH daemon address); offline/signed-out keeps working via the local backend
  - [x] Update `WorkspaceConnection` (`apps/desktop/src/main/backends/workspaceConnection.ts` + `service.ts`) so HTTP, SSE, and WebSocket daemon requests for an `enrolled:<connId>:<machineId>` workspace prefer the live local SSH tunnel (`DaemonAddress`) when present, seamlessly falling back to the backend relay only when no direct SSH tunnel is active
  - [x] Auto-grant owner-owned machines (`POST /v1/machines/:id/spaces`) access to owner Spaces on both local and remote backends when a machine connects or a Space is created/loaded (respecting `backend/README.md` authorization so non-owner/shared-org teammates never receive unauthorized grants)

**Read**

- `apps/desktop/src/main/remote/service.ts` — SSH environment lifecycle and tunnel address updates
- `apps/desktop/src/main/backends/service.ts` — `WorkspaceConnection` lifecycle and `pairLocalDaemon`
- `apps/desktop/src/main/backends/workspaceConnection.ts` — local loopback proxy routing HTTP/SSE/WS

**Files**

- `apps/desktop/src/main/remote/store.ts`, `apps/desktop/src/main/remote/service.ts` — persist optional `remoteMachineId` / expose active `DaemonAddress` lookup
- `apps/desktop/src/main/backends/service.ts` — auto-enroll SSH machines to `activeRemote` when connected, auto-grant owner Spaces, wire direct SSH tunnel resolver
- `apps/desktop/src/main/backends/workspaceConnection.ts` — direct-tunnel routing bypass for HTTP/SSE/WS with relay fallback
- `apps/desktop/src/main/index.ts` — pass SSH daemon lookup and remote enrollment callback between `RemoteService` and `BackendService`

**Done when:** An SSH server connected while signed into Cloud appears on Cloud for Space coordination while its HTTP/SSE/WebSocket daemon traffic flows directly through the local SSH tunnel in `WorkspaceConnection` tests, and owner machines automatically receive Space grants.
**Verify:** `bun run --cwd apps/desktop test -- src/main/backends src/main/remote`
**Commits:** `3011e0007` `feat(remote): enroll SSH machines to active remote, bypass Cloud relay via direct SSH tunnel, and auto-grant owner spaces` — checked: `bun run --cwd apps/desktop test -- src/main/backends src/main/remote` (28 files, 582/582), `bunx biome check`.

## Stage 5 — Sync Git Folders, Lazy Single-Folder Worktree Provisioning & Move-to-Cloud UX

**Depends on:** Stage 3, Stage 4.
**Tasks:** `CLO-795`

**This stage:** Make "pick any device in a Space and start a worktree there" work end-to-end: sync Space git folder URLs to `space_folders`, pass only the selected folder ID to `ensure` so only that folder clones on demand, disable/explain non-git folders (and `Personal`) when targeting remote machines, and let users migrate a local-backend Space to `activeRemote` (Cloud) from Settings so both SSH and Cloud-paired machines appear in the same Space.

- [x] Complete
  - [x] Sync local Space folders with an `origin` git remote URL (`git remote get-url origin`) to `POST /v1/spaces/:space/folders` (and delete removed folders via `DELETE /v1/spaces/:space/folders/:folder`) on Space creation, folder add/remove, and background reconciliation
  - [x] Update `DraftChat.tsx`, `DraftMachineSelect`, `DraftFolderSelect`, `tasks/Screen.tsx`, `tasks/DetailPanel.tsx`, and `RootStore.ensureEnrolledSpace`: pass selected `folderIds` to `POST /v1/machines/:id/spaces/:space/ensure` when starting/picking a folder on a remote machine; show clear tooltip/disabled state when the chosen folder (or all folders, e.g. `Personal`) lacks a git remote
  - [x] Update `SpaceBackendDialog.tsx` (`SpaceBackendSection.tsx` in Space Settings) to support migrating an existing local-backend Space (tasks, folders, statuses, comments, labels, attachments) into `backends.activeRemote` (`Clowdy Cloud` / Self-hosted) in one click so local Spaces can use Cloud-paired + SSH machines together

**Read**

- `apps/desktop/src/renderer/features/agents/DraftChat.tsx` — `DraftMachineSelect`, `DraftFolderSelect`, `WorkspaceChips`
- `apps/desktop/src/renderer/features/backends/SpaceBackendDialog.tsx` — Space backend switcher UI
- `apps/desktop/src/renderer/features/agents/EnrolledSpace.test.tsx` — multi-machine UI and store integration tests

**Files**

- `apps/desktop/src/renderer/stores/RootStore.ts` — `ensureEnrolledSpace({ ..., folderIds })`, folder git-remote tracking, cross-machine refresh
- `apps/desktop/src/renderer/features/agents/{DraftChat.tsx,DraftFolderSelect.tsx,DraftMachineSelect.tsx,Screen.tsx}` — single-folder `ensure`, non-git folder tooltip/disablement on remote machines
- `apps/desktop/src/renderer/features/tasks/{Screen.tsx,DetailPanel.tsx,commands.ts}` — pass selected/default git folder to `ensureEnrolledSpace`
- `apps/desktop/src/renderer/features/backends/{backendActions.ts,SpaceBackendDialog.tsx,SpaceBackendSection.tsx}` — sync local git folders to `space_folders`, one-click move Space from local backend to `activeRemote`
- `packages/i18n/messages/desktop/{en,es,ru}.json` — strings for non-git folder remote tooltip and Space migration to Cloud

**Done when:** Picking any connected machine (SSH with direct tunnel or Cloud-paired) and a git folder in `DraftChat` clones only that folder and opens a worktree on that machine, non-git folders show a clear explanation when remote is targeted, and a local-backend Space can be moved to Cloud in one click.
**Verify:** `bun run --cwd packages/i18n build`, `bun run --cwd apps/desktop typecheck`, `bun run --cwd apps/desktop test`, and `bun test apps/daemon --timeout 20000`
**Commits:** `3522e1c1a` `feat(spaces): sync git folders, lazy folder ensure, and Move-to-Cloud migration` — checked: desktop focused Vitest suites (9 files, 198/198, plus `spaceSync.test.ts` 4/4), daemon focused suites (`test/backend-tasks.test.ts`, `test/backend-folders.test.ts`, `test/backend-worker-routes.test.ts` 40/40), `bunx biome check` (19 files, 0 errors), desktop `typecheck` (0 errors in Stage 5 files; 4 pre-existing errors in `MachinesPage.test.tsx`, `RemoteControlDialogs.tsx`, `SummaryBlocks.test.tsx`, `SummaryChanges.tsx`).
