# Clean local routed switch

Implemented after `cb9271b4b`, uncommitted, without renderer changes or an independent review.

`POST /v1/workspace-sessions/:session/spaces/:space/chats/:backendChat/git/switch-local` negotiates `chat-git-switch-local`. Strict JSON requires `{expectedPlace,branch,expectedHead,targetCommit}`. Both commits are full object IDs. No create, dirtyPolicy, remote, arbitrary path or credentials field is accepted. Old workers do not negotiate this operation.

Backend full-machine session/readable-chat/canonical-machine authorization and one-shot admission remain unchanged. Worker independently resolves the current membership and exact chat binding, compares expectedPlace and pins the descriptor. Native `GitSwitch.switchLocal` holds the existing place and repository locks. It requires an existing local ref at targetCommit, pins current HEAD, prepares the native write environment and applies native unsettled/run/clean/worktree-merge checks. After admission it repeats the pinned-ref plan and all native safety checks, then executes the synchronous final binding validator immediately before the native switch. No native dirty stash, branch creation, tracking fallback or explicit network executor is used. Already admitted operations may finish; none is replayed.

The native result reports actual HEAD/upstream, including hook warnings. Canonical project/folder/workspace identity stays the same. `ChatWorkspace.branch` remains its recorded creation/push identity; it is not reassigned from the requested branch. Existing actor-aware team push checks reject divergence from that pinned branch. Switching back to the pinned branch restores that compatibility. This prevents UI checkout switching from implicitly granting push authority to a new branch. Configured hooks/filters retain machine behavior; no sandbox/network-isolation claim is made for those programs.

## Focused verification

Only the new focused routed scenario was run: `bun test ./test/backend-chats.test.ts --timeout 20000 -t 'routed clean local switch'`, from `apps/daemon`. Final result: 1 passed, 16 assertions, exit 0. An initial fixture used folder-head metadata where a commit SHA was needed; using native status.head corrected that fixture. No broad suites or independent review were run.

The real disposable backend/enrolled worktree scenario covers active-run refusal, dirty refusal, stale HEAD/target refusal, missing-local-ref refusal, forbidden dirty-policy field, successful clean switch, unchanged workspace/push identity, local team-push guard refusal after divergence, and a granted-member switch queued behind the write line then denied on grant revocation. The resulting checkout remains unchanged after that revoke. Native unmerged-worktree and holder guards are reused in source; separate native regression suites were not rerun.

Protocol typecheck and seven-file scoped Biome passed (exit 0); diff whitespace check passed. The known daemon-wide typecheck failures outside this slice were not rerun, to respect minimal verification.

Parent integration additionally refuses a plan that would create a tracking branch if an external Git process removes the local ref between the tip check and planning. The affected focused scenario was rerun: 1 passed, 16 assertions, exit 0.

## Remaining limits

Dirty leave/carry and managed stash need recovery-side-effect admission before their first filesystem/ref write. Worktree create/open/remove require a dedicated lifecycle contract for shared chat mappings; no generic native commands are exposed. Preview remains blocked on verified listener ownership, as documented in the managed-preview contract. No renderer, Electron, full-suite, live-host, restart, commit or PR work was performed.

Tested base `485ecb59217ab47473e1f22687f40e68a17bf4c5`, plus uncommitted SHA-256:

```text
1e6dca26282cd95869d501b05a38d7dceb178d130f0803fc54a51bca1b5c14ec  packages/protocol/src/backendWorkspace.ts
2a2767a7e854459ee03b15ec58d4825d50bd405a37ceb3d66cdf669e2f335023  apps/daemon/src/backend/worker/gitActions.ts
861597778074de7eac075eda3c7c0ca90bccb3ad84a90e12209bab61e7ab3092  apps/daemon/src/backend/worker/workspace.ts
5f291b666ab4cee51915e4d04d9c835d7564a1f32c7a6bceee21c7680a4bc9a8  apps/daemon/src/backend/workspace/sessions.ts
52840b8dfb26b2a62365d55ffdaba8fdb3eba43eabdd2cf3d42419c528d6031f  apps/daemon/src/daemon.ts
9343850d133928cc9e21261a68edd269d47fb229d5c740cc82b3e6000ec67802  apps/daemon/src/git/switch.ts
a04e12fcf86100e6f798ceb3b21a56b368f29fcc76d894dc45f28e77d28975a3  apps/daemon/test/backend-chats.test.ts
```
