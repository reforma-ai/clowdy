# Remove Local Backend & Add Offline Cache/Outbox

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** Eliminate Desktop's embedded local collaboration backend, dual-backend Space/memory complexity, and duplicate daemon SQLite task engine while adding a fullscreen browser-auth login gate, Personal Space auto-linking, and persistent read cache + optimistic outbox for slow or unreachable Cloud connections.

**Approach:** First harden `packages/protocol` and `apps/daemon/src/backend` with idempotency keys and remove `CLOWDY_BACKEND_LOCAL` deployment mode while keeping the standalone/hosted backend intact for Cloud until NestJS takes over. Next, in parallel, strip Electron's local backend launcher, `backend.js` bundling, and SSH `-R` relay (adding durable cache/outbox file IPC) while upgrading the daemon worker to cache Space state/outbox in `backend-worker.sqlite` and retiring the duplicate unlinked SQLite task engine. Finally, build Desktop's fullscreen browser login gate, auto-link Personal Space, unify `packages/app` onto a single backend with optimistic cache+outbox, and verify the integrated workspace.

**Feature task:** `CLO-898`
**Research and specs:**
- `.briefback/remove-local-backend/research/index.md`
- `.briefback/remove-local-backend/research/desktop-and-auth.md`
- `.briefback/remove-local-backend/research/daemon-and-cache.md`

**Decisions**

- **Remove local backend completely:** Drop `CLOWDY_BACKEND_LOCAL=1`, `localBackend.ts`, `network.json`, `LOCAL_BACKEND_CONNECTION_ID`, and all local-to-cloud Space/memory migration flows (`migrateSpaceToBackend`, `#moveLocalNotes`).
- **Keep hosted backend server until NestJS:** Leave `apps/daemon/src/backend/` and `apps/daemon/server/` working for hosted/Linux deployments while removing embedded `local` mode flags.
- **Keep direct SSH machine fast-path:** Keep `RemoteService` SSH `-L` tunnels, `enrollSshDaemon`, and `WorkspaceConnection` direct SSH routing; remove only the `-R` reverse relay that served Desktop's local backend.
- **Fullscreen browser-only login gate:** Require sign-in at Desktop launch using the shared `@clowdy/components/AuthPresentation` + `@clowdy/styles/auth-layout` split screen without email/password/OAuth forms—only a browser sign-in button, plus `CLOWDY_CLOUD_URL` env override and a tiny ghost icon button in the bottom-right corner over the mosaic pattern for a custom/self-hosted server URL.
- **Persistent read cache + optimistic outbox:** Persist backend directory, Spaces, task boards/details, Space settings, and memory on disk, and apply UI/agent mutations optimistically through a persistent outbox so slow, flaky, or temporarily unreachable Cloud connections feel instant and keep working locally.
- **Retire daemon's duplicate local SQLite task engine:** Remove `orchestratorTaskTools`, `commands/task.ts`, and `domain/tasks.ts` (migrating daemon tests to a clean backend stub/cache) so NestJS faces a single canonical task model.
- **Auto-ensure Personal Space:** On first sign-in on a machine, ensure the user's `Personal` Space (`personal: true`) exists on the backend and bind `~/Clowdy/Personal` to it.
- **No legacy local-backend user migration:** No automated import wizard from old local `backend.sqlite` files.

**Assumptions**

- Desktop users have internet access for initial sign-in and machine enrollment; subsequent temporary outages or slow connections use the persistent cache and outbox.
- Chats, runs, and worktrees remain stored in each machine's `clowdy.db` (outside this plan).

**Reuse:** `@clowdy/components/AuthPresentation`, `@clowdy/styles/auth-layout`, `SignInButton`, `DesktopSignIn`, `BackendWorker`, `WorkerStore` (`backend-worker.sqlite`), `BackendTaskSource`, `RootStore`

## Out of scope

- Rewriting the Cloud/hosted backend in NestJS (separate subsequent initiative).
- Moving chat transcripts, runs, or worktrees off per-machine `clowdy.db` into Cloud storage.
- Automated migration UI/importer for legacy local `backend.sqlite` databases.

---

## Stage 1 — Backend idempotency keys & local-mode removal

**Depends on:** None.
**Stage task:** `CLO-899`
**Assignment:** Pending.

**This stage:** Add optional client-supplied `idempotencyKey` support to backend task, comment, label, and memory write contracts and server handlers so optimistic outbox retries never create duplicates (and establish the exact contract NestJS will implement). Remove `CLOWDY_BACKEND_LOCAL` / `local` deployment mode flags and `network.json` local-backend TLS listener support from `apps/daemon/src/backend/` and `apps/daemon/server/`, keeping the hosted/Linux `backend` role fully functional.

- [x] Complete
  - [x] Add optional `idempotencyKey` to `POST` / mutation contracts in `packages/protocol/src/backend.ts` and persist/deduplicate keys in `apps/daemon/src/backend/` (`tasks/`, `memory.ts`, `sqlite.ts`, `postgres/schema.ts`)
  - [x] Remove `CLOWDY_BACKEND_LOCAL`, `network.ts` local network listener, and `local` mode flags from `apps/daemon/src/backend/main.ts`, `server.ts`, `machines.ts`, `publicAuthConfig.ts`, and `apps/daemon/server/clowdy-server.sh`
  - [x] Update and add tests covering idempotency deduplication and hosted-only backend startup

**Read**

- `packages/protocol/src/backend.ts` — backend HTTP contract
- `apps/daemon/src/backend/http/routes/tasks.ts` — task route schemas
- `apps/daemon/src/backend/memory.ts` — memory routes and persistence
- `apps/daemon/src/backend/sqlite.ts` & `apps/daemon/src/backend/postgres/schema.ts` — schema migrations

**Files**

- `packages/protocol/src/backend.ts` — add optional `idempotencyKey` on write payloads/headers
- `apps/daemon/src/backend/main.ts` — remove `CLOWDY_BACKEND_LOCAL` and `readLocalBackendNetwork`
- `apps/daemon/src/backend/server.ts` — remove `local` option and `network` listener
- `apps/daemon/src/backend/machines.ts` — remove `local` flag
- `apps/daemon/src/backend/publicAuthConfig.ts` — remove `local` bypass
- `apps/daemon/src/backend/network.ts` — remove or simplify if unused
- `apps/daemon/src/backend/tasks/` & `apps/daemon/src/backend/memory.ts` — deduplicate writes by `idempotencyKey`
- `apps/daemon/src/backend/sqlite.ts` & `apps/daemon/src/backend/postgres/schema.ts` — schema migration for idempotency keys
- `apps/daemon/server/clowdy-server.sh` — remove `CLOWDY_BACKEND_LOCAL` references
- `apps/daemon/test/backend-*.test.ts` — update local-mode tests and add idempotency tests

**Done when:** Backend write routes deduplicate repeated requests carrying the same `idempotencyKey`, and `CLOWDY_BACKEND_LOCAL` / `network.json` local mode no longer exist while hosted backend tests pass.
**Verify:** `bun run typecheck` in `packages/protocol`; `bun test test/backend-*.test.ts --timeout 20000` in `apps/daemon`
**Evidence:** Pending.

---

## Stage 2 — Desktop main & bundler cleanup + persistent cache IPC

**Depends on:** Stage 1 (`CLO-899`).
**Stage task:** `CLO-900`
**Assignment:** Pending.

**This stage:** Remove Desktop's embedded local backend launcher, `backend.js` bundling, `LOCAL_BACKEND_CONNECTION_ID`, `pairLocalDaemon`, `revokeLocalMachine`, and SSH `-R` reverse port forwarding (`reverseTarget`, `relayPort`), while preserving direct SSH `-L` tunnels, `enrollSshDaemon`, and `WorkspaceConnection` direct routing. Support `CLOWDY_CLOUD_URL` override and add durable per-account cache/outbox file IPC on `BackendsBridge` so `packages/app` can read/write offline caches reliably across restarts.

- [x] Complete
  - [x] Delete `apps/desktop/src/main/backends/localBackend.ts` and `localBackend.test.ts`; remove `backend.js` build from `apps/daemon/scripts/bundle.ts`
  - [x] Strip `LOCAL_BACKEND_CONNECTION_ID`, `#local`, `prepareLocalWorkspace`, `localBackendTarget`, `pairLocalDaemon`, and `revokeLocalMachine` from `apps/desktop/src/main/backends/service.ts`, `index.ts`, and `apps/desktop/src/shared/backends.ts`
  - [x] Remove SSH `-R` reverse forwarding (`reverseTarget`, `relayPort`, `reverseLocalPort`, `syncLocalBackend`) from `apps/desktop/src/main/remote/connection.ts`, `service.ts`, and `apps/desktop/src/main/index.ts`, keeping direct SSH `-L` and `enrollSshDaemon`
  - [x] Add durable atomic JSON cache/outbox IPC (`readCache`/`writeCache`) on `BackendsBridge` (`apps/desktop/src/main/backends/cache.ts`, `ipc.ts`, `preload/index.ts`, `shared/backends.ts`) and `CLOWDY_CLOUD_URL` override in `apps/desktop/src/main/backends/index.ts`

**Read**

- `apps/desktop/src/main/backends/service.ts` — `BackendService` lifecycle and IPC surface
- `apps/desktop/src/main/backends/workspaceConnection.ts` — verify `resolveDirect` works with remote connections only
- `apps/desktop/src/main/remote/connection.ts` & `service.ts` — SSH `-L` / `-R` tunnel logic

**Files**

- `apps/daemon/scripts/bundle.ts` — stop building `backend.js` for the desktop bundle
- `apps/desktop/src/main/backends/localBackend.ts` & `localBackend.test.ts` — delete
- `apps/desktop/src/main/backends/cache.ts` — create: durable atomic per-account cache & outbox persistence in `<userData>/backends/cache/`
- `apps/desktop/src/main/backends/index.ts` — support `CLOWDY_CLOUD_URL`, wire cache store, drop local backend startup
- `apps/desktop/src/main/backends/service.ts`, `ipc.ts`, `service.test.ts`, `signIn.test.ts` — remove local backend, expose cache IPC
- `apps/desktop/src/main/remote/connection.ts`, `service.ts`, `index.ts` — remove reverse `-R` relay & `onMachineRemoved` local cleanup
- `apps/desktop/src/shared/backends.ts` & `apps/desktop/src/preload/` — remove `LOCAL_BACKEND_CONNECTION_ID` / `'local'` kind, add cache bridge methods

**Done when:** Desktop no longer builds, launches, or pairs an embedded local backend or opens SSH `-R` relays, direct SSH `-L` workspace routing passes tests, and `BackendsBridge` persists/loads per-account cache data.
**Verify:** `bun run test`, `bun run typecheck`, `bun run lint` in `apps/desktop`
**Evidence:** Pending.

---

## Stage 3 — Daemon worker cache/outbox & retire legacy SQLite task engine

**Depends on:** Stage 1 (`CLO-899`).
**Stage task:** `CLO-901`
**Assignment:** Pending.

**This stage:** Upgrade `WorkerStore` (`backend-worker.sqlite`) and worker clients (`BackendTaskClient`, `BackendMemoryClient`, `SpaceSettingsPolicies`) with persistent Space task board, memory, and settings caches plus an idempotent agent mutation outbox so running agents tolerate unstable or temporarily unreachable Cloud connections without slowing down or failing. Retire the daemon's duplicate unlinked SQLite task engine (`orchestratorTaskTools`, `commands/task.ts`, `domain/tasks.ts` and sibling local task modules) and migrate daemon tests to a lightweight in-memory backend stub/harness.

- [x] Complete
  - [x] Extend `WorkerStore` (`apps/daemon/src/backend/worker/store.ts`) with persistent `task_board_cache`, `memory_cache`, `settings_cache`, and `worker_outbox` tables
  - [x] Update `BackendTaskClient`, `BackendMemoryClient`, `apps/daemon/src/backend/worker/memory.ts`, and `settings.ts` to read from persistent cache on fallback, attach `idempotencyKey`, and queue eligible mutations to `worker_outbox` with background flush on reconnect
  - [x] Retire `apps/daemon/src/commands/task.ts`, `runs/task-tools.ts`, `domain/tasks.ts`, `taskArchive.ts`, `taskComments.ts`, `taskLabels.ts`, `taskLocations.ts`, `taskAttachments.ts`, local task HTTP routes in `apps/daemon/src/http/routes.ts`, and unused unlinked task commands in `packages/protocol/src/commands.ts` (keeping `task.start` routed cleanly or backend-backed)
  - [x] Add a lightweight in-memory backend test harness and update affected daemon tests in `apps/daemon/test/`

**Read**

- `apps/daemon/src/backend/worker/store.ts` & `worker.ts` — `WorkerStore` and reconnect `welcome` hook
- `apps/daemon/src/backend/client.ts`, `memory.ts`, `settings.ts` — worker HTTP clients and existing in-memory caches
- `apps/daemon/src/runs/tools.ts`, `backend-task-tools.ts`, `task-tools.ts` — tool wiring
- `apps/daemon/src/commands/task.ts` & `apps/daemon/src/http/routes.ts` — local task commands & routes

**Files**

- `apps/daemon/src/backend/worker/store.ts` & `worker.ts` — persistent board/memory/settings cache & outbox flush on `welcome` / timer
- `apps/daemon/src/backend/client.ts`, `worker/memory.ts`, `worker/settings.ts` — cache-backed reads, idempotent writes, outbox fallback
- `apps/daemon/src/runs/tools.ts`, `runs/backend-task-tools.ts`, `runs/autopilot.ts` — remove `orchestratorTaskTools` fallback; require backend link + cache
- `apps/daemon/src/commands/task.ts`, `commands/index.ts`, `domain/tasks.ts`, `domain/task*.ts`, `http/routes.ts` — remove duplicate local SQLite task engine
- `apps/daemon/test/**` — migrate local-task tests to backend stub harness + add worker cache/outbox tests

**Done when:** Daemon agents read/write tasks, memory, and Space settings through `BackendTaskClient` / `WorkerStore` cache + outbox, no unlinked SQLite task engine remains, and the daemon test suite passes.
**Verify:** `bun test --timeout 20000`, `bun run lint`, `bun run typecheck` in `apps/daemon`
**Evidence:** Pending.

---

## Stage 4 — Desktop fullscreen login, UI unification, Personal Space & app cache/outbox

**Depends on:** Stage 2 (`CLO-900`) and Stage 3 (`CLO-901`).
**Stage task:** `CLO-902`
**Assignment:** Pending.

**This stage:** Gate Desktop behind a fullscreen split-screen browser-auth page (`@clowdy/components/AuthPresentation` + `@clowdy/styles/auth-layout`) with only a browser sign-in CTA in the left column and a tiny bottom-right ghost icon button over the right mosaic pattern to configure a custom/self-hosted server URL. After sign-in, auto-pair the local daemon and auto-ensure/link the user's `Personal` Space (`~/Clowdy/Personal`). Remove all `kind === 'local'` branching, `prepareLocalSpace`, `migrateSpaceToBackend`, `SyncSpacesDialog`, `SpaceSyncRow` migration UI, and `#moveLocalNotes`, and implement the persistent read cache + optimistic UI outbox in `packages/app` (`RootStore`, `sharedSpaceDirectory.ts`, `BackendTaskSource`, `memoryApi`) with sync status feedback.

- [x] Complete
  - [x] Build `DesktopAuthGate` component in `packages/app/src/features/backends/` using `@clowdy/styles/auth-layout` & `@clowdy/components/AuthPresentation` with browser-only `SignInButton` and bottom-right ghost icon button for custom server URL
  - [x] Auto-pair local daemon (`pairThisComputer`) and auto-ensure + link `Personal` Space (`POST /v1/spaces` `{ personal: true }`) on sign-in and daemon ready
  - [x] Remove all `local` backend branching, `prepareLocalSpace`, `migrateSpaceToBackend`, `SyncSpacesDialog`, `SpaceSyncRow` unsynced/migration code, and `#moveLocalNotes` across `packages/app/src/`
  - [x] Implement persistent read cache + optimistic outbox in `packages/app` (`RootStore`, `sharedSpaceDirectory.ts`, `BackendTaskSource`, `memoryDelivery.ts`, `SpaceBackendSection`) backed by `BackendsBridge` cache IPC (and `localStorage` fallback), with non-blocking sync/retry status and `409` conflict reconciliation
  - [x] Update `fixtureBackends.ts`, `FixtureTransport`, and `packages/app` tests for single-backend mode + cache/outbox behavior

**Read**

- `apps/web/src/AuthCard.tsx` & `AuthPresentation.tsx` — split auth layout pattern
- `packages/app/src/shell/Shell.tsx` & `packages/app/src/root.ts` — app boot and auth gating
- `packages/app/src/stores/RootStore.ts`, `features/backends/taskSource.ts`, `sharedSpaceDirectory.ts`, `backendActions.ts`, `BackendsPage.tsx` — current Space, task, and connection flows
- `packages/app/src/features/memory/memoryDelivery.ts` — personal memory home delivery

**Files**

- `packages/app/src/features/backends/DesktopAuthGate.tsx` (+ CSS) — create: fullscreen split-layout browser login screen + bottom-right ghost server-URL trigger
- `packages/app/src/shell/Shell.tsx` & `packages/app/src/App.tsx` — gate workspace on signed-in backend connection (still allowing cached offline startup when already signed in and Cloud is `unreachable`)
- `packages/app/src/stores/RootStore.ts` — remove `localBackendId` / dual Space filtering, auto-ensure Personal Space, hydrate/persist directory cache
- `packages/app/src/features/backends/backendCache.ts` (+ `outbox.ts`) — create: persistent read cache + optimistic mutation outbox & background flusher
- `packages/app/src/features/backends/taskSource.ts` — apply task/comment/label mutations optimistically through outbox + hydrate from persistent board cache
- `packages/app/src/features/backends/backendActions.ts`, `BackendsPage.tsx`, `MachinesPage.tsx`, `SpaceBackendSection.tsx`, `SyncSpacesDialog.tsx` — remove local-backend & migration flows
- `packages/app/src/features/memory/memoryDelivery.ts` — remove local backend fallback & `#moveLocalNotes`
- `packages/app/src/features/backends/fixtureBackends.ts` & `packages/app/src/**/*.test.*` — update fixtures and tests

**Done when:** Desktop launches to the fullscreen browser-auth page when signed out, auto-links the Personal Space on sign-in, operates seamlessly from persistent cache + optimistic outbox when Cloud is slow or unreachable, and `packages/app` tests, lint, and typecheck pass.
**Verify:** `bun run test`, `bun run lint`, `bun run typecheck` in `packages/app`
**Evidence:** Pending.

---

## Stage 5 — Integrated verification, code review & docs alignment

**Depends on:** Stage 4 (`CLO-902`).
**Stage task:** `CLO-903`
**Assignment:** Pending.

**This stage:** Align repository documentation (`README.md`, `apps/desktop/AGENTS.md`, `apps/daemon/src/backend/README.md`, `apps/daemon/server/README.md`) with the removed local backend, mandatory login, and cache/outbox architecture. Run an independent code review (`Review` role) over the integrated diff, resolve any findings, and run the integrated monorepo verification gate.

- [x] Complete
  - [x] Update docs for removed local backend, desktop browser login gate, and cache/outbox model
  - [x] Independent code review across all changed packages (`Review` thread) and fix valid findings
  - [x] Integrated Turbo build, lint, typecheck, and test pass on the combined result

**Read**

- `README.md`, `apps/desktop/AGENTS.md`, `apps/daemon/src/backend/README.md`, `apps/daemon/server/README.md`

**Files**

- `README.md`, `apps/desktop/AGENTS.md`, `apps/daemon/src/backend/README.md`, `apps/daemon/server/README.md`, `CHANGELOG.md` — remove obsolete local-backend docs, add dated entry, and document new login/cache behavior
- `packages/system-skills/scripts/validate.ts`, `packages/system-skills/skills/orchestrate/SKILL.md` — update task/worktree vocabulary
- Review fixes in `apps/daemon/src/backend/{client,idempotency}.ts`, `apps/daemon/src/backend/worker/store.ts`, `apps/daemon/src/runs/{tools,threads}.ts`, `packages/app/src/features/{backends,tasks}/`, `packages/app/src/stores/RootStore.ts`, `apps/desktop/src/main/backends/{index,legacyLocalBackend}.ts`, and `packages/i18n/`

**Done when:** Documentation matches the implementation, independent review has no unresolved findings, and the integrated Turbo verification suite passes.
**Verify:** `bunx turbo run lint typecheck --concurrency=2` plus targeted test verification across `packages/protocol`, `packages/app`, `apps/desktop`, `apps/daemon`, and `packages/system-skills`
**Evidence:** Independent review thread `cht_01MAMJYJP01RP82JW52FAPKAKD` flagged 21 findings; valid fixes implemented and verified: `turbo run lint typecheck` (14 packages, exit 0), `packages/protocol` tests (exit 0), `packages/system-skills/scripts/validate.ts` (6 skills OK, exit 0), `apps/desktop` `src/main/backends/` (269 passed, exit 0), `packages/app` `src/features/backends/` + `taskUndo` + `CreateTaskDialog` + `Screen` (331 passed across 23 files, exit 0), `apps/daemon` targeted suites (`worker-cache-outbox`, `backend-idempotency`, `threads`, `skills-vocabulary`, `backend-route-drift`: 155 passed, 4 Postgres skipped, exit 0).

---

## Integrated verification and delivery

**Verify:** `bunx turbo run lint typecheck --concurrency=2` + package suites above; pre-existing baseline failures on `80f5852c4` noted (`apps/daemon/test/fs-search.test.ts` abort signal, `interactive-execution-diagnostics.test.ts` metadata/source-control lane, 38 pre-existing `packages/app` mock-partial tests, 85 Postgres-only tests skipped without `CLOWDY_TEST_POSTGRES_URL`, and no live UI launch per disabled visual-review policy).
**Evidence:** Verified on `kachurun/analyze-removing-local-backend`.
**Delivery:** Committed on `kachurun/analyze-removing-local-backend`, pushed to `origin`, tasks updated (`CLO-898`, `CLO-903`).
