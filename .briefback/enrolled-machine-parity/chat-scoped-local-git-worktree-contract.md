# Remaining local Git and worktree contract

Source research after server integration `1a6439cb7`, 2026-12-11. No source changes or behavior execution in this turn. This proposes the next finite capabilities for full-workspace owner/granted users with readable routed chats. Scoped-member policy is unchanged.

## Priority and smallest safe slices

1. Local branch create and local delete preview/delete, initially excluding deletion of the checked-out branch
2. Clean-tree switch to an existing local branch, with native active-run, worktree/base and holder checks
3. Managed stash inspection with an explicit recovery policy, then restore/delete and dirty-switch carry/leave
4. Exact bound-worktree information and comparison-base update, followed by separately designed create/open/remove lifecycle

These all use a new chat-addressed namespace below the existing authorized full-machine session. Keep native linked-project route refusal intact. Reuse current binding resolution and one-shot backend admission; never turn on arbitrary native project routes or use client-local IDs as targets. Git hooks/filters remain machine configured under full trust. “Local” excludes explicit application network operations; it does not promise sandboxed execution of hooks or partial-clone object access.

## Finite proposed operations

Let `G = /v1/workspace-sessions/:session/spaces/:space/chats/:backendChat/git`. Writes require the existing strict `expectedPlace`, derived independently and compared at admission. Every capability negotiates separately. Reuse native bounded branch names, object IDs, dirty-policy enums and result/errors.

| Operation | Proposed method/path/body beyond expectedPlace | Conditions |
| --- | --- | --- |
| `chat-git-branch-create` | POST `G/branch-create`, `{branch,create:{start:'current'|'default'},expectedHead}` | Local `git branch --no-track`; resolve existing local/cached default commit under locks; no fetch, remote ref deletion or branch switching |
| `chat-git-branch-delete-preview` | POST `G/branch-delete-preview`, `{branch}` (read plus canonical binding; expectedPlace may pin confirmation context) | Return native local tip, merge warning and holder information; preview authorizes nothing |
| `chat-git-branch-delete` | POST `G/branch-delete`, `{branch,localCommit,localUnmerged?:true}` | Reject current/held branch initially; require exact preview tip and native unmerged confirmation. Reject `originCommit`, `originUnmerged`, `switchTo` and arbitrary force flags |
| `chat-git-switch-local` | POST `G/switch-local`, `{branch,expectedHead}` | Existing local ref only, clean tree only initially. No remote-only tracking branch, create option or implicit stash. Preserve native worktree merge/base and active-run refusal |
| `chat-git-stash-list/file/files/diff` | Separate finite paths using native `{branch,oid,path?}` fields | Current native list performs recovery writes; cannot expose it as an ordinary read unchanged |
| `chat-git-stash-restore` | POST `G/stash-restore`, `{branch,oid,expectedHead}` | Exact managed snapshot, currently checked-out saved branch, native clean/unsettled checks; preserve partial-restore error semantics |
| `chat-git-stash-delete` | POST `G/stash-delete`, `{branch,oid}` | Explicit snapshot deletion confirmation; ref is repository-wide, not only this worktree |
| `chat-worktree-info` | GET chat namespace `/worktree` | Bound workspace only; native targeted Git read, no arbitrary path or sibling selector |
| `chat-worktree-comparison-base` | POST chat namespace `/worktree/comparison-base`, `{baseBranch}` | Exact bound workspace and expectedPlace; native branch validation; compare/check synchronously before DB mutation and emit all affected native chat updates |

Branch refs and managed stashes are shared by linked worktrees. These are explicit repository operations anchored to the selected chat's canonical repository, not claims that each worktree owns isolated refs. Full-machine trust supports this scope, but UI confirmations must say which repository/branch is affected and when other chats share the worktree. `expectedHead` and localCommit are stale-action guards, never authority. HEAD changes while admission waits must cause conflict rather than silently selecting a new branch base.

## Owning sources and required native prerequisites

`apps/daemon/src/git/switch.ts` owns `GitSwitch.switch/createBranch/deleteBranch/stash`. It takes both the selected place write line and repository-common lock (`switchRepositoryKey`). Add admission inside those existing locks, not around the service. An outer lock that reacquires the same lock would deadlock. Ref reads, environment setup and native checks remain asynchronous; repeat stale checks after admission, then execute a synchronous final membership/binding validator immediately before the first side effect. Backend admission remains start linearization; no replay after dropped responses.

`createBranch` already resolves a commit then runs `git branch --no-track`. It needs an optional native admission callback immediately before `runProgram`, with HEAD/base/target-ref checks repeated after admission. Preserve errors if local or cached origin branch already has that name. Explicit fetching is absent from this method; do not add fallback if the cached base cannot resolve.

`deleteBranch/#deleteLocked` combines local deletion, possible checkout switching and remote deletion. Reuse preview and native holder/merge/tip checks, but expose a strict local-only subset. The remote path calls `#network.run` and `git push --force-with-lease ... :ref`; it must remain unreachable. Initial local deletion should reject `plan.switchTo`, rather than silently invoking a larger switch+stash operation. Admission precedes `git branch -D`; exact local tip must still match afterward. Later support for current-branch deletion must explicitly admit the entire compound switch/delete operation before its first side effect.

`#plan` accepts local and cached origin-only refs; its origin-only switch creates a tracking branch locally without fetching. The recommended first `switch-local` rejects that extra behavior to make scope and expected branch explicit. Native `#refuseWhileUnsettled` checks active runs last, after async Git work; inserting an admission await after it requires repeating that safety check before the final synchronous mapping validator. Do not drop the check to make an unmerged routed worktree switch possible.

`apps/daemon/src/backend/worker/github.ts` pins team push to `chat.workspace.branch`, not merely actual HEAD. Switching the checkout can therefore cause subsequent team push to refuse. Do not rewrite that recorded branch from a caller claim or fall back to machine credentials. Before exposing switching, either retain explicit push-disabled status after divergence or define an actor-authorized branch reassociation. That is an identity/lifecycle decision, not grounds to weaken push checks.

## Managed stash prerequisite

`apps/daemon/src/git/stash.ts` stores private refs in `refs/clowdy/stashes/` and recovery files under the Git common directory. `ManagedStashes.list()` calls `recover()`, which can `update-ref` and remove private recovery directories. `find/require` call list too. A superficially read-only stash request can therefore mutate before any new admission hook.

Choose one explicit approach before implementation: split nonmutating inspection from recovery, exposing only stable recovered snapshots to the read namespace; or treat recovery as an admitted mutation under both native locks and make every dependent call use that same admitted operation. Prefer the split for predictable read behavior. Do not call today's `list/require` before admission and label it a pure read.

`save()` creates directories, writes recovery configuration and may update refs before its existing `beforeMutation` hook. Admission must precede that first side effect, not only `git stash push`. Recovery/cleanup after partial failure belongs to an already admitted operation. `restore` calls stash apply then removes its ref; preserve index/clean-tree checks and exact branch/OID revalidation. `remove` must validate the expected OID immediately before `update-ref -d`. Dirty switch leave/carry invokes save/restore and must share one admitted operation, with each later safety check retained. This is larger than merely adding an optional callback to the public `GitSwitch.stash` method.

## Worktree lifecycle boundary

`apps/daemon/src/commands/workspace.ts` exposes native open/create/remove/comparison-base. The generic machine command route remains blocked for linked projects (`backend/workspace/commands.ts`). Do not lift that policy.

`domain/workspaces.ts:createStandaloneWorktree` mutates a new worktree outside the selected chat's existing place: it reserves a DB row, invokes Git, and performs setup. Its shown path resolves an already available base; other preparation paths (`ensureWorktree`, `prepareWorkspace`, `resolveBase`/`fetchBase`) can explicitly fetch remote bases. A “no network” route must select a fixed already-local base and never fall into those fetch paths or treat a fetch failure as permission to use native credentials. Setup commands are additional machine-side execution and need their existing policy preserved.

`workspace.open` accepts a path and may register/share an existing worktree. A routed version needs a worker-produced candidate ID from a canonical repository listing, followed by exact membership verification; never accept an arbitrary client path. Creation/opening does not move the backend chat: machine/folder binding remains fixed, and reassociating a chat's workspace needs an explicit separate lifecycle operation.

`domain/workspaceRemoval.ts` and `commands/workspace.ts` cover worktree removal, optional branch removal, expected chat IDs, archives/deletes, attachment/workflow cleanup and busy checks. Removing the current routed worktree invalidates its binding and can affect multiple backend chats. This requires backend actor authorization for every affected backend chat, exact confirmed participant IDs, post-wait revalidation and coordinated link/transcript lifecycle. A simple native `workspace.remove` forwarding route is unsafe. Defer until that dedicated contract exists.

Comparison-base update is smaller: it changes shared workspace metadata and emits updates to every native chat using it; it does not relocate the place or authorize network access. Keep its branch name validation, exact workspace association and shared-state confirmation.

## Checks for the next implementation slices

Use disposable real repositories/worktrees. For branch create/delete: owner/granted, scoped/private/wrong place denied, native linked route unchanged, queued revoke, changed HEAD/tip while admission waits, checked-out sibling branch refusal, unmerged confirmation and no remote credential executor call. Verify a lost response never repeats deletion/creation. For local switch: clean/dirty, active run, unmerged worktree, holder, changed target/ref and pinned team push refusal after divergence. For stash: interrupted recovery and first-side-effect admission, exact branch/OID, partial restoration and no sibling file changes. For lifecycle: all affected backend chats and mappings must remain coherent after partial failure.

No tests, Electron, live host, restart, full suite, commit or PR in this research turn. Source paths were inspected; proposals above are not implemented or behavior-verified. Managed preview is documented separately in `chat-scoped-managed-preview-contract.md`.
