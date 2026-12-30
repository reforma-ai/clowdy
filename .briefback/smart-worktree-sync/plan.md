# Smart Worktree Creation and Background Sync

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** Guarantee every new worktree starts from fresh remote commits, advance clean idle checked-out default branches during worktree creation and Sync/Update, and run configurable background updates for clean idle main checkouts and worktrees under a unified daemon-backed Source Control Sync/Smart settings block.
**Approach:** First move Smart mode into daemon settings alongside a new background auto-update interval (`/v1/git-smart-mode`) and add a `git.changed` daemon event. In parallel, upgrade all worktree creation paths and Sync/Update to fetch fresh remote commits and safely fast-forward clean idle checked-out local branches. Then build the periodic `WorktreeAutoUpdate` daemon maintenance job using dry-run `git merge-tree` conflict checks, and finish with the unified Source Control settings UI, account preference sync, and live UI refresh.
**Feature task:** `CLO-1185`
**Research and specs:** `.briefback/smart-worktree-sync/research/index.md`

**Decisions**

- **Fresh worktree creation (`origin-if-ahead-and-ff`):** Always fetch fresh from `origin` before creating any worktree (new chat worktree, standalone New worktree dialog, agent tool worktree, thread worktree), even if background auto-update ran recently. When creating from a local branch (e.g., `main`), fetch its remote branch (`origin/<branch>` or configured upstream): if remote is strictly ahead of local (`local` is ancestor of `remote`), start the new worktree from fresh `origin/<branch>` AND fast-forward local `<branch>` whenever safe (unchecked out, or checked out in a clean idle tree with no active runs or git ops). If local `<branch>` has unpushed commits (`ahead > 0`), preserve local `<branch>` so local work is never dropped. If offline or fetch fails, fall back gracefully to the local/last-fetched ref.
- **Background worktree auto-update (`merge-local`):** Run conflict-free local updates for active/standalone worktrees from their base (fast-forward if `ahead === 0`, local merge commit if `ahead > 0`). Never push in the background. Always require clean working tree (`countChanges === 0`), no active runs (`anyChatsWorkingIn === 0`), no git operation underway (`operationUnderWay === undefined`), and dry-run `git merge-tree --write-tree` returning clean before touching the checkout.
- **Background main checkout auto-update (`default-or-base`):** For each Space folder's main checkout (when clean, idle, and conflict-free): if on the repository's default branch, update from `origin/<branch>`; if on another branch, update from its base (`origin/<base>` when ahead of local `<base>`).
- **Daemon-backed Smart mode + frequency selector (`daemon-smart-mode`):** Move Smart mode from browser `localStorage` into daemon `app_settings` (`GET/POST /v1/git-smart-mode`) together with `autoUpdateInterval` (`'off' | '15m' | '30m' | '1h' | '4h' | '24h'`, default `'1h'`). One-time local migration imports any legacy `clowdy:smart-mode` opt-out into the local daemon. Sync both preferences through `devicePreferences` across all user devices. Group `Sync after commit and merge`, `Smart mode`, and `Background updates` together in one unified Sync card in Source Control settings.
- **Lock order invariant:** Always acquire `writeLine(place)` OUTSIDE `exclusive(store, repo)` to avoid deadlocks with `GitSwitch`, `GitBranchMerge`, and `GitRemote`.

**Assumptions**

- Every repository with an `origin` remote uses non-interactive credentials (`GitNetwork` + `WriteEnvironment`, `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`). Repositories requiring interactive prompts or unreachable remotes fail fast on fetch and are skipped quietly in background sweeps.
- Worktrees whose chats are all archived are skipped by background auto-update so `WorktreeCleanup` can reclaim them undisturbed.
- Existing daemon tests disable background `WorktreeAutoUpdate` by default in `apps/daemon/test/helpers.ts` (opt-in via `DaemonOptions.worktreeAutoUpdate`) so unrelated tests never spawn unsolicited background git fetches.

**Reuse:** `GitNetwork`, `WriteEnvironment`, `exclusive`, `writeLine`, `switchRepositoryKey`, `checkoutOf`, `operationUnderWay`, `countChanges`, `rememberFetch`, `mergeBaseOf`, `baseOf`, `defaultBranchOf`, `chatsWorkingIn` (`apps/daemon/src/git/`, `apps/daemon/src/domain/`), `WorktreeCleanup` maintenance pattern (`apps/daemon/src/maintenance/worktreeCleanup.ts`), `GitAutoSync` and `devicePreferences` patterns (`packages/app/src/`).

## Out of scope

- Automatic background pushes or rebases.
- Modifying dirty checkouts, stashing user edits automatically, or updating checkouts with active agent runs.
- Changing `Start from` default (`checkout` vs `base`); fresh `origin` fetch + safe fast-forward fixes stale `main` under both settings.

---

## Stage 1 — Daemon Smart mode and auto-update interval settings

**Depends on:** None.
**Stage task:** `CLO-1187`
**Assignment:** Thread `cht_01MB4BMHNK69NF3D8A2SYJCKSD` (in Review).

**This stage:** Adds the shared protocol types, HTTP endpoints, daemon persistence, route policy parity, `git.changed` SSE event, and `Transport`/`FixtureTransport` methods for daemon-backed Smart mode (`enabled: boolean`, default `true`) and background auto-update interval (`autoUpdateInterval: 'off' | '15m' | '30m' | '1h' | '4h' | '24h'`, default `'1h'`). Establishes the exact contract that Stage 3 (background service) and Stage 4 (settings UI and account sync) build against.

- [x] Complete
  - [x] Add `GIT_AUTO_UPDATE_INTERVALS`, `GitAutoUpdateInterval`, `DEFAULT_GIT_AUTO_UPDATE_INTERVAL`, `gitAutoUpdateIntervalSchema`, `GitSmartModeSettings`, and `GitSmartModeUpdate` to `packages/protocol/src/git.ts` and export them from `packages/protocol/src/index.ts`.
  - [x] Add `ROUTES.gitSmartMode = '/v1/git-smart-mode'` in `packages/protocol/src/api.ts`, `{ type: 'git.changed'; folderId?: FolderId; workspaceId?: WorkspaceId }` in `packages/protocol/src/events.ts`, and `git-smart-mode-get` (`memberSince: 6`) + `git-smart-mode-set` (`ownerOnly: true`) in `packages/protocol/src/backendWorkspace.ts`.
  - [x] Add `readGitSmartMode`, `writeGitSmartMode`, `readGitAutoUpdateInterval`, `writeGitAutoUpdateInterval`, and `readGitSmartModeSettings` in `apps/daemon/src/db/appSettings.ts`.
  - [x] Expose `GET /v1/git-smart-mode` and `POST /v1/git-smart-mode` in `apps/daemon/src/http/routes.ts` (including `OWNER_ONLY_CHANGES` and calling optional `services.onGitSmartModeChanged?.()`), and allowlist both in `apps/daemon/src/http/interactive-socket.ts`.
  - [x] Add `getGitSmartMode` and `setGitSmartMode` to `packages/app/src/daemon/transport.ts`, `httpTransport.ts`, `fixtureTransport.ts`, and `transportParity.test.ts`.
  - [x] Add/update focused tests in `packages/protocol/src/backendWorkspace.test.ts`, `apps/daemon/test/backend-route-drift.test.ts`, and daemon settings route tests.

**Read**

- `apps/daemon/src/db/appSettings.ts` — existing `readGitAutoSync`/`writeGitAutoSync` pattern.
- `packages/protocol/src/backendWorkspace.ts` — existing `git-auto-sync-get`/`git-auto-sync-set` and `archive-retention` entries.
- `apps/daemon/src/http/routes.ts` — existing `/v1/git-auto-sync` and `OWNER_ONLY_CHANGES`.
- `apps/daemon/src/http/interactive-socket.ts` — allowlisted routes.
- `packages/app/src/daemon/transport.ts`, `httpTransport.ts`, `fixtureTransport.ts` — `getGitAutoSync`/`setGitAutoSync` signatures.

**Files**

- `packages/protocol/src/git.ts` — add `GIT_AUTO_UPDATE_INTERVALS`, `GitAutoUpdateInterval`, `DEFAULT_GIT_AUTO_UPDATE_INTERVAL`, `gitAutoUpdateIntervalSchema`, `GitSmartModeSettings`, `GitSmartModeUpdate`.
- `packages/protocol/src/api.ts` — add `ROUTES.gitSmartMode` and route doc comments.
- `packages/protocol/src/events.ts` — add `{ type: 'git.changed'; folderId?: FolderId; workspaceId?: WorkspaceId }`.
- `packages/protocol/src/backendWorkspace.ts` — add `git-smart-mode-get` and `git-smart-mode-set`.
- `packages/protocol/src/backendWorkspace.test.ts` — cover `/v1/git-smart-mode` access policy and schema validation.
- `apps/daemon/src/db/appSettings.ts` — add `readGitSmartMode`, `writeGitSmartMode`, `readGitAutoUpdateInterval`, `writeGitAutoUpdateInterval`, `readGitSmartModeSettings`.
- `apps/daemon/src/commands/context.ts` — add optional `onGitSmartModeChanged?: () => void` on `Services`.
- `apps/daemon/src/http/routes.ts` — add `GET`/`POST /v1/git-smart-mode` and update `OWNER_ONLY_CHANGES`.
- `apps/daemon/src/http/interactive-socket.ts` — add `read('/v1/git-smart-mode')` and `write('POST', '/v1/git-smart-mode')`.
- `packages/app/src/daemon/transport.ts`, `httpTransport.ts`, `fixtureTransport.ts`, `transportParity.test.ts` — add `getGitSmartMode` and `setGitSmartMode`.

**Done when:** `/v1/git-smart-mode` persists and returns `{ enabled, autoUpdateInterval }` with migration semantics, passes `backend-route-drift` and protocol policy tests, and `Transport`/`FixtureTransport` parity tests pass.
**Verify:** `bun run test src/backendWorkspace.test.ts` (in `packages/protocol`), `bun test apps/daemon/test/backend-route-drift.test.ts --timeout 20000`, `bun run test src/daemon/transportParity.test.ts` (in `packages/app`).
**Evidence:** Pending.

---

## Stage 2 — Fresh origin base on worktree creation and checked-out default branch fast-forward

**Depends on:** None.
**Stage task:** `CLO-1186`
**Assignment:** Thread `cht_01MB4BMHPDDYMYSY1PBDPHCD8S` (in Review).

**This stage:** Fixes the root cause of stale worktrees across every creation path and keeps clean idle checked-out default branches moving forward. Adds a shared safe local fast-forward helper (`tryFastForwardLocalBranch`) that handles both unchecked-out branches and checked-out clean idle working trees, upgrades `baseCommit` and `createStandaloneWorktree` to always fetch fresh from `origin` (including for local base branches like `main`), and upgrades `GitRemote.#advanceDefaultBranch` and `GitRemote.update` to advance clean idle checked-out default branches without deadlocking.

- [x] Complete
  - [x] Add `anyChatsWorkingIn(store, path)` in `apps/daemon/src/domain/places.ts` (checks active orchestrator runs across all projects for `path`).
  - [x] Create `apps/daemon/src/git/advanceBranch.ts` with `tryFastForwardLocalBranch(...)` (handles unchecked-out fast-forward AND checked-out clean idle fast-forward with standard lock order `writeLine(target)` -> `exclusive(store, repo)`, verifying `anyChatsWorkingIn === 0`, `operationUnderWay === undefined`, `countChanges === 0`, and `git merge --ff-only --no-autostash`).
  - [x] Update `baseCommit()` in `apps/daemon/src/domain/workspaces.ts` so local base branches (e.g. `main`) also fetch their remote counterpart (`branch.<base>.remote`/`merge` or `origin/<base>`), use fresh `origin/<base>` when strictly ahead of local (`local` is ancestor of `remote`), preserve local when local has unpushed commits, and safely fast-forward local when clean and idle.
  - [x] Update `createStandaloneWorktree()` in `apps/daemon/src/domain/workspaces.ts` (and callers in `apps/daemon/src/commands/workspace.ts` and `apps/daemon/src/commands/chatMove.ts`) to receive `gitNetwork` and resolve/fetch fresh remote commits outside the repository lock before running `git worktree add` (matching `baseCommit`, while preserving explicit `sourcePath` checkout behavior).
  - [x] Update `GitRemote.sync()` (`#advanceDefaultBranch`) and `GitRemote.update()` (`#advanceUpdateBase`) in `apps/daemon/src/git/remote.ts` so advancing a checked-out default/base branch runs after releasing the current checkout's lock in standard lock order (`writeLine(target)` -> `repo`) via `tryFastForwardLocalBranch`, advancing clean idle main checkouts and clearing `baseWarning` when it succeeds.
  - [x] Add focused tests in `apps/daemon/test/chat-workspaces.test.ts` and `apps/daemon/test/git-remote.test.ts` covering: chat worktree from stale local `main` (clean main checkout -> fast-forwards local `main` + starts fresh; dirty/busy main checkout -> skips moving local `main` but still starts worktree from fresh `origin/main`; local `main` with unpushed commits -> preserves local `main`), standalone `workspace.create` fetching fresh `origin/main` and stale local `main`, and Sync/Update advancing clean idle checked-out `main` while skipping dirty/busy `main`.

**Read**

- `apps/daemon/src/domain/workspaces.ts` — `baseCommit`, `fetchBase`, `resolveBase`, `createStandaloneWorktree`, `ensureWorktree`.
- `apps/daemon/src/git/remote.ts` — `sync`, `#advanceDefaultBranch`, `update`, `#advanceUpdateBase`.
- `apps/daemon/src/git/switch.ts` — `#refuseWhileUnsettled` and lock order conventions.
- `apps/daemon/test/chat-workspaces.test.ts` and `apps/daemon/test/git-remote.test.ts` — existing test setup and helpers.

**Files**

- `apps/daemon/src/domain/places.ts` — add `anyChatsWorkingIn(store, path)`.
- `apps/daemon/src/git/advanceBranch.ts` — create: shared safe local branch fast-forward helper reused by `workspaces.ts`, `remote.ts`, and Stage 3's `worktreeAutoUpdate.ts` (cannot live in `remote.ts` or `workspaces.ts` without circular coupling).
- `apps/daemon/src/domain/workspaces.ts` — upgrade `baseCommit`, `fetchBase`, and `createStandaloneWorktree` for fresh remote fetch + local fast-forward.
- `apps/daemon/src/commands/workspace.ts` — pass `gitNetwork` to `createStandaloneWorktree`.
- `apps/daemon/src/commands/chatMove.ts` — pass `gitNetwork` to `createStandaloneWorktree` when `sourcePath` is absent.
- `apps/daemon/src/git/remote.ts` — upgrade `#advanceDefaultBranch` and `update()` post-lock fast-forward via `tryFastForwardLocalBranch`.
- `apps/daemon/test/chat-workspaces.test.ts`, `apps/daemon/test/git-remote.test.ts` — add focused tests.

**Done when:** Chat worktrees, standalone worktrees, Sync, and Update all fetch/advance cleanly according to the settled rules, never touch dirty or busy checkouts, preserve unpushed local commits, and pass all targeted daemon tests.
**Verify:** `bun test apps/daemon/test/chat-workspaces.test.ts apps/daemon/test/git-remote.test.ts --timeout 20000`.
**Evidence:** Pending.

---

## Stage 3 — Periodic background auto-update service for main checkouts and worktrees

**Depends on:** Stage 1 (`CLO-1187`), Stage 2 (`CLO-1186`).
**Stage task:** `CLO-1189`
**Assignment:** Thread `cht_01MB4C6AZWTTHFKBZ3RV17YPVJ` (in Review).

**This stage:** Builds the daemon's periodic `WorktreeAutoUpdate` maintenance service (`apps/daemon/src/maintenance/worktreeAutoUpdate.ts`) wired into `apps/daemon/src/daemon.ts`. Respects `readGitSmartMode` and `readGitAutoUpdateInterval` (default `1h`), reschedules immediately on setting changes, deduplicates `origin` fetches per repository per sweep, updates clean idle main checkouts (from `origin/<branch>` on default branch, or from base on feature branches) and active/standalone worktrees (from base, fast-forward when `ahead === 0` or conflict-free local merge commit verified via `git merge-tree --write-tree` when `ahead > 0`, never pushing), and emits `git.changed` on updated checkouts.

- [x] Complete
  - [x] Create `apps/daemon/src/maintenance/worktreeAutoUpdate.ts` (`WorktreeAutoUpdate` class with `start`, `stop`, `reconfigure`, `sweep`, `intervalMsFor(interval)`).
  - [x] Deduplicate `origin` fetch per repository (`switchRepositoryKey`) per sweep via `gitNetwork` + `WriteEnvironment` (strictly non-interactive) and call `rememberFetch(path)` on success.
  - [x] Update clean idle main checkouts (`default-or-base` rule) and ready non-archived worktrees (`merge-local` rule) using `writeLine(place)` -> `exclusive(store, repo)` lock order, `anyChatsWorkingIn === 0`, `operationUnderWay === undefined`, `countChanges === 0`, `git merge-tree --write-tree` conflict pre-check, and immediate `git merge --abort` safety net if `MERGE_HEAD` ever appears.
  - [x] After each updated checkout, forget PR cache (`services.pullRequests.forget(place)`) and emit `store.emit(project.id, { type: 'git.changed', folderId, ...(workspaceId && { workspaceId }) })`.
  - [x] Wire `WorktreeAutoUpdate` into `apps/daemon/src/daemon.ts` (`options.worktreeAutoUpdate`, `onGitSmartModeChanged: () => worktreeAutoUpdate.reconfigure()`, stop before store closes) and disable by default in `apps/daemon/test/helpers.ts` unless explicitly enabled by a test.
  - [x] Create `apps/daemon/test/worktree-auto-update.test.ts` testing: main checkout fast-forward on `main`, main checkout on feature branch merging `origin/main`, worktree fast-forward (`ahead === 0`), worktree conflict-free merge (`ahead > 0`, no push), conflict skip (via `merge-tree`, working tree untouched, no `MERGE_HEAD`), dirty checkout skip, active run skip, archived-chat worktree skip, Smart mode off / interval `'off'` skip, and `git.changed` event emission.

**Read**

- `apps/daemon/src/maintenance/worktreeCleanup.ts` — maintenance lifecycle, `AbortController`, unref'd timer, shutdown ordering.
- `apps/daemon/src/daemon.ts` — `WorktreeCleanup` wiring, `gitNetwork`, `gitEnvironment`, `services`.
- `apps/daemon/src/git/branchMerge.ts` — `#checkMerge` (`git merge-tree --write-tree`) pattern.
- `apps/daemon/src/git/advanceBranch.ts` and `apps/daemon/src/git/status.ts` — `mergeBaseOf` and safe checks.
- `apps/daemon/test/helpers.ts` — `startDaemon` helper defaults.

**Files**

- `apps/daemon/src/maintenance/worktreeAutoUpdate.ts` — create: periodic background git update maintenance service (mirrors `worktreeCleanup.ts`).
- `apps/daemon/src/daemon.ts` — instantiate, start, reconfigure, and stop `WorktreeAutoUpdate`, expose `DaemonOptions.worktreeAutoUpdate`.
- `apps/daemon/test/helpers.ts` — default `worktreeAutoUpdate: false` in test daemon helper so unrelated tests stay hermetic.
- `apps/daemon/test/worktree-auto-update.test.ts` — create: end-to-end integration tests with real local + bare-origin git repos.

**Done when:** `WorktreeAutoUpdate` sweeps cleanly under all settled safety invariants, updates conflict-free main checkouts and worktrees without ever leaving conflicts or pushing, and passes its full integration test suite.
**Verify:** `bun test apps/daemon/test/worktree-auto-update.test.ts --timeout 20000`.
**Evidence:** Pending.

---

## Stage 4 — Unified Source Control Sync/Smart settings UI, account sync, and live git refresh

**Depends on:** Stage 1 (`CLO-1187`).
**Stage task:** `CLO-1188`
**Assignment:** Thread `cht_01MB4BW43SD0PMQCRMSHQ0EWCT` (in Review).

**This stage:** Moves Smart mode to the daemon-backed client store (`gitSmartModeOf`), adds the Background updates frequency selector, groups Sync after commit and merge, Smart mode, and Background updates into one unified Sync card inside `DeviceSourceControl` on `SourceControlPage`, wires both new preferences into `devicePreferences` account sync, handles `git.changed` in `DaemonSession` for live UI refresh, updates `BranchMergeDialog`, and adds en/ru/es i18n copy.

- [x] Complete
  - [x] Create `packages/app/src/features/changes/gitSmartMode.ts` (`GitSmartMode` store + `gitSmartModeOf`, mirroring `gitAutoSync.ts`, with one-time `clowdy:smart-mode` `localStorage` migration and 404 fallback for older daemons).
  - [x] Register `gitSmartMode` and `gitAutoUpdateInterval` in `packages/app/src/stores/devicePreferences.ts`.
  - [x] Handle `{ type: 'git.changed', folderId, workspaceId }` in `packages/app/src/stores/DaemonSession.ts` to refresh `gitFactsOf(this.transport)` and `refreshFolderGit(...)`.
  - [x] Update `packages/app/src/features/changes/BranchMergeDialog.tsx` to read Smart mode from `gitSmartModeOf(transport)` (with fallback to `sourceControlPreferences.smartMode` when daemon is older/loading).
  - [x] Update `packages/app/src/features/settings/SourceControlPage.tsx` and `settingsSearchIndex.ts`: move `Smart mode` into the `DeviceSourceControl` Sync card alongside `Sync after commit and merge` and the new `Background updates` (`Select`: `Off`, `Every 15 minutes`, `Every 30 minutes`, `Every hour`, `Every 4 hours`, `Every day`, disabled when Smart mode is off).
  - [x] Add/update i18n keys in `packages/i18n/messages/desktop/{en,ru,es}.json` (no trailing periods on single-sentence UI copy).
  - [x] Update/add Vitest tests in `packages/app/src/features/settings/SettingsWindow.test.tsx`, `DeviceSettings.test.tsx`, `packages/app/src/features/changes/ChangesRemote.test.tsx`, `packages/app/src/stores/devicePreferences.test.ts`, and `packages/app/src/features/changes/gitSmartMode.test.ts`.
  - [x] Capture and inspect screenshot of Settings -> Source Control page to verify alignment, spacing, and copy.

**Read**

- `packages/app/src/features/changes/gitAutoSync.ts` — exact MobX store + legacy migration pattern.
- `packages/app/src/features/settings/SourceControlPage.tsx` — current Source Control settings layout.
- `packages/app/src/features/settings/ArchiveRetentionRow.tsx` — daemon `Select` row pattern + 404 handling.
- `packages/app/src/stores/devicePreferences.ts` — account sync registration.
- `packages/app/src/stores/DaemonSession.ts` — SSE event handling (`github.changed`, etc.).
- `DESIGN.md` — Settings layout and spacing tokens.

**Files**

- `packages/app/src/features/changes/gitSmartMode.ts` — create: MobX store for daemon Smart mode and auto-update interval (parallels `gitAutoSync.ts`).
- `packages/app/src/features/changes/gitSmartMode.test.ts` — create: unit tests for store, migration, and 404 fallback.
- `packages/app/src/features/changes/BranchMergeDialog.tsx` — read daemon-backed `gitSmartModeOf(transport)`.
- `packages/app/src/features/settings/SourceControlPage.tsx` — unify Sync, Smart mode, and Background updates into one card in `DeviceSourceControl`.
- `packages/app/src/features/settings/settingsSearchIndex.ts` — register `source-control.auto-update` and update descriptions.
- `packages/app/src/stores/devicePreferences.ts` — sync `gitSmartMode` and `gitAutoUpdateInterval`.
- `packages/app/src/stores/DaemonSession.ts` — handle `git.changed` SSE refresh.
- `packages/i18n/messages/desktop/{en,ru,es}.json` — add/update UI copy.
- `packages/app/src/features/settings/SettingsWindow.test.tsx`, `DeviceSettings.test.tsx`, `packages/app/src/features/changes/ChangesRemote.test.tsx`, `packages/app/src/stores/devicePreferences.test.ts` — update and add tests.

**Done when:** Source Control settings shows Sync after commit and merge, Smart mode, and Background updates in one clean aligned card, toggles/interval persist to daemon and sync via account preferences, `BranchMergeDialog` respects daemon Smart mode, `git.changed` refreshes UI facts, and Vitest + visual screenshot checks pass.
**Verify:** `bun run test src/features/changes/gitSmartMode.test.ts src/features/changes/ChangesRemote.test.tsx src/features/settings/SettingsWindow.test.tsx src/features/settings/DeviceSettings.test.tsx src/stores/devicePreferences.test.ts` (in `packages/app`) plus visual screenshot inspection.
**Evidence:** Pending.

---

## Integrated verification and delivery

**Verify:**
- Independent code review (`review` role, thread `cht_01MB4CMAM6S6HX6RJEM845Q4ZZ`) covering all four stages: identified 3 Major and 4 Minor defects (upstream `ownName` matching in `remoteOfLocal` and `#resolveMainTarget`, non-owner member worktree isolation + scoped `git.changed` events in `store.ts`, concurrent fetch `REF_RACE` retry across `GitRemote` and `WorktreeAutoUpdate`, `--ff` + `-c submodule.recurse=false` merge flags, `BranchMergeDialog` loading guard, `DaemonSession` `refreshFolderGit` when `folderId` is omitted, `SourceControlPage` `unsupported` guard, and `fetchBase` non-interactive `GCM_INTERACTIVE`/`prepareSshEnv`). All 7 defects were fixed by their owning stage threads with regression tests.
- Visual review of Settings -> Source Control via fixture renderer screenshots (`/tmp/source-control-sync-on.png` and `/tmp/source-control-sync-off.png`): verified unified 3-row Sync card alignment, matching right insets (`16px` select / `32px` switch), clean disabled state when Smart mode is off, and accurate copy without trailing periods.
- Targeted test suites across `packages/protocol`, `apps/daemon`, and `packages/app`, plus root `bun run lint && bun run typecheck`.
**Evidence:**
- `packages/protocol`: `bun run test src/backendWorkspace.test.ts` -> exit 0 (303/303 passed).
- `apps/daemon`: `bun test test/backend-route-drift.test.ts test/git-smart-mode-settings.test.ts test/worktree-auto-update.test.ts test/shared-device-git.test.ts --timeout 20000` -> exit 0 (39/39 passed, 1405 assertions); Stage 2 verified `chat-workspaces.test.ts` (105 passed) and `git-remote.test.ts` (97 passed) after final edits.
- `packages/app`: `bun run test src/daemon/transportParity.test.ts src/daemon/deviceBranches.test.ts src/features/changes/gitSmartMode.test.ts src/features/changes/ChangesRemote.test.tsx src/features/settings/SettingsWindow.test.tsx src/features/settings/DeviceSettings.test.tsx src/stores/devicePreferences.test.ts` -> exit 0 (272/272 passed across 7 files).
- Root: `bun run lint && bun run typecheck` -> exit 0 (15/15 lint + 16/16 typecheck).
- Limits: Full workspace test suite (`bun run test`) and Windows native runtime were not run; tests ran on macOS with real local + bare-origin git repos and Vitest/jsdom.
**Delivery:** Committed on current worktree branch `kachurun/capacitor-mobile-app` (per Keep here delivery policy).
