# CLO-761: Stage 4 local Git and worktree slice: evidence

Date: 2026-12-11. Base revision `2a403a301` (branched from pushed `dcc99c52d`); the changes below are uncommitted in the shared worktree `clowdy/dev`. Concurrent desktop main/renderer changes in the same tree were neither read for this slice nor changed by it.

## What changed

The finite negotiated workspace policy now admits the ordinary local repository actions of the Changes and worktree views. Each is a typed row with a strict JSON body that both peers check, and each is negotiated like the other live operations. An older worker does not offer them, and the backend refuses an operation the session did not negotiate.

| Operation | Native route | Body admitted (strict; anything else is 400 before the machine) |
| --- | --- | --- |
| `git-viewed-set` | `POST .../git/viewed` | place, scope (`parseGitScope`), named path, revision ≤ 200 |
| `git-viewed-clear` | `DELETE .../git/viewed?folderId&workspaceId&scope&path` | query checked like `git-viewed` |
| `git-commit` | `POST .../git/commit` | place, ≤ `MAX_GIT_COMMIT_PATHS` named paths, message ≤ `MAX_GIT_MESSAGE_CHARS`, `conclude: true` optional |
| `git-discard` | `POST .../git/discard` | place, ≤ `MAX_GIT_DISCARD_PATHS` named paths |
| `git-init` | `POST .../git/init` | place |
| `git-switch` | `POST .../git/switch` | place, branch (≤ 250 characters, no control characters), `dirtyPolicy` leave/carry, `create.start` current/default |
| `git-branch-create` | `POST .../git/branch-create` | place, branch, `create.start` current/default |
| `git-branch-delete` | `POST .../git/branch-delete` | `preview` of a local branch; `delete` with a required `localCommit`, optional `localUnmerged` and `switchTo`. `remote`, `originCommit` and `originUnmerged` are refused (they push to origin) |
| `git-stash` | `POST .../git/stash` | list, files, file, diff, restore, delete of managed stashes; `oid` is 40 hex characters |
| `project-worktrees` (widened) | `GET .../worktrees?fresh&folderId&path&workspaceId` | adds the targeted fresh read the removal confirmation uses: `folderId` and `path` together, an absolute path with no `.`/`..` segments or control characters, `workspaceId` only with a path |
| `workspace-command` (widened) | `POST /v1/commands` | adds `workspace.remove`; when it has a `chatDisposition` it must name `expectedChatIds`, and each must be neither a routed chat nor related to one through the thread tree |

Other changes:

- **Deadlines.** Git writes and stash get 130 s, longer than the native 120 s commit and switch timeouts. A native write is not cancelled once it starts, so the worker must not give up before it does. Viewed marks use the 75 s slow class.
- **Backend-linked projects.** The worker's loopback call now always sends `x-clowdy-machine-workspace: 1`. A client cannot set it, because only `if-match`/`if-none-match` are forwarded. All nine repository-write routes check the header and answer the native-shaped `403 unauthorized` for a project a backend links: Git on a linked project uses the backend's team GitHub credentials (`workerGitResolver`). Native requests without the header are unchanged.
- **Unchanged native behavior.** No new confirmation was added. Dirty-tree refusal, explicit `dirtyPolicy`, `discard: true` for a dirty worktree, `expectedBranch` and `localCommit` tip pinning, active-run and checked-out-branch guards, and command `requestId` replay are all native and pass through unchanged.

Files: `packages/protocol/src/backendWorkspace.ts`, `packages/protocol/src/backendWorkspace.test.ts`, `apps/daemon/src/backend/workspace/commands.ts` (`localWorkspaceProject`, `expectedChatIds` routed check), `apps/daemon/src/http/routes.ts` (`machineRefusal` on the nine write routes), `apps/daemon/src/daemon.ts` (header), `apps/daemon/test/backend-workspace-git.test.ts` (new), `apps/daemon/test/backend-workspace-operations.test.ts`. The old assertion that a targeted worktree read is refused is replaced by refusals of a relative path and of a path without its folder.

File hashes, first 16 hex characters of SHA-256: commands.ts `1f444a7b505b7432`, daemon.ts `a2cb1dfefe987236`, routes.ts `78cf1f0fdee3bd44`, backend-workspace-git.test.ts `8e929e71f86d2d1a`, backend-workspace-operations.test.ts `485eb6eef2025fe9`, backendWorkspace.ts `5756766132d2ba10`, backendWorkspace.test.ts `cb5d1bd47392e1a7`.

## Checks run (macOS, Bun 1.4.4)

- `bunx vitest run src/backendWorkspace.test.ts` in `packages/protocol`: 218 passed. Covers route classification, admitted and refused bodies (origin deletion, remote preview, traversal paths, amend, oversize lists, unknown stash actions, arbitrary branch starts), the deadlines, and the `workspace.remove` chat-disposition rule. Refused targets include message, merge, fetch, pull, push, update, abort, sync, publish, PR create and archive, clone and its target, and the GitHub account.
- `bun test ./test/backend-workspace-git.test.ts --timeout 20000`: 7 passed, 114 assertions. Each test runs a real disposable backend, a native daemon enrolled as a machine and a session opened by the owner, against throwaway repositories under the temp folder with `GIT_CONFIG_GLOBAL=/dev/null`. The tests cover:
  - Negotiated operations.
  - Changes read equal to native. Viewed set, list and clear.
  - Commit of one file making exactly one commit, and a repeated commit equal to native's refusal with no second commit. Discard of a tracked edit and an untracked file, and a no-change discard equal to native.
  - Out-of-policy commit bodies get 400 with nothing committed.
  - Branch create, and a duplicate equal to native.
  - A dirty switch refused with 409, equal to native, nothing moved. `leave` saves a managed stash. List and diff equal to native. Restore on the wrong branch is refused and keeps the stash; restore on the right branch brings the work back. Deleting a stash that is gone is equal to native's 409.
  - Branch-delete preview equal to native. A tip that moved since the preview is refused with the branch kept. A fresh preview and delete succeeds. Origin deletion, push and merge get 400.
  - Init once, and a second init equal to native's 409.
  - `workspace.create`, then the targeted fresh read equal to native. Removing a dirty tree is refused without `discard`. A branch pinned to a moved tip is refused. The confirmed removal deletes the tree and branch. The same `requestId` replays the recorded result rather than acting again, and a new request equals native's refusal.
  - A linked project gets 403 on all nine writes with the repository untouched, while a native commit on the machine still works.
  - A removal that would archive a routed chat: 400 without `expectedChatIds`, 403 with them, tree kept.
- Together with `backend-workspace-actions`, `-operations`, `-sessions`, `-terminals`, `backend-machine-workspace`, `backend-real-adapter`, `backend-worker-routes` and `backend-terminal-wire`: 62 of 63 passed in the first run. The one failure was the old targeted-worktree refusal, now updated. After the update, `backend-workspace-git` plus `-operations` gave 16 of 16.
- Native suites for the touched routes file (`git-commit`, `git-discard`, `git-init`, `git-switch`): see the result line at the end of this file.
- `bun run typecheck`: protocol passes. Daemon has 18 errors, the recorded baseline, none in touched files.
- `bunx biome check` on all touched files: clean.

## Found, not fixed (outside this slice)

- **Native branch deletion hangs on a machine with `glab`.** `POST .../git/branch-delete` with `action: 'delete'` calls `pullRequests.forget(place)` in `finally`, which awaits `GitLabHosts.refresh()`, which runs the machine's own `glab`. On this Mac (`/opt/homebrew/bin/glab`) it did not answer, so every delete request, including immediate refusals, hung. `test/git-branch-delete.test.ts` failed 15 of 15 by timeout here at this revision, untouched by this slice. The new test injects a `Glab` with an empty `PATH`. Through a machine session the same hang would surface as a 135 s timeout. Recommendation: bound or detach the forget and refresh in that `finally`, and give the native test harness an isolated `Glab`.
- **Long `workspace.remove` can report failure after succeeding.** The command keeps the 75 s `workspace-command` deadline, but a native removal may take up to 5 minutes. In that case the client sees a failure while the removal finishes. A retry with the same `requestId` returns the recorded result, and the fresh worktree read shows the truth. Not raised here because the deadline is shared with every command.

## Remaining operations not in this slice

- **Network and credentials:** fetch, pull, push, update, abort, sync (`git/sync` SSE), clone, clone target, publish (GitHub and GitLab), pull request read and create, pull-request history and archive, origin branch deletion and origin-only preview, and branch merge (preview, merge, push, abort; local merge without push was not split out). Also GitHub and GitLab setup, sign-in, install and account reads.
- **Provider:** commit message generation (`git/message`) runs a provider agent.
- **Backend-linked projects:** all repository writes are refused there. Reads remain as before. Linked Git needs the actor-aware backend path.
- **Routed chats in unlinked projects:** a write to a place a routed chat works in is not refused (consistent with file and terminal operations). Only chat disposition by removal is guarded.
- **Cancellation:** a client cancel stops the relay, but a native write that has started completes. This is native semantics, and the response is simply not delivered.
- **Not exercised:** a granted non-owner member and revocation during a write (the session layer is shared with operations already tested), the desktop adapter and UI against these operations, Electron, packaged Linux worker, Windows paths, signing keys and hooks through the session.

## Native suites for the touched routes file

`bun test ./test/git-commit.test.ts ./test/git-discard.test.ts ./test/git-init.test.ts ./test/git-switch.test.ts --timeout 20000`: 131 of 132 passed. The failure is `git-switch` "the line of writes > lets a switch and a commit of one place follow each other and never overlap, and a switch wait for a fetch", which timed out after 20 s. It also times out on the unchanged base revision `2a403a301`, run in a throwaway detached worktree that was removed afterwards. So it is pre-existing and environment-dependent. The test calls `git/fetch`, which reaches the network path on this machine. It is likely the same machine-tool dependency as the branch-delete hang above, but this was not traced.
