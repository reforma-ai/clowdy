# Source Control, ProjectInfo, and Worktree SSOT

**Epic:** `CLO-937`

## Goal

Eliminate duplicated client-side caches and asymmetric refresh paths for Git, `ProjectInfo`, and worktree comparison state across local and enrolled remote daemons so the left sidebar, right Info/Changes panels, and Settings stay synchronized from a single source of truth per transport.

## Architecture & Decisions

1. **Per-transport `ProjectsInfoStore` (`projectsInfoOf(transport)`):**
   - One store per `Transport` holds `ProjectInfo` per `projectId` (preserving object identity via `keepEqual`) plus same-turn coalescing for `getProjectsInfo`.
   - `useFolderGit` (`FolderGitStore`), `useProjectsInfo`, and `useEnrolledBindingsData` (`infoByDaemon`) all read from `projectsInfoOf(transport)` instead of three separate caches.
   - `useEnrolledBindingsData` subscribes `infoByDaemon` to `onFolderGitRefresh` through `projectsInfoOf(binding.transport)` so enrolled remote daemons update `branch`, `workspaces`, and `exists` alongside `worktreesByDaemon`.

2. **Per-transport `GitFacts` + `WorktreeCache` comparison SSOT:**
   - Track monotonic read sequence (`statusSeq` on `PlaceFacts`, `worktreesSeq` on `WorktreeCache` project reads) so whichever store performed the fresher read drives `comparisonAhead` and `branch` in `WorktreeCardHeader`, `FolderCheckoutBadge`, and `BranchPullRequestBadge`.
   - When `GitFacts` updates `status` (e.g. `watch()` every 4s during an agent run, `refresh()`, or `refreshStatus()`), the left sidebar immediately reflects the fresher `ahead` count and `branch` even before `getProjectWorktrees` runs.

3. **Complete mutation refresh wiring & same-turn deduplication:**
   - `DeleteBranchDialog` calls `refreshFolderGit` alongside `gitFactsOf(transport).refreshFolder`.
   - `discardChanges` and worktree mutations (`CreateWorktreeDialog`, `FolderWorktreesList`, `worktreeActions`, `confirmTidyWorktrees`) trigger `GitFacts` refresh where relevant without redundant double-fetches when callers already refresh both.

## Stages

- [x] **Stage 1 (`CLO-940`)**: Unify `ProjectInfo` into per-transport SSOT store and wire enrolled daemons (`projectsInfoStore.ts`, `useFolderGit.ts`, `useProjectsInfo.ts`, `useSpaceBindingsData.ts`) — commit `a6e4daef5`
- [x] **Stage 2 (`CLO-939`)**: Unify `WorktreeCache` `comparisonAhead` and branch state with `GitFacts` SSOT (`gitFacts.ts`, `worktreeCache.ts`, `WorktreeCardHeader.tsx`, `FolderCheckoutBadge.tsx`) — commit `898357513`
- [x] **Stage 3 (`CLO-938`, depends on `CLO-940`, `CLO-939`)**: Close remaining mutation refresh gaps (`DeleteBranchDialog.tsx`, `discardChanges.ts`, worktree dialogs/actions) and verify end-to-end — commit `9d2ceade6`
