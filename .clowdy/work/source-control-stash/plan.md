# Stash changes from Source Control

CLO-1394. Use the current branch's managed stash for all uncommitted changes. Keep one snapshot per branch and refuse to overwrite it. Display and restore it through the existing stash view. Reuse the same daemon operation for direct and relayed connections.

## Save on the current branch (CLO-1396)

Add an advertised save operation in `packages/protocol/src/backendWorkspace.ts` and `apps/daemon/src/http/routes.ts`. In `apps/daemon/src/git/switch.ts`, share the existing write locks and stash implementation, verify the branch and commit before saving, and allow stash actions on unmerged worktrees. Verify the round trip, including mixed staged and unstaged content, with real Git.

## Expose save in Source Control (CLO-1395)

Wire HTTP and fixture transports to the stash model. Add Stash changes beside the existing stash entry in `packages/app/src/features/changes/BranchStash.tsx`. Check dirty, saved, and restored states using the fixture renderer and review the integrated diff.

## Verification

On macOS, all 58 Git switch and workspace tunnel tests, 316 protocol policy tests, and 78 focused app tests passed. App and daemon type checks and scoped Biome passed. The fixture renderer at 1440 and 1100 px showed aligned Source Control actions, the stash diff, and a completed restore that returned the dirty state and closed the dialog. Independent review found no data-safety blocker and caught a transient empty state after save, resolved by using the returned snapshot before refreshing.

The change uses the existing SHA-1 managed stash format. Devices on an older direct daemon may report an unsupported route. The running development app consumes the main checkout, so integration there waits for a safe point.

## Save selected rows (CLO-1397 and CLO-1398)

Use the same selection semantics as Discard. A single row or a multiselection opens a Stash action, and the Changed files heading offers Stash all changes. Commit checkboxes remain independent.

Git's path-limited stash leaves unrelated files in the checkout but stores unrelated staged entries in the stash trees. Filter the saved trees before publishing the private ref. Keep the selection with the recoverable snapshot so restarting midway uses the same filter. Test against staged, unstaged, and untracked files on both sides of the selection.

A real Git probe also showed that applying a stash with an unrelated staged and unstaged edit can remove the unrelated staging. For a dirty checkout, check for overlapping paths and apply with a temporary index. Apply the restored staging as a patch to the real index, then delete the snapshot. Keep the snapshot on failure.

Selected-stash verification on macOS: 63 daemon Git and tunnel tests, 316 protocol tests, 105 app tests, type checks, and scoped Biome passed. The independent review reproduced two Git defects. Restore now protects ignored files using the checkout's case rules. Selected save preserves staged deletions and renames by keeping their raw snapshot before clearing those paths separately. A staged deletion with a recreated file at the same path is refused because Git can save conflicting worktree and untracked entries. A failed restore keeps the stash.

Electron fixtures showed the row and heading menus at 1440 and 1100 px. Two selected rows moved into the stash, the third stayed in the changed files list, and Restore returned the two rows. The menus use the shared 30 px items with a measured 2 px gap.
