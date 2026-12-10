# Branch switching with managed stashes

**Goal:** Switch branches without committing or discarding local work, and make saved changes visible and recoverable.
**Tasks:** CLO-734

**Decisions**
- One Clowdy-managed stash per repository branch, independent of ordinary Git stashes. Never replace a saved stash silently.
- Dirty switching and branch creation offer leaving changes on the source branch or carrying them to the target; cancel changes nothing.
- Show the switching spinner on the target row, retaining the source checkmark until successful.
- The current branch's stash has a changed-file list, diffs, Restore and confirmed Delete stash. Restore leaves work uncommitted and removes the stash only on success.
- Include staged, unstaged and untracked files. Preserve saved data on failures and conflicts; keep existing active-run, worktree and Git-operation guards.

**Reuse:** GitSwitch and the existing per-place serialized write environment, GitFacts, BranchSwitch, PickerList and ChangesSidebar.

## Stage 1 — Safe managed stash and switch contract

**Depends on:** None.
- [x] Complete
  - [x] Durable branch-specific storage and list, diff, restore, delete contract
  - [x] Explicit dirty-switch policy and structured refusal, with real Git regression tests

**Read:** apps/daemon/AGENTS.md, packages/protocol/src/git.ts.
**Files:** apps/daemon/src/git/switch.ts, apps/daemon/src/http/routes.ts, packages/protocol/src/git.ts, packages/protocol/src/api.ts; a dedicated stash domain module if needed.
**Done when:** real repositories demonstrate both choices, restart persistence, untracked files, existing-stash refusal, safe conflict recovery, and restore/delete behavior without changing unrelated stashes.
**Verify:** focused daemon Git tests and protocol type checks.
**Commits:** `4877801f3` — managed stashes; 49 real-Git tests, scoped Biome, protocol types and diff checks passed; daemon types blocked by existing browser test errors. Windows and process-kill recovery not checked.

## Stage 2 — Switch UX and stash view

**Depends on:** Stage 1.
- [x] Complete
  - [x] Dirty-choice dialog and target-row progress; clean switching stays immediate
  - [x] Current-branch stash entry, changed files/diffs, restore and confirmed delete
  - [x] Refresh after mutations and test error states

**Read:** apps/desktop/AGENTS.md, packages/components/AGENTS.md, DESIGN.md.
**Files:** apps/desktop/src/renderer/features/changes/BranchList.tsx, SwitchReasons.tsx and BranchSwitch.ts in the same directory, ChangesSidebar.tsx, gitFacts.ts; apps/desktop/src/renderer/daemon/transport.ts, httpTransport.ts, fixtureGitBranches.ts; shared PickerPopover only as needed.
**Done when:** the picker and change sidebar demonstrate the complete flow on a real repository with a daemon; failures remain recoverable and do not imply success.
**Verify:** focused desktop tests and Electron interaction checks; integrated real repository scenario.
**Commits:** `331f4cc85` — desktop switching and stash UI; 709 focused tests passed after independent review, desktop types and scoped Biome passed. Earlier Electron fixture and real daemon scenario passed before the reviewed diff-display fix; real-Git unusual-path diff verified after fix. Two wider transport tests fail MIME assertions (baseline unverified); Windows, real pointer and full suite not checked.

## Stage 3 — Native stash diff preview

**Depends on:** Stage 2.
- [x] Complete
  - [x] Read saved file sides from the immutable stash snapshot, not current checkout or reconstructed patch
  - [x] Reuse the existing Changes diff renderer, preserving added/deleted, binary and too-large handling and file path selection
  - [x] Verify equivalent visuals and real Git stash file cases

**Read:** packages/protocol/src/git.ts, packages/file-manager/src/react/diff/DiffView.tsx, apps/daemon/src/git/changes.ts, apps/desktop/src/renderer/features/changes/DiffCard.tsx and BranchStash.tsx.
**Files:** existing stash backend/protocol, renderer transport/fixture and stash view; reuse existing file-sides semantics.
**Done when:** stashed file preview uses the same DiffView and line numbers, markers, syntax and theme as regular Changes, with safe limits and no raw patch as its primary preview.
**Verify:** focused real Git and desktop tests, type checks and Electron screenshot comparisons.
**Commits:** `593e37ecb` — native DiffView; 50 real Git and 82 focused desktop tests, desktop/protocol types, scoped lint and diff checks passed. Electron fixture screenshots visually compared. Live daemon/Electron integration, dark theme and Windows not checked; daemon types retain existing browser-test errors.
