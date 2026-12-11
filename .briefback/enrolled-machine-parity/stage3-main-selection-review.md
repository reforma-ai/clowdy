# Stage 3 main selection review (CLO-760)

Base `5de08170b` plus the shared dirty tree, 2026-12-11. Scope: main/remote service, source, store, shared/remote and service tests. No commit.

## Defects fixed

1. `connect(id)` stopped the enrolled machine before validating the target. It now rejects unknown ids and a pending install first; the enrolled stop and generation bump happen only for a valid target.
2. `connectEnrolled` tore down the old environment before the canonical lookup and before persisting. It now resolves first (cancellable, superseded by a newer request, disconnect or SSH connect), and inside the queue persists before teardown. A refused target, lookup failure or disk-write failure leaves the working machine untouched.
3. Stop tracking used `store.enrolled`, which would name the wrong connection once persistence moved first. The opened connection id is now tracked separately; `#end` awaits the stop so a re-open of the same id cannot race it.
4. Duplicate `#stopEnrolled` in `dispose` removed; dispose also aborts a pending lookup.
5. `launch` with a persisted selection whose directory lookup returns nothing never failed (stayed connecting). It now settles failed with source none, no local fallback; superseded launches no longer overwrite status.
6. `enrolledInvalidated` now reloads windows when the source changes, so a window does not keep a stale address.

## Tests added (service.test.ts)

Refused enrolled target (mismatch and lookup error) keeps the machine without calling stop; unknown SSH id keeps enrolled; persist failure keeps the working machine; invalidation reloads windows.

## Checks

From `apps/desktop`: `clowdy with-lock tests -- bun run test -- src/main/remote` exit 0, 15 files, 341 tests; `bun run typecheck` exit 0; scoped `bunx biome check` on the owned files.

## Gaps

SSH `connect` to a `direct` transport target still ends the previous environment before failing (existing behavior). No real BackendService, startup-timeout boundary test, activation/IPC, live host, full suite or restart.
