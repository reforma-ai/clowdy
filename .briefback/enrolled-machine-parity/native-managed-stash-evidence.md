# Native managed stash slice

Implemented through existing native Git handler/service and centralized workspace authorization. No parallel worker stash implementation or generic command forwarding.

## Finite contract

All are POST under `/v1/workspace-sessions/:session/spaces/:space/chats/:backendChat/git/`, with separately negotiated capabilities and strict JSON:

- `stash-inspect`: `{expectedPlace,action:'list'}` or native file/files/diff fields (`branch,oid`, plus path for file). Read class, stable public managed refs only; never runs recovery
- `stash-recover`: `{expectedPlace,expectedHead}`. Queued mutation; native list handler explicitly recovers interrupted snapshots then lists them
- `stash-restore` and `stash-delete`: `{expectedPlace,expectedHead,branch,oid}`. Exact confirmed snapshot; restore requires the saved branch to be current and native clean/unsettled checks

Existing full-trust session/readable-chat/canonical-place policy applies. Expected IDs/refs are stale preconditions, not authority. Actor-aware network actions remain separate; no credentials or remote Git operation is introduced. Ordinary native behavior and linked-project machine guards are unchanged. Old peers do not advertise these capabilities.

The dispatcher maps to the existing `/git/stash` native handler and existing GitSwitch/ManagedStashes primitives. Native place and repository locks remain in charge. Context inspection uses recovery-on-read false, so list/find/require cannot update refs or delete recovery files. Mutating context requires expected HEAD and one-shot admission before explicit recovery. Recovery update-ref/removal and restore/delete call a synchronous context/active-run guard before effects. Restore repeats native safety and expected HEAD/current branch, and re-requires the confirmed snapshot after awaited validation before applying it. Native partial-restore errors remain intact. Admission failure cannot recover, restore or delete anything. Already admitted work may finish; none is replayed.

## Focused evidence

One integrated scenario command: `bun test ./test/backend-chats.test.ts --timeout 20000 -t 'routed managed stash inspection'` from apps/daemon. Final result: 1 passed, 19 assertions, exit 0.

The real disposable routed worktree fixture seeds an interrupted snapshot using real Git objects and native recovery files. Stable inspection leaves files/refs untouched; wrong HEAD refuses recovery; explicit recovery publishes the snapshot and removes recovery files. File inspection and restore work; stale OID refuses. Queued granted-member deletion after revoke refuses and preserves the snapshot. Owner deletion succeeds. A hostile primitive case removes the snapshot ref during awaited validation: restore now refuses without applying the saved file.

The first focused scenario passed before review with 17 assertions. Review found the stale-snapshot race during restore validation; it was fixed and the same scenario rerun with the hostile case, yielding 19 assertions. This was a focused defect-driven rerun, not a broader gate. Combined critical source review then passed.

Protocol typecheck passed. Eight changed files passed scoped Biome and diff whitespace checks. Daemon typecheck exits 1 with existing outside-path errors in browser-electron tests and imported desktop transport/filesystem types; no changed-path diagnostics. Native no-context regression suites, renderer wiring and other platforms were not separately exercised.

## Remaining

Dirty switch save/carry/leave is not exposed. It must admit before recovery-directory creation and hold one operation across save, switch, restore and cleanup while preserving pinned branch/push identity. Managed stash recovery is repository-wide; stable inspection intentionally does not expose unpublished interrupted snapshots until explicit recovery. Shared-worktree removal and other lifecycle commands remain outside this slice. No arbitrary native commands, personal credential fallback, Electron, full suite, live host, restart, staging, commit or PR.

Tested base `091447a84f7715d9ded22ab2c9d4abbdc536d99b` plus uncommitted SHA-256:

```text
a4b198462152e96737700d56e854faec603d8ab145f49483d81907674573ad54  packages/protocol/src/backendWorkspace.ts
49d4a86f91cbd1725a36913af9573bd0979fe77405c6560bdc32319e4060df99  apps/daemon/src/backend/worker/workspace.ts
8c1d84cc14cd037f9021a4f6b57e38d029faa8f092f43e8a2d223d46de05fe18  apps/daemon/src/backend/workspace/sessions.ts
d6f2df597b9e7bd13aee3756ae2500e744785b9ee7e423d277b62e2103ab2233  apps/daemon/src/http/workspaceDispatch.ts
702eead0d3ceae5fd46fb59c2211fe7586b9b196d6d3c6bb19493ca969199cf6  apps/daemon/src/http/routes.ts
711d89a62529af98adb43ac1859b0e789cdb46cf0f1f142020a8e5489f7a4202  apps/daemon/src/git/stash.ts
ecd2a3ab40df95d11f2b9098a92cc6ffe638c2d858a752d6f63efe21bdddfc82  apps/daemon/src/git/switch.ts
222c793ec70148142d60c9205857ebd6391cb650aa06996516cb177b1afde55d  apps/daemon/test/backend-chats.test.ts
```
