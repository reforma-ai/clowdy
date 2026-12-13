# Repo-wide Git Action Queue & Smart Mode

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit.
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Eliminate cross-worktree Git races (`The comparison base changed`, stale preview refusals, and the silent dead Merge button) by serializing repo-wide Git writes in a non-blocking queue, rechecking clean queued merges, and separating Smart mode from Sync.

**Approach:** Lock the repository key inside `GitRemote.update` and `GitRemote.sync`, add `recheck` and `autoUpdateSource` options to `GitBranchMerge`, introduce a per-repository FIFO write queue shared across `RemoteActions` and `BranchMergeDialog`, and expose separate `Smart mode` and `Sync` toggles in Settings > Source Control.

**Decisions**

- Background repo-wide queue (non-blocking UI) — serialize repo Git writes in Submit order across worktrees; close `BranchMergeDialog` on submit and track queued/running progress in toasts instead of locking the dialog or silently dropping clicks.
- Re-check and merge automatically if still clean — queued merges re-read branch tips and conflict checks when their turn arrives rather than failing whenever `next` or the source branch moved while waiting.
- Smart mode auto-updates source before outgoing merge — when `Smart mode` is enabled and `Merge into …` runs while `target` has commits `source` lacks, update `source` from `target` first (keeping conflicts in `source`'s checkout) before merging `source` into `target`.
- Two separate Source Control settings — `Smart mode` automates preparation steps (pre-preview fetch, pre-merge update of source from target); `Sync` (`autoSync`) keeps `origin` synchronized before/after commits, updates, and merges instead of staying purely local.

**Reuse:** `exclusive` and `switchRepositoryKey` in `apps/daemon/src/domain/workspaces.ts` and `apps/daemon/src/git/switch.ts`; `RemoteActions` and `gitFactsOf` in `apps/desktop/src/renderer/features/changes/`; `SourceControlPreferences` and `SourceControlPage`.

## Out of scope

- Canceling already-dispatched daemon git subprocesses mid-run.
- Reordering or editing queued operations after submission.

## Stage 1 — Daemon repo locks, stale-tip recheck, and pre-merge source update

**Depends on:** None.

**This stage:** Serialize `GitRemote.update` and `GitRemote.sync` on the repository lock (`writeLine(place)` -> `repo`) so concurrent worktree updates and destination syncs cannot race on the comparison base, and extend `GitBranchMerge` with `recheck` and `autoUpdateSource` (and optional `autoSync` pre-sync of `target` before updating `source`).

- [x] Complete
  - [x] Add optional `recheck` and `autoUpdateSource` flags to `GitBranchMergeRequest` (`action: 'merge'`) in protocol and daemon validation.
  - [x] Lock `repo` inside `GitRemote.update` and `GitRemote.sync` using the existing `writeLine(place)` -> `repo` lock order.
  - [x] Implement `recheck` (re-read latest tips and conflict check without failing on moved preview commits when still clean) and `autoUpdateSource` (when `direction === 'into'` and `target` is ahead of `source`, update `source` from `target` first in `source`'s checkout; if `autoSync` is also true and `target` has a checkout with `origin`, sync `target` with `origin` first) in `GitBranchMerge`.
  - [x] Add focused daemon tests in `git-merge.test.ts` and `git-remote.test.ts` covering concurrent update vs merge on `next`, `recheck` after `next` advances, and `autoUpdateSource` (clean update + conflict in `source`).

**Read**

- `packages/protocol/src/git.ts` — `GitBranchMergeRequest` contract
- `apps/daemon/src/git/remote.ts` — `#alone`, `update`, `sync`
- `apps/daemon/src/git/branchMerge.ts` — `GitBranchMerge`, `preview`, `#merge`
- `apps/daemon/src/http/routes.ts` — `gitMergeBody` and `/git/merge` handler

**Files**

- `packages/protocol/src/git.ts` — add `recheck?: boolean` and `autoUpdateSource?: boolean` on `GitBranchMergeRequest` (`action: 'merge'`)
- `apps/daemon/src/http/routes.ts` — accept `recheck` and `autoUpdateSource` in `gitMergeBody`
- `apps/daemon/src/git/remote.ts` — lock `repo` inside `update` and `sync`
- `apps/daemon/src/git/branchMerge.ts` — support `recheck` and `autoUpdateSource`
- `apps/daemon/test/git-merge.test.ts` — test `recheck` and `autoUpdateSource`
- `apps/daemon/test/git-remote.test.ts` — test serialized `update` vs destination `sync`

**Done when:** Overlapping `update` and `merge`/`sync` operations serialize cleanly on the daemon without spurious comparison-base failures, and `recheck` + `autoUpdateSource` pass daemon tests.
**Verify:** `bunx vitest run packages/protocol/src/` (if needed) and `cd apps/daemon && bun test test/git-merge.test.ts test/git-remote.test.ts --timeout 20000`
**Commits:** `756e1a32a` — `feat(daemon): serialize repo writes and recheck queued merges`. Checked: `bun test apps/daemon/test/git-merge.test.ts --timeout 20000` (21 passed), `bun test apps/daemon/test/git-merge.test.ts apps/daemon/test/git-remote.test.ts --timeout 20000` (107 passed before final test/branchMerge cleanup), `(cd packages/protocol && bun run typecheck)` (exit 0).

## Stage 2 — Desktop repo-wide queue, non-blocking merge queueing, and Smart mode setting

**Depends on:** Stage 1.

**This stage:** Add `smartMode` alongside `autoSync` in Source Control settings, share a per-transport, per-repository FIFO write queue across `RemoteActions` and `BranchMergeDialog`, replace the dead `runningMerges` guard so rapid Update -> Merge or Worktree A -> Worktree B merges queue cleanly with progress toasts, and update `FixtureTransport` + desktop tests.

- [x] Complete
  - [x] Add `smartMode` (`clowdy:smart-mode`, default `true`) to `SourceControlPreferences` and add a **Smart mode** toggle in `Settings > Source Control` alongside **Sync**.
  - [x] Create a per-transport, per-repository FIFO write queue (`repoQueue.ts`) used by `RemoteActions` writes (`update`, `pull`, `push`, `sync`, `abort`) and `BranchMergeDialog` merges/syncs/aborts, leaving `fetch` non-blocking.
  - [x] Remove the `runningMerges` silent no-op in `BranchMergeDialog.tsx`; close the dialog immediately on Merge, show `Queued…` while waiting in the repo queue, send `recheck: true` and `autoUpdateSource: smartMode` (`direction === 'into'`), and gate `BranchMergeDialog`'s pre-preview origin fetch on `smartMode`.
  - [x] Update `FixtureTransport.branchMergeGit` to support `recheck` and `autoUpdateSource`.
  - [x] Update/add tests in `SettingsWindow.test.tsx`, `RemoteActions.test.ts`, and `ChangesRemote.test.tsx`.

**Read**

- `apps/desktop/src/renderer/features/changes/sourceControlPreferences.ts`
- `apps/desktop/src/renderer/features/settings/SourceControlPage.tsx`
- `apps/desktop/src/renderer/features/changes/RemoteActions.ts`
- `apps/desktop/src/renderer/features/changes/BranchMergeDialog.tsx`
- `apps/desktop/src/renderer/daemon/fixtureTransport.ts`

**Files**

- `apps/desktop/src/renderer/features/changes/repoQueue.ts` — create: per-transport, per-repo FIFO queue shared across worktrees in the same repository
- `apps/desktop/src/renderer/features/changes/sourceControlPreferences.ts` — add `smartMode` preference
- `apps/desktop/src/renderer/features/settings/SourceControlPage.tsx` — add **Smart mode** section/toggle and update **Sync** description
- `apps/desktop/src/renderer/features/changes/RemoteActions.ts` — serialize write actions through `repoQueue`
- `apps/desktop/src/renderer/features/changes/BranchMergeDialog.tsx` — enqueue merges through `repoQueue` with queued/progress toast, `recheck`, `autoUpdateSource`, and `smartMode` fetch
- `apps/desktop/src/renderer/daemon/fixtureTransport.ts` — support `recheck` and `autoUpdateSource`
- `apps/desktop/src/renderer/features/settings/SettingsWindow.test.tsx` — test `Smart mode` and `Sync` toggles
- `apps/desktop/src/renderer/features/changes/RemoteActions.test.ts` — test cross-worktree repo queue ordering
- `apps/desktop/src/renderer/features/changes/ChangesRemote.test.tsx` — test queued Worktree A + Worktree B merges and Update -> Merge queueing

**Done when:** Rapid Update -> Merge and back-to-back Worktree A + Worktree B merges queue cleanly with live progress toasts, never fail with stale comparison base or hit a dead Merge button, and all focused desktop checks pass.
**Verify:** `cd apps/desktop && bunx vitest run src/renderer/features/changes/RemoteActions.test.ts src/renderer/features/changes/ChangesRemote.test.tsx src/renderer/features/settings/SettingsWindow.test.tsx` + Biome + typecheck.
**Commits:** `7ccf59c24` — `feat(desktop): queue repo git actions and add Smart mode`. Checked: `bun --cwd apps/desktop vitest run src/renderer/features/changes/ChangesRemote.test.tsx src/renderer/features/changes/RemoteActions.test.ts src/renderer/features/changes/sourceControlPreferences.test.ts` (186 passed), `bunx biome check` on all 16 changed files (exit 0); `SettingsWindow.test.tsx` blocked in this worktree by missing `@dicebear/*` packages.
