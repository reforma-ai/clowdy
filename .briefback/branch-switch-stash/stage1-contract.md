# Stage 1 contract for Stage 2

`POST /v1/projects/:id/git/switch` retains `folderId`, optional `workspaceId`, `branch`, and optional `create: { start: 'current' | 'default' }`. It adds optional `dirtyPolicy: 'leave' | 'carry'`.

- Omit the policy for the first attempt. A dirty named branch returns HTTP 409 with `error.details.reason: 'dirty_choice_required'` and changes nothing
- `leave` saves the source branch's changes before switching
- `carry` saves them, switches, then applies the saved changes with their staged state. It removes the snapshot only after a successful apply
- Cancel sends no request
- Clean switching and switching to the current branch keep their existing behavior

`POST /v1/projects/:id/git/stash` takes `folderId`, optional `workspaceId`, and one of these bodies:

| Action fields | Result |
| --- | --- |
| `action: 'list'` | `{ stashes: Array<{ branch: string, oid: string }> }` |
| `action: 'diff', branch, oid` | `{ files: string[], diff: string }` |
| `action: 'restore', branch, oid` | `{ done: true }` |
| `action: 'delete', branch, oid` | `{ done: true }` |

All results use the existing HTTP JSON envelope. `api.projectGitStash(projectId)` builds the route. List covers all managed branch snapshots in the repository, including linked worktrees; Stage 2 selects the current branch's entry. Diff includes untracked files. Restore requires the named branch to be current, a clean checkout, and existing run, Git operation and worktree guards to pass. Delete removes the snapshot, never working files, and requires the supplied OID to match.

Stable stash refusals use HTTP 409 and `error.details.reason`:

| Reason | Client response |
| --- | --- |
| `dirty_detached_head` | Ask the user to save or commit work on a named branch first; neither dirty policy is accepted |
| `dirty_choice_required` | Offer the two dirty-switch choices |
| `stash_occupied` | Show the existing source branch stash; never replace it |
| `stash_save_failed` | Refresh stashes and changes; `oid` identifies a captured snapshot when available |
| `stash_recovery_required` | Stop retrying the save and offer manual recovery; keep the private capture directory intact |
| `stash_changed` | Refresh the stash list before retrying |
| `stash_restore_failed` | Refresh changes and stashes; retain the snapshot for recovery |
| `stash_switch_failed` | Refresh HEAD, branches, changes and stashes; the switch may already have happened |

Stash failure details include `branch`, and `oid` when a saved snapshot is available. Other refusals retain the existing error contract. Refresh after successful mutations as well. A failed carry can leave the target selected with conflict files; it does not imply rollback. The saved snapshot remains attached to the source branch.

Snapshots use dedicated Git refs. Native capture runs in a durable private Git directory under the shared Git directory, using the actual checkout index and object store; ordinary stash refs and reflogs are untouched. A captured private stash is promoted automatically on the next list/save after restart. An interruption before native Git creates its stash ref leaves working data in place and can require manual recovery of the private directory.

Stage 1 is uncommitted for parent review.

The change-count guard reads filesystem state before checking active runs and returns that count. A clean switch starts Git without another asynchronous read. For saves, the guard runs again after private capture preparation and immediately before native stash push; for restores (including carry), it runs after snapshot validation and immediately before stash apply. Carry checks a clean checkout and operation/worktree guards after the switch and its hook as well.

These checks cannot reserve the filesystem against external Git commands or atomically prevent a chat starting after the final synchronous run read. Promise scheduling and process spawn leave a small scheduling gap; the daemon serializes its own Git writes, but does not hold a run-admission lock through Git. Git's own index/ref locks remain in effect. Failures retain snapshots rather than attempting rollback. A new active run found before save leaves source work in place; one found before carry leaves the target selected and the source snapshot saved.
