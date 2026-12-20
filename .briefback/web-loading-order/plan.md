# Web Loading Order and Clean Loading States

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit.
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Eliminate jarring intermediate empty states on web startup, use the Reforma Lottie `Loader` with stage labels, and enforce a strict startup loading priority: Spaces (current Space first) -> Machines -> Machine chats in the Space -> Open chat messages -> Worktree, Git, and Info/side-panel data.
**Approach:** Stage 1 replaces raw spinners and hides premature `NoProject` / `Add a device` / `No chats` states behind stage-labeled Reforma loaders while fixing auto-draft hijacking. Stage 2 adds an optional `omitTasks=1` flag on `GET /v1/projects/:id/snapshot` across protocol and daemon so backend-backed Spaces skip serializing local tasks. Stage 3 parallelizes web auth/bootstrap, prioritizes the active Space and machine, passes `omitTasks: true` when `ProjectState.source` is present, and gates secondary worktree/Git/Info panel fetches until the active project snapshot and open chat stream settle.
**Tasks:** `CLO-820`

**Decisions**

- Replace `<Spinner size="xl" />` in web bootstrap and workspace mounting with a shared `ScreenLoader` using `@clowdy/components/Loader` (Reforma animation) and concise stage text (no trailing period on single phrases per `AGENTS.md`).
- Keep `RootStore.phase` in `'loading'` for `cloudOnly` until `backends.loaded` and the initial `refreshSharedSpaces()` settle, preventing false `NoProject` ("Add a space") flashes.
- Distinguish "machines directory not yet loaded / machine connecting" from "zero machines exist" in `Screen.tsx` so `Add a device to start chats in this Space` + `Connect device` only appears after directory discovery confirms no usable machines.
- Never mount `AgentList` folders (`No chats`) or `DraftChat` or `SidePanel` while `activeProject.status === 'loading'`; show a clean machine-syncing loader instead, and stop `autoEnsure` / `handlePickMachine` from calling `ui.openDraft(...)` when `!ui.chatId && !ui.runId`.
- Preserve `ensureWorkspace` `/v1/health` probe contract tested in `webBackends.test.ts`; eliminate the larger multi-second waterfalls in `App.tsx`, `WebWorkspace.tsx`, `webBackends.ts`, `ProjectSnapshot`, and secondary panel/Git reads.
- Gate secondary reads (`useEnrolledBindingsData`, `useSidebarWorktrees`, `useProjectsInfo`, `SidePanelRail` `useChangesSummary`, and `SidePanel` `InfoTab` / `SummaryContent`) behind `secondaryDataReady` (`activeProject.status === 'ready'` and open chat `RunStream.status !== 'loading' && RunStream.status !== 'idle'`).

**Reuse:** `@clowdy/components/Loader`, `Backends`, `RootStore`, `ProjectState`, `HttpTransport`, `projectSnapshot` (`apps/daemon/src/domain/snapshots.ts`).

## Out of scope

- Replacing `reforma-loader.json` artwork with a new Clowdy Lottie file (explicitly deferred by user).
- Redesigning the underlying `BackendDaemonTunnel` framing protocol.

## Stage 1 — Unified Reforma screen loader and hiding premature empty states

**Depends on:** None.
**Tasks:** `CLO-821`

**This stage:** Replace blank-screen spinners with a shared `ScreenLoader` using the Reforma `Loader` and stage copy, keep `cloudOnly` `RootStore.load()` in `'loading'` until spaces load, show `Connecting to your devices` while machine directories or tunnel connections are still resolving, show a machine chat-loading state instead of `No chats` while `activeProject.status === 'loading'`, and prevent `autoEnsure` from locking the view into `DraftChat` when chats exist.

- [x] Complete
  - [x] Shared `ScreenLoader` using `@clowdy/components/Loader` replaces `Spinner` in `apps/web/src/App.tsx`, `apps/web/src/WebWorkspace.tsx`, and `packages/app/src/shell/Shell.tsx`
  - [x] Localized stage messages added to `en.json`, `es.json`, `ru.json` and compiled via `packages/i18n`
  - [x] `RootStore.load()` in `cloudOnly` waits for `backends.loaded` and initial `refreshSharedSpaces()` before setting `phase = 'ready'`
  - [x] `Screen.tsx` and `RootStore.hasActivePlace` hide `Add a device` / `No chats` / `DraftChat` / `SidePanel` during directory/machine/snapshot loading and `autoEnsure` does not force `ui.openDraft`
  - [x] Focused unit/integration tests pass

**Read**

- `DESIGN.md` — colors, typography, spacing tokens
- `apps/web/src/App.tsx` — auth loading spinner
- `apps/web/src/WebWorkspace.tsx` — workspace mounting spinner
- `packages/app/src/shell/Shell.tsx` — `Loading` component and `Outlet`
- `packages/app/src/stores/RootStore.ts` — `load()` and `hasActivePlace`
- `packages/app/src/features/agents/Screen.tsx` — machine loading, `autoEnsure`, `DraftChat` fallback
- `packages/app/src/features/agents/CloudOnlyMode.test.tsx` — existing `cloudOnly` UI invariants

**Files**

- `packages/app/src/shared/ScreenLoader.tsx` — create: shared `Loader` + stage label block
- `packages/app/src/shared/ScreenLoader.module.css` — create: centered layout styles
- `packages/app/src/shared/index.ts` — export `ScreenLoader`
- `packages/i18n/messages/desktop/{en,es,ru}.json` — add stage loading messages (`Loading app`, `Loading spaces`, `Connecting to your devices`, `Loading chats from {machine}`)
- `apps/web/src/App.tsx` — use `ScreenLoader`
- `apps/web/src/WebWorkspace.tsx` — use `ScreenLoader`
- `packages/app/src/shell/Shell.tsx` — use `ScreenLoader` with stage text
- `packages/app/src/stores/RootStore.ts` — defer `phase = 'ready'` in `cloudOnly` until initial spaces arrive; require `binding.state.status === 'ready'` in `hasActivePlace`
- `packages/app/src/features/agents/Screen.tsx` — show `ScreenLoader` during directory/connecting/project-loading states; fix `autoEnsure` not to hijack `ui.openDraft`
- `packages/app/src/stores/RootStore.test.ts`, `packages/app/src/features/agents/CloudOnlyMode.test.tsx`, `apps/web/src/WebWorkspace.test.tsx` — tests for intermediate loading states and non-hijacked chat selection

**Done when:** Web startup shows the Reforma `Loader` with stage text through app/spaces/devices/chats loading with zero premature `Add a space`, `Add a device`, or `No chats` flashes, and lands on the first chat instead of `DraftChat` when chats exist.
**Verify:** `bun run --cwd packages/i18n build && bun run --cwd packages/app test -- src/stores/RootStore.test.ts src/features/agents/CloudOnlyMode.test.tsx src/features/agents/EnrolledSpace.test.tsx src/features/agents/Screen.test.tsx && bun run --cwd apps/web test && bun run --cwd apps/web typecheck`
**Commits:** `5d778eda2` (`feat(web,app): show staged Reforma loaders and hide premature empty states`) — `RootStore.test.ts` (32/32), `CloudOnlyMode.test.tsx` (6/6), `EnrolledSpace.test.tsx` (11/11), `Screen.test.tsx` (230/230), `apps/web` (8 files, 78/78), `apps/web` typecheck exit 0.

## Stage 2 — Lightweight project snapshot without redundant local tasks

**Depends on:** None.
**Tasks:** `CLO-822`

**This stage:** Allow `GET /v1/projects/:id/snapshot` to omit local SQLite tasks, statuses, and labels when `omitTasks=1` is passed, across protocol tunnel allowlists and daemon HTTP/interactive dispatch, so backend-linked Spaces on the web don't serialize and transfer megabytes of unused local task data.

- [x] Complete
  - [x] `packages/protocol/src/backendWorkspace.ts` allows optional `omitTasks: boolFlag` on `project-snapshot`
  - [x] `apps/daemon/src/domain/snapshots.ts` and `apps/daemon/src/http/routes.ts` support `omitTasks=1` (`statuses: []`, `labels: []`, `tasks: []`)
  - [x] Focused daemon and protocol tests pass

**Read**

- `packages/protocol/src/backendWorkspace.ts` — `project-snapshot` shape
- `apps/daemon/src/http/routes.ts` — `/v1/projects/:id/snapshot` handler
- `apps/daemon/src/domain/snapshots.ts` — `projectSnapshot` implementation

**Files**

- `packages/protocol/src/backendWorkspace.ts` — add `{ omitTasks: boolFlag }` query schema to `project-snapshot`
- `apps/daemon/src/domain/snapshots.ts` — add `{ omitTasks?: boolean }` option to `projectSnapshot`
- `apps/daemon/src/http/routes.ts` — parse `omitTasks=1` query param on `/v1/projects/:id/snapshot`
- `apps/daemon/test/http.test.ts`, `packages/protocol/src/backendWorkspace.test.ts` — verify `omitTasks=1` is admitted and omits tasks/statuses/labels while preserving chats/runs/cursor

**Done when:** `GET /v1/projects/:id/snapshot?omitTasks=1` is admitted by the tunnel allowlist and returns chats/runs/cursor with empty tasks/statuses/labels.
**Verify:** `bun run --cwd packages/protocol test && bun run --cwd packages/protocol typecheck && bun --cwd apps/daemon test test/http.test.ts --timeout 20000 && bun run --cwd apps/daemon typecheck`
**Commits:** `2f47c06b1` (`feat(protocol,daemon): support omitTasks=1 on project snapshot`) — `packages/protocol` test (14 files, 446 passed), `packages/protocol` typecheck exit 0, `apps/daemon` `test/http.test.ts` (33/33), `apps/daemon` typecheck exit 0, Biome clean.

## Stage 3 — Strict startup priority pipeline and deferred worktree/Git/panel loading

**Depends on:** Stage 1, Stage 2.
**Tasks:** `CLO-823`

**This stage:** Collapse web auth/identity roundtrips, prioritize the active Space and its machine, pass `omitTasks: true` from `ProjectState` when `source` is present, and defer secondary worktree/Git/Info panel fetches until the project snapshot and active chat stream have settled.

- [x] Complete
  - [x] `apps/web/src/App.tsx` fetches `capabilities` and `session` in parallel
  - [x] `apps/web/src/WebWorkspace.tsx` and `packages/app/src/features/backends/webBackends.ts` seed initial connection state from `session` so `backends.refresh()` and `refreshSharedSpaces()` start immediately without waiting for `/v1/identity`
  - [x] `packages/app/src/daemon/transport.ts`, `httpTransport.ts`, `fixtureTransport.ts`, and `ProjectState.ts` pass `omitTasks: true` when `ProjectState.source` is set
  - [x] `RootStore.openEnrolledDaemon` loads only the active `selectedProjectId` remote project first instead of eagerly loading all Spaces
  - [x] `Screen.tsx`, `SidePanel.tsx`, and `SidePanelRail.tsx` gate `useEnrolledBindingsData`, `useSidebarWorktrees`, `useProjectsInfo`, `useChangesSummary`, and `InfoTab` / `SummaryContent` behind `secondaryDataReady` (active project `'ready'` + open chat `RunStream` settled)
  - [x] Focused tests verify priority order and deferred secondary calls

**Read**

- `apps/web/src/App.tsx` — auth bootstrap
- `apps/web/src/WebWorkspace.tsx` — `createWebBackendsBridge` setup
- `packages/app/src/features/backends/webBackends.ts` — `WebBackendsBridgeOptions` and `list()`
- `packages/app/src/daemon/httpTransport.ts`, `packages/app/src/stores/ProjectState.ts` — `getProjectSnapshot`
- `packages/app/src/stores/RootStore.ts` — `openEnrolledDaemon` peer project loading
- `packages/app/src/features/agents/Screen.tsx`, `packages/app/src/features/sidePanel/SidePanel.tsx`, `packages/app/src/features/sidePanel/SidePanelRail.tsx` — secondary read hooks

**Files**

- `apps/web/src/App.tsx` — parallel `capabilities` + `session` fetch
- `apps/web/src/WebWorkspace.tsx` — pass `initialSession` to `createWebBackendsBridge`
- `packages/app/src/features/backends/webBackends.ts` — support `initialSession` with background `/v1/identity` hydration
- `packages/app/src/daemon/transport.ts`, `httpTransport.ts`, `fixtureTransport.ts` — `getProjectSnapshot(projectId, { omitTasks?: boolean })`
- `packages/app/src/stores/ProjectState.ts` — pass `{ omitTasks: Boolean(this.source) }`
- `packages/app/src/stores/RootStore.ts` — prioritize `selectedProjectId` in `openEnrolledDaemon`
- `packages/app/src/features/agents/Screen.tsx`, `packages/app/src/features/sidePanel/SidePanel.tsx`, `packages/app/src/features/sidePanel/SidePanelRail.tsx` — gate secondary worktree/Git/Info queries until active chat stream settles
- `apps/web/src/App.test.tsx`, `packages/app/src/features/backends/webBackends.test.ts`, `packages/app/src/features/agents/CloudOnlyMode.test.tsx` — verify ordering & deferred reads

**Done when:** Web startup executes auth+spaces+machines concurrently, fetches only the active Space's chat snapshot without tasks, loads the open chat's messages before firing worktree/Git/Info queries, and passes all targeted suites.
**Verify:** `bun run --cwd apps/web test && bun run --cwd apps/web typecheck && bun run --cwd apps/web build && bun run --cwd packages/app test -- src/features/backends/webBackends.test.ts src/features/agents/CloudOnlyMode.test.tsx src/features/agents/EnrolledSpace.test.tsx src/features/chats/ChatSummaryColumn.test.tsx src/stores/RootStore.test.ts`
**Commits:** `09eb5be54` (`feat(web,app): prioritize active space startup and defer secondary reads`) — `apps/web` test (8 files, 78/78), `apps/web` typecheck & build exit 0, `packages/app` focused tests (5 files, 74/74), Biome 16 files clean.

## Post-stage polish & review fixes

- `143d7bbbd`: Resolve active cloud/enrolled device transport in `UsageStatus` so provider usage badges render and refresh in the web header (`TitleBand`).
- `bbbb0a8f1`: Remove disabled `Available on this Mac only` menu/button placeholders (`LocalProgramsItem` in `OpenWithMenu` / `WorktreeMenu`, disabled `Locate` button in `SpaceFoldersEditor`) on remote/web transports.
- `f17c6449f`: Resolve all code review & visual review findings (`Screen.tsx` `autoEnsureTarget` & second-machine loading, `RootStore.refreshSharedSpaces` `#sharedRead` guard, non-mutating `StreamStore.peek` + observable `#streams`, `App.tsx` `tokenMode` cancellation, `UsageStatus` `transportOf` identity, `Shell` bare title band/transparent outlet while loading, `Loader` static SVG fallback + `decorative` mode for single `role="status"` regions, `InfoTab` `desktop_loading_details` copy).
- `a75fbd08f`: Center sidebar device separator headers with symmetric hairlines and platform OS icons (`Apple` for macOS, `OsWindows` for Windows, `Server` for Linux).
- `24b9eca23`: Hide `.end` (`UsageStatus`) below `480px` in `TitleBand.module.css` so narrow mobile `SpaceSwitcher` tabs stay unclipped.

**Final reviews:** Code Review (`cht_01MAAARN48RX1VXK6P5SC6PSYD`) Passed; Visual Review in live Chrome for Testing (`cht_01MAAARQBPSW535V6256ZWFH2E`) Passed.
