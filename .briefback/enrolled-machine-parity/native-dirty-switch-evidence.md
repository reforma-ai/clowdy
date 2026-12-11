# Native routed dirty switching

Implemented after managed stash integration `827121bbc`, uncommitted. No renderer edits or parallel switch implementation.

## Contract and native reuse

New negotiated `chat-git-switch-dirty`: POST `/v1/workspace-sessions/:session/spaces/:space/chats/:backendChat/git/switch-dirty`, strict `{expectedPlace,expectedHead,targetCommit,branch,dirtyPolicy:'leave'|'carry'}`. The existing clean switch operation/schema remains unchanged for earlier peers. No create, remote, arbitrary path or native command fields are accepted.

Centralized dispatch maps to the existing native `/git/switch` handler with canonical context and its native queued admission. `switchLocal` delegates dirty requests to the existing `#switchLocked` leave/carry sequence under the native place and repository locks. It pins source HEAD AND branch plus the existing local target tip before/after admission, rejecting tracking/create fallback. Native active-run, in-progress, holder and unmerged-worktree checks remain in force.

Stash lookup before admission is stable and does not recover. Admission precedes any explicit recovery, recovery-directory creation, ref update or save. Guarded recovery and the existing native save/switch/restore paths are reused. Further side effects revalidate canonical context and active work. Before switching, pinned source/target and native safety are checked again; carry checks target ref/checkout before restore. No request is replayed. Post-checkout warnings, partial restore and stash_switch_failed metadata retain native behavior and the snapshot needed for recovery. Already admitted work may finish or report partial failure under those native rules.

Workspace identity and recorded creation/push branch are not reassigned from the checkout request. Team push remains actor-aware and refuses divergence from its pinned branch. No personal credential fallback or explicit network Git is introduced. Hooks/filters retain machine configuration, without a sandbox guarantee.

## Focused evidence

One grouped scenario: `bun test ./test/backend-chats.test.ts --timeout 20000 -t 'routed dirty switch'` from apps/daemon: 1 passed, 19 assertions, exit 0.

Real disposable backend/enrolled routed worktree: native active-run and stale-target refusal, leave saves changes under the source branch and switches to a clean target, existing clean switch returns to source, native stash restore restores its file, carry moves changes to the target and removes the saved snapshot. Creation/push branch metadata stays pinned. A granted-member dirty switch queued behind the native write line is revoked before admission; checkout/file remain unchanged and no stash appears.

Protocol typecheck, seven-file scoped Biome and diff whitespace checks passed. Daemon typecheck exits 1 with existing outside-path errors in browser-electron tests and imported desktop transport/filesystem types; no changed-path diagnostics. Combined critical source review passed: no concrete authority, first-effect or ref-transition regression. Native hook-failure/partial-restore suites were not rerun; their original implementation is reused rather than independently exercised here.

No Electron, full suite, live host, restart, staging, commit or PR. Renderer dirty-choice wiring and shared-worktree lifecycle are separate work. Preview HTTPS/HMR/cookie limits remain unchanged.

Tested base `0a747d408207812f0c33a0cc015fcbd414f1ec32` plus uncommitted SHA-256:

```text
ddaeaa6f8219f462ce347bdd87372b24a636701a020335a9ea9b9f7a654f73a7  packages/protocol/src/backendWorkspace.ts
39b08c27d126c5f50693f3e729f46035721d2aa06ca3eb2034cb2caec819ab1b  apps/daemon/src/backend/worker/workspace.ts
a10abc12d3189593673a5f77550bac36da7de1d319a2a0328d07eb9e42e3aed8  apps/daemon/src/backend/workspace/sessions.ts
0d78b77b8cc8119e3943e9d3f3b61c431af8abcc912cae64b5b41f82b3ceb2c6  apps/daemon/src/http/workspaceDispatch.ts
6c2205fb14a910af7150a03f8813592d0ca6a022f800b78088619b1efc8712e8  apps/daemon/src/http/routes.ts
82d5b5f8964789499a6563d0eb43ae53a142d5efeaa52d3013d73ce5aebe64d1  apps/daemon/src/git/switch.ts
c2adfb42587cc25f5caed2ccf93665ba1ce8187343f47f427f4f0ed4b3ca0cff  apps/daemon/test/backend-chats.test.ts
```
