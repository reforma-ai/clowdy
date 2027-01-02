# Manual stash in Source Control

Task CLO-1394. A stash temporarily removes changes from the checkout and makes them available for later restoration. GitHub Desktop uses one stash per branch in its branch-switch flow. Its commit checklist serves a separate purpose.

Clowdy already uses `ManagedStashes` in `apps/daemon/src/git/stash.ts` for the leave and carry choices when switching branches. It keeps snapshots in private repository refs. `BranchStash.tsx` already lists the current branch's snapshot and opens its diff with restore and delete actions. There is no standalone save route or control.

Manual save should use the same snapshot and include staged, unstaged, and untracked changes. The existing stash restore and delete checks also require the worktree's branch to be merged. That switching restriction does not apply to stash actions that stay on the branch. Verify with an unmerged linked worktree and both staged and unstaged edits to the same file.
