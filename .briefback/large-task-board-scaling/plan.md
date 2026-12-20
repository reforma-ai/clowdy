# Large Task Board Performance, Startup Deferral, and Bulk Archive

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit.
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Keep Clowdy fast and responsive on Spaces with ~1,000+ unarchived tasks (mostly in `done` and `review`) across the collaboration backend, startup loading pipeline, Kanban/Tree UI rendering, and completed-task archiving.
**Approach:** Stage 1 eliminates global Postgres advisory write locks from backend GET task endpoints, collapses 8N+1 sequential queries in `BackendTasks` (`board`, `archived`, `chatTasks`) into bulk space-scoped/batched queries, and adds `gzip` compression for JSON responses. Stage 2 eliminates duplicate board refreshes on Space selection, coalesces concurrent `BackendTaskSource` reads, defers initial board loading behind the active Space's open chat stream, throttles side-list polling, and applies archive/unarchive responses without full-board reloads. Stage 3 virtualizes `Board` columns (`>= 60` cards) with drag-and-drop and `ListCursor` `revealRef`/`openId` parity, and memoizes `checklistOf` and `TaskTree.rollUp`. Stage 4 adds an atomic `POST /v1/spaces/:space/tasks/archive` batch route (with compatibility fallback) and an "Archive completed tasks" action.
**Tasks:** `CLO-824`

**Decisions**

- Preserve existing `BackendTaskBoard` semantics and SQLite/Postgres Schema 32 (no migration/baseline bump required): batch queries (`hydrateTasks` using space-scoped `JOIN tasks` / `IN (...)` lookups + `NOT EXISTS` on `task_archive`) and read-only transactions give a ~1000x SQL speedup while remaining 100% compatible with existing databases and older clients.
- Move backend task `GET` routes out of `'write'` transactions into `'read'` transactions, using a read-first space check (`NeedsSpaceInit` sentinel retry only if a brand-new Space has not initialized `task_spaces`/`task_statuses` yet) plus `store.db` read concurrency.
- Keep `done` tasks in `BackendTaskBoard` by default rather than dropping them from `/tasks` so `TaskTree.rollUp`, `dependencyState`, `FilterPopover` counts, and `TasksBanner` stay accurate; pair this with `Board` per-column virtualization + bulk completed-task archiving.
- Gate deferred initial `BackendTaskSource` board hydration on **both** Web `cloudOnly` and Desktop linked Spaces behind the selected Space's active chat stream settling (or immediately when opening the `Tasks` tab, `@` task mention, `CreateTaskDialog`, `ManageLabelsDialog`, or standalone `attach()`).
- Bulk "Archive completed tasks" targets closed (`done`/`canceled`) tasks whose ancestors are closed (or roots), whose descendants have no open tasks, and whose subtree holds no live run/claim — leaving closed subtasks of still-open parent tasks on the board so parent rollups remain accurate.

**Reuse:** `BackendTasks`, `server.ts`, `BackendTaskSource`, `RootStore`, `ProjectState`, `TaskListHandle`, `TaskTree`, `archiveActions.ts`, `openConfirmModal`.

## Out of scope

- SQLite/Postgres Schema 33 migrations or rebuilding `apps/daemon/src/backend/postgres/sqliteSchema.ts`.
- Auto-hiding or server-side omitting `done` tasks from `GET /v1/spaces/:space/tasks` (would break parent epic rollups and dependency state without a parallel summary contract).
- Tombstone-based incremental board delta sync (`?sinceRevision=`), unless profiling after bulk hydration + gzip shows JSON transfer remains a bottleneck at 5,000+ tasks.

## Stage 1 — Backend read transactions, bulk task hydration, and gzip JSON

**Depends on:** None.
**Tasks:** `CLO-825`

**This stage:** Remove the `'write'` global lock from backend task GET endpoints, eliminate N+1 SQL queries in `BackendTasks.board()`, `archived()`, and `chatTasks()`, and gzip large HTTP JSON responses in `backend/server.ts`.

- [x] Complete
  - [x] Task GET routes (`/tasks`, `/revision`, `/archive`, `/chats/:chat/tasks`, `/tasks/:task`, `/tasks/:task/chats`, `/folders`, `/assignees`, `/ai-members`) run in read transactions without `'write'` advisory lock (initializing missing `task_spaces` only if absent)
  - [x] `BackendTasks.board()`, `archived()`, and `chatTasks()` hydrate tasks via a shared bulk `hydrateTasks()` helper (space-scoped `JOIN`/batched queries preserving Postgres `insertionOrder` / SQLite `rowid` / `position` order, `NOT EXISTS` for archive)
  - [x] `apps/daemon/src/backend/server.ts` compresses JSON responses (>1 KB) with `gzip` when `Accept-Encoding` advertises `gzip` (adding `Content-Encoding: gzip` and `Vary: Accept-Encoding`)
  - [x] Focused backend tests pass and code review finds no defects

**Read**

- `apps/daemon/src/backend/tasks.ts` — `actorOf`, `ensureSpace`, `task`, `board`, `archived`, `chatTasks`
- `apps/daemon/src/backend/server.ts` — GET task routes, dispatch transaction selection, `Response.json`
- `apps/daemon/src/backend/database.ts` — `read` vs `write` transaction locks (`pg_advisory_xact_lock`)

**Files**

- `apps/daemon/src/backend/tasks.ts` — add read-only actor helper + `hydrateTasks` bulk loader; rewrite `board`, `archived`, `chatTasks`
- `apps/daemon/src/backend/server.ts` — remove `'write'` scope from GET task routes with lazy init retry; add `gzip` JSON response helper
- `apps/daemon/test/backend-tasks.test.ts` (and/or `backend-tasks-runtime.test.ts`) — verify bulk hydration parity (deps, labels, refs, AI assignees, claims, locations, ordering), read-only concurrency, and gzip responses

**Done when:** Fetching a 1,000-task board uses O(1) SQL queries in a read-only transaction and compresses JSON responses over `Accept-Encoding: gzip`, passing all backend task tests.
**Verify:** `bun --cwd apps/daemon test test/backend-tasks.test.ts test/backend-tasks-runtime.test.ts test/task-archive.test.ts --timeout 20000 && bun run --cwd apps/daemon typecheck`
**Commits:** `304dd2333` (`perf(daemon): run task GETs in read tx with bulk hydration and gzip JSON`) + header polish — `backend-tasks.test.ts`, `backend-tasks-runtime.test.ts`, `task-archive.test.ts` passed (64 pass, 9 postgres-skipped), Biome + typecheck exit 0, Stage 1 code review passed.

## Stage 2 — Startup task deferral, coalesced reads, and smart polling

**Depends on:** None.
**Tasks:** `CLO-826`

**This stage:** Stop firing duplicate `/tasks` requests on `RootStore.selectProject`, coalesce overlapping `BackendTaskSource.refresh()` calls, defer initial board hydration until the active Space's open chat stream settles (or on demand when `Tasks` / mentions / dialogs open), throttle side-list polling, and avoid full-board refreshes after single archive/unarchive writes.

- [x] Complete
  - [x] `RootStore.selectProject()` no longer triggers a second `refresh()` resetting `source.loaded = false` after `prepareProject()`
  - [x] `BackendTaskSource` coalesces concurrent same-account `refresh()` calls (`ensureLoaded()`) and supports deferred attachment (`deferInitialRefresh`) used by `RootStore` for both Web `cloudOnly` and Desktop linked Spaces
  - [x] Opening `Tasks` tab, `@` task mention search, `CreateTaskDialog`, or `ManageLabelsDialog` eagerly triggers `source.ensureLoaded()`; otherwise initial load triggers once the selected Space's open chat settles
  - [x] `BackendTaskSource.poll()` throttles `#readSideLists()` when revision is unchanged, and `task.archive`/`task.unarchive` update `ProjectState` from the response (`reply.archived` / `reply.restored`) without triggering a full-board `refresh()`
  - [x] Focused unit/integration tests pass and code review finds no defects

**Read**

- `packages/app/src/stores/RootStore.ts` — `prepareProject`, `selectProject`, `secondaryDataReady`, `#syncSource`, `#syncPeerSource`
- `packages/app/src/features/backends/taskSource.ts` — `attach`, `refresh`, `poll`, `#readSideLists`, `command`
- `packages/app/src/stores/ProjectState.ts` — `useSource`, `applyEvent`, `taskOfKey`
- `packages/app/src/features/tasks/Screen.tsx` — Tasks view mount / `source?.watch()`
- `packages/app/src/features/chats/useMentionTriggers.ts` — task `@` search trigger

**Files**

- `packages/app/src/features/backends/taskSource.ts`
- `packages/app/src/stores/RootStore.ts`
- `packages/app/src/stores/ProjectState.ts`
- `packages/app/src/features/tasks/Screen.tsx`
- `packages/app/src/features/chats/useMentionTriggers.ts`
- `packages/app/src/features/tasks/CreateTaskDialog.tsx`
- `packages/app/src/features/tasks/ManageLabelsDialog.tsx`
- Tests: `packages/app/src/features/backends/taskSource.test.ts`, `packages/app/src/stores/RootStore.test.ts`, `packages/app/src/features/agents/CloudOnlyMode.test.tsx`, `packages/app/src/features/tasks/ScreenBackend.test.tsx`

**Done when:** Web and Desktop startups load Spaces -> Machines -> Chats -> Open chat messages without competing `/tasks` traffic or double-refreshes, while `Tasks` / mentions / `TasksBanner` still populate cleanly and side-list polling avoids 3-second churn.
**Verify:** `bun run --cwd packages/app test -- src/features/backends/taskSource.test.ts src/stores/RootStore.test.ts src/features/agents/CloudOnlyMode.test.tsx src/features/tasks/ScreenBackend.test.tsx && bun run --cwd packages/app typecheck`
**Commits:** `b5fba72d5` (`perf(app): defer startup task hydration, coalesce reads, and throttle side-list polling`) + Stage 2 review fixes (enrolled peer `source` hydration, shared unloaded-source board coalescing, no retry after revocation, `archiveRevision` bump on unarchive) — `taskSource.test.ts`, `RootStore.test.ts`, `CloudOnlyMode.test.tsx`, `ScreenBackend.test.tsx`, `sharedSpaceNavigation.test.ts`, `ProjectState.test.ts` (157/157 + 141/141 passed), `packages/app` typecheck + Biome exit 0.

## Stage 3 — Virtualized Board columns and memoized TaskTree computations

**Depends on:** Stage 2 (`CLO-826`).
**Tasks:** `CLO-827`

**This stage:** Virtualize `Board.tsx` columns independently when a column reaches `>= 60` cards while keeping drag-and-drop and keyboard `revealRef`/`openId` scrolling working seamlessly, and cache `checklistOf` and `TaskTree.rollUp`.

- [x] Complete
  - [x] `checklistOf(task)` uses a module-level `WeakMap<Task, Checklist | undefined>` and `TaskTree.rollUp()` caches/computes counts without repeated deep walks across unchanged tasks
  - [x] `Board.tsx` virtualizes each `.cards` scroll container (`VIRTUALIZE_FROM = 60`, `DRAW_ALL_BELOW = 40`) using `ResizeObserver`-measured card heights (fallback `88px`) while keeping any `dragging` card mounted
  - [x] `Board` implements `revealRef?: Ref<TaskListHandle>` and auto-scrolls when `openId` changes; `Tasks/Screen.tsx` passes `revealRef={list}` to `Board` as well as `TaskList`
  - [x] Focused unit/UI tests and visual screenshot review pass

**Read**

- `packages/app/src/features/tasks/Board.tsx`, `Board.module.css` — column layout and card rendering
- `packages/app/src/features/tasks/TaskList.tsx` — `VIRTUALIZE_FROM`, `DRAW_ALL_BELOW`, `TaskListHandle` / `revealRef`, `openId` effect
- `packages/app/src/features/tasks/Screen.tsx` — `reveal` and `revealRef`
- `packages/app/src/features/tasks/taskTree.ts`, `useTasksScope.ts` — `checklistOf`, `rollUp`, `notesOf`

**Files**

- `packages/app/src/features/tasks/taskTree.ts`
- `packages/app/src/features/tasks/useTasksScope.ts`
- `packages/app/src/features/tasks/Board.tsx`, `Board.module.css`
- `packages/app/src/features/tasks/Screen.tsx`
- Tests: `packages/app/src/features/tasks/Board.test.tsx`, `packages/app/src/features/tasks/taskTree.test.ts`, `packages/app/src/features/tasks/Screen.test.tsx`

**Done when:** Rendering a board with 1,000+ `Done`/`Review` cards mounts only visible DOM cards per column (~15-25 cards), keyboard navigation and `openId` jump smoothly to any card, drag-and-drop works across scrolled columns, and visual review passes.
**Verify:** `bun run --cwd packages/app test -- src/features/tasks/ && bun run --cwd packages/app typecheck`
**Commits:** `8370257c2` (`perf(app): virtualize board columns and memoize task tree rollups and checklists`) + `ManageLabelsDialog.test.tsx` mock fix — `Board.test.tsx` (7/7), `taskTree.test.ts` (42/42), `Screen.test.tsx`, `ManageLabelsDialog.test.tsx` passed, visual Electron screenshot check passed.

## Stage 4 — Bulk Archive completed tasks route and UI action

**Depends on:** Stage 1 (`CLO-825`), Stage 2 (`CLO-826`), Stage 3 (`CLO-827`).
**Tasks:** `CLO-828`

**This stage:** Let users archive all eligible completed (`done`/`canceled`) tasks in one atomic operation without breaking open parent rollups or active claims, backed by a fast batch backend endpoint (with fallback) and confirmation + undo in `TasksMoreMenu`.

- [x] Complete
  - [x] `packages/protocol/src/backend.ts` and `apps/daemon/src/backend/{tasks,server}.ts` add `POST /v1/spaces/:space/tasks/archive` (`{ taskIds }`) archiving closed batches atomically in one transaction with one `archivedAt`
  - [x] `BackendTaskSource` supports `archiveBatch` (using the batch route with 404/405 fallback to sequential requests without mid-batch full-board refreshes)
  - [x] Pure `archivableCompletedTasks(tasks, statuses, activeRunTaskIds)` selects completed roots / closed-parent subtrees with no open descendants and no active runs/claims (keeping closed children inside open parents on the board)
  - [x] `TasksMoreMenu.tsx` + `archiveActions.ts` + localized copy (`en`, `es`, `ru`) offer "Archive completed tasks" with confirmation dialog and undo toast
  - [x] Focused daemon/app tests, code review, and visual review pass

**Read**

- `packages/protocol/src/backend.ts` — `BackendTaskRoutes`
- `apps/daemon/src/backend/tasks.ts`, `server.ts` — `archive()` and archive routes
- `packages/app/src/features/backends/taskSource.ts` — `#write`, `task.archive`
- `packages/app/src/features/tasks/TasksMoreMenu.tsx`, `archiveActions.ts`, `archiveRules.ts`
- `packages/i18n/messages/desktop/{en,es,ru}.json`

**Files**

- `packages/protocol/src/backend.ts`
- `apps/daemon/src/backend/tasks.ts`, `apps/daemon/src/backend/server.ts`
- `packages/app/src/features/backends/taskSource.ts`
- `packages/app/src/features/tasks/archiveActions.ts`, `archiveRules.ts`, `TasksMoreMenu.tsx`
- `packages/i18n/messages/desktop/{en,es,ru}.json`
- Tests across `apps/daemon/test/`, `packages/app/src/features/backends/taskSource.test.ts`, `packages/app/src/features/tasks/`

**Done when:** Clicking "Archive completed tasks" confirms the exact count and archives all eligible closed work trees atomically in one request/toast with working Undo and clean Archive pagination.
**Verify:** `bun --cwd apps/daemon test test/task-archive.test.ts test/backend-tasks.test.ts --timeout 20000 && bun run --cwd packages/i18n build && bun run --cwd packages/app test -- src/features/tasks/ src/features/backends/taskSource.test.ts && bun run --cwd apps/web build`
**Commits:** `c7a27426b` (`feat(tasks,backend): add atomic bulk archive for completed tasks`) + 409 conflict test polish in `taskSource.test.ts` — `apps/daemon` (`task-archive.test.ts`, `backend-tasks.test.ts` 56/56), `packages/app` (`src/features/tasks/`, `taskSource.test.ts` 42 files 1004/1004), Stage 4 code review passed, Stage 3 & 4 live Electron visual review passed (11 captures, 0 page errors).
