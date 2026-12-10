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
- [ ] Complete
  - [ ] Durable branch-specific storage and list, diff, restore, delete contract
  - [ ] Explicit dirty-switch policy and structured refusal, with real Git regression tests

**Read:** apps/daemon/AGENTS.md, packages/protocol/src/git.ts.
**Files:** apps/daemon/src/git/switch.ts, apps/daemon/src/http/routes.ts, packages/protocol/src/git.ts, packages/protocol/src/api.ts; a dedicated stash domain module if needed.
**Done when:** real repositories demonstrate both choices, restart persistence, untracked files, existing-stash refusal, safe conflict recovery, and restore/delete behavior without changing unrelated stashes.
**Verify:** focused daemon Git tests and protocol type checks.
**Commits:** None yet.

## Stage 2 — Switch UX and stash view

**Depends on:** Stage 1.
- [ ] Complete
  - [ ] Dirty-choice dialog and target-row progress; clean switching stays immediate
  - [ ] Current-branch stash entry, changed files/diffs, restore and confirmed delete
  - [ ] Refresh after mutations and test error states

**Read:** apps/desktop/AGENTS.md, packages/components/AGENTS.md, DESIGN.md.
**Files:** apps/desktop/src/renderer/features/changes/BranchList.tsx, SwitchReasons.tsx and BranchSwitch.ts in the same directory, ChangesSidebar.tsx, gitFacts.ts; apps/desktop/src/renderer/daemon/transport.ts, httpTransport.ts, fixtureGitBranches.ts; shared PickerPopover only as needed.
**Done when:** the picker and change sidebar demonstrate the complete flow on a real repository with a daemon; failures remain recoverable and do not imply success.
**Verify:** focused desktop tests and Electron interaction checks; integrated real repository scenario.
**Commits:** None yet.
