# Automatic Worktree Cleanup Setting and Upgraded Daemon Cleanup

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.

**Goal:** Expose a user-configurable delay setting (`Off`, `1h`, `12h` default, `1d`, `3d`, `7d`) for automatic background worktree cleanup under Settings > Worktrees and Source control (synced across devices via `devicePreferences`), and upgrade `WorktreeCleanup` to reclaim both chat-created and standalone Clowdy worktrees by reusing the existing `assess()` integration check and shared `deleteOriginBranch()` helper.
**Feature task:** `CLO-1206` (Stage 1: `CLO-1208`, Stage 2: `CLO-1207`)

**Decisions (settled with Max)**

- **Control & options:** Dropdown (`Off`, `1 hour`, `12 hours` default, `1 day`, `3 days`, `7 days`) placed right under `Start from` in Settings > Worktrees and Settings > Source control, synced across devices via `devicePreferences`.
- **Eligibility:** Reclaim all Clowdy-managed worktrees (chat-created and standalone) once clean, idle for the configured delay (all linked chats archived and inactive for at least the delay, or standalone with no linked chats and `createdAt <= cutoff`), with no open/draft PR, no running integrated terminals, no active runs, and work integrated via ancestor, identical tree diff, `git cherry` (cherry-pick/rebase), or merged PR.
- **Reuse:** Directly reuse `assess()` (`apps/daemon/src/domain/workspaceRemoval.ts`) and share `deleteOriginBranch()` (extracted from `apps/daemon/src/commands/chat.ts`) rather than duplicating merge or origin-deletion logic.
- **What gets removed:** Worktree folder on disk + integrated local branch (skipping base/default branches, compare-and-delete pinned to checked-out commit) + `origin` branch when Source Control Sync (`readGitAutoSync`) is enabled. Archived chat history always stays intact (`ready: false`).

## Stage 1 — Protocol and daemon setting + upgraded WorktreeCleanup

**Depends on:** None.
**This stage:** Adds `/v1/worktree-cleanup` protocol schema & route policy, persists `worktreeCleanupDelay` in `app_settings`, extracts `deleteOriginBranch` for reuse, and upgrades `WorktreeCleanup` + `removeWorktree` (`idleCleanup`) to respect the delay setting, include standalone worktrees, reuse `assess()` for squash/rebase/cherry-pick/PR integration, delete the integrated local branch, and silently delete `origin` when Source Control Sync is enabled.

- [x] Complete
  - [x] Add `WORKTREE_CLEANUP_DELAYS`, `WorktreeCleanupDelay`, `DEFAULT_WORKTREE_CLEANUP_DELAY`, `worktreeCleanupDelaySchema`, `WorktreeCleanupSettings`, `worktreeCleanupUpdateSchema` in `packages/protocol/src/git.ts`, `ROUTES.worktreeCleanup` in `packages/protocol/src/api.ts`, and `worktree-cleanup-get` / `worktree-cleanup-set` in `packages/protocol/src/backendWorkspace.ts`
  - [x] Add `readWorktreeCleanupDelay` / `writeWorktreeCleanupDelay` in `apps/daemon/src/db/appSettings.ts`, wire `GET`/`POST /v1/worktree-cleanup` (owner-only) in `apps/daemon/src/http/routes.ts` & `commands/context.ts` & `daemon.ts`
  - [x] Extract `deleteOriginBranch` to `apps/daemon/src/commands/originBranch.ts` (reused by both `chat.ts` and `WorktreeCleanup`)
  - [x] Update `idleArchivedWorktree` and `removeWorktree` (`idleCleanup`) in `apps/daemon/src/domain/workspaceRemoval.ts` to include standalone worktrees, reuse `assess()` (with `pullRequests`) instead of ancestor-only `checkTidy`, delete the pinned integrated local branch, and return `origin` pin when Sync is enabled
  - [x] Update `apps/daemon/src/maintenance/worktreeCleanup.ts` to read `readWorktreeCleanupDelay`, honor `'off'`, reschedule on setting change, adjust sweep cadence for `'1h'`, and run shared `deleteOriginBranch` when `readGitAutoSync` is true
  - [x] Update `packages/protocol/src/backendWorkspace.test.ts`, `apps/daemon/test/worktree-removal.test.ts`, and `apps/daemon/test/backend-route-drift.test.ts`

**Verify:** `packages/protocol` `backendWorkspace.test.ts` (303/303) + `typecheck`; `apps/daemon` `worktree-removal.test.ts` automatic cleanup suite (16/16 including review regressions) + `backend-route-drift.test.ts` (3/3) + `chat-workspace-removal.test.ts` (43/43) + `typecheck`.

## Stage 2 — App transport, device preference sync, and Settings UI

**Depends on:** Stage 1.
**This stage:** Wires `getWorktreeCleanup` / `setWorktreeCleanup` across `Transport`, `HttpTransport`, `FixtureTransport`, `worktreeCleanupOf` store, and `devicePreferences`, adds localized `en`/`ru`/`es` strings, creates `<WorktreeCleanupRow />` placed under `<WorktreeStartRow />` in both `WorktreesPage.tsx` and `SourceControlPage.tsx`, and indexes it in `settingsSearchIndex.ts`.

- [x] Complete
  - [x] Add `getWorktreeCleanup` / `setWorktreeCleanup` to `packages/app/src/daemon/transport.ts`, `httpTransport.ts`, `fixtureTransport.ts`, `transportParity.test.ts`
  - [x] Create `packages/app/src/features/changes/worktreeCleanup.ts` (mirroring `gitSmartMode.ts`) and register `worktreeCleanupDelay` in `packages/app/src/stores/devicePreferences.ts`
  - [x] Add `en`, `ru`, `es` copy in `packages/i18n/messages/desktop/{en,ru,es}.json` and rebuild `packages/i18n`
  - [x] Create `packages/app/src/features/settings/WorktreeCleanupRow.tsx` (and tests), render it right under `<WorktreeStartRow />` in `WorktreesPage.tsx` and `SourceControlPage.tsx`, and add it to `settingsSearchIndex.ts`
  - [x] Visually verify Settings > Worktrees and Settings > Source control screenshots and run independent code review

**Verify:** `packages/app` focused tests (`WorktreeCleanupRow.test.tsx`, `WorktreeStartRow.test.tsx`, `devicePreferences.test.ts`, `transportParity.test.ts`: 24/24; `SettingsWindow.test.tsx`, `DeviceSettings.test.tsx`: 47/47) + `typecheck` + `biome check` + visual screenshot inspection (light Worktrees + dark Source control) + independent code review (`cht_01MB4K746C5W12D8N9HJTRKRP7`, all 3 findings fixed and covered by regression tests).
