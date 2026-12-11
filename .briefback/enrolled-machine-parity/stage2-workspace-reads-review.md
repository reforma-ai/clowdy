# Stage 2 workspace reads: partial independent review

2026-12-11, macOS, Bun 1.4.4. Reviewed HEAD `1d07eb8b8d8201074c93f16bdf2197cd3c53972f` with the uncommitted protocol, backend workspace, server, worker and fixture paths listed in `stage2-workspace-reads-evidence.md`. No production files were changed by this review. The review is incomplete and must not be treated as approval for integration.

## Finding

`apps/daemon/src/backend/workspace/sessions.ts` reads each JSON request body with `readCapped` before checking or reserving the global, per-session and per-machine request slots. Multiple authorized requests with incomplete bodies can therefore occupy concurrent readers and up to 1 MiB each without counting against those limits. Revocation is revalidated before forwarding, but does not immediately cancel these pre-admission readers. Reserve bounded admission before reading, ensure cancellation and cleanup on abort, revocation and errors, and test those behaviors through the disposable interface. This was established by code inspection; no load or attack reproduction was run. The fix and verification remain outstanding.

## Checks in this review

- Protocol `bun run test -- src/backendWorkspace.test.ts`: exit 0, 139 passed.
- Protocol `bun run typecheck`: exit 0.
- Daemon `clowdy with-lock tests -- bun test test/backend-workspace-operations.test.ts test/backend-workspace-sessions.test.ts test/backend-worker-routes.test.ts test/backend-machine-workspace.test.ts test/backend-auth.test.ts test/backend-upgrade.test.ts --timeout 30000`: exit 0, 70 passed. Includes disposable enrolled worker, workspace, authorization and migration fixtures.
- `bunx biome check` on the nine changed protocol and daemon source/test paths: exit 0.
- `git diff --check`: exit 0.

The earlier evidence records two pre-existing failures in the wider backend tests and 18 daemon typecheck errors; those baselines were not rerun here. Long deadlines, actual load, real hosts, packaged workers, app UI and remaining scenarios in the evidence file were not checked. No full suite, restart, commit or PR was performed. Review of all requested policy, version and place semantics is not complete; `CLO-759` remains incomplete.

## Resource lifecycle fix and checks

On the same HEAD with the prior uncommitted Stage 2 paths, this review additionally changed `apps/daemon/src/backend/workspace/sessions.ts`, `apps/daemon/src/backend/workspace/wire.ts`, and `apps/daemon/test/backend-workspace-operations.test.ts`. JSON requests now reserve the existing request slot before the body read; the existing request deadline and cancellation cleanup cancel the reader and release its slot. Authorization is rechecked after the body and before forwarding. No route was added. The new capacity test uses the existing disposable fixture; the existing revocation test covers a body in flight. Expiry and worker disconnect during this specific body-read phase were not separately exercised.

- Protocol `bun run test -- src/backendWorkspace.test.ts`: exit 0, 139 passed; `bun run typecheck`: exit 0.
- Daemon `clowdy with-lock tests -- bun test test/backend-workspace-operations.test.ts test/backend-workspace-sessions.test.ts test/backend-worker-routes.test.ts test/backend-machine-workspace.test.ts test/backend-auth.test.ts test/backend-upgrade.test.ts --timeout 30000`: exit 0, 71 passed. An earlier attempt was refused because another run held the lock; the subsequent run completed.
- Daemon `bunx tsc --noEmit -p .`: exit 1, same 18 previously recorded errors in browser-electron, interactive diagnostics and desktop transport files; none in changed files.
- Scoped Biome check on the nine protocol/daemon paths: exit 0. `git diff --check`: exit 0.

The earlier finding is fixed in code with capacity and cancellation fixture coverage, subject to the specific lifecycle gaps above. The broader review remains incomplete as stated above. No commit, PR, live host or full suite.

## Parent integration

The parent checked the final finite route table, operation negotiation, native body boundary, request reservation and cancellation paths after the resource fix, and matched the reviewed desktop adapter to the same protocol revision using the source hashes in `stage2-desktop-operation-evidence.md`. The shared policy and adapter hashes match that evidence. The final daemon review recorded 71 passing focused tests and the desktop adaptation recorded 86 passing tests; the protocol's 139 tests, protocol/desktop typecheck and scoped lint passed. Git diff check passed in the integrated worktree. The broader unverified scenarios remain as documented above; accept this as an intermediate workspace read/file-service slice, not complete Stage 2.
