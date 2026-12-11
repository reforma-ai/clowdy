# Stage 2 desktop composition review (CLO-759)

Revision `45763c2a23591af78086cbdc97317f313d08afae` plus uncommitted `apps/desktop/src/main/backends/service.ts` and `workspaceService.test.ts`. Single reviewer, not independent of the fixes. Concurrent backend/protocol edits in the tree were not touched and did not affect the desktop checks.

## Findings and fixes

1. **Hung backend held up credential changes (fixed).** `stopWorkspace` waits for the adapter's in-flight resolution and backend session close. Sign-out, removal, edit and browser credential replacement awaited it unbounded, so a backend that stopped answering delayed the change. The listener and streams already close synchronously and the selection epoch is bumped first, so no stale adapter can publish. The three credential paths now wait at most 3 s (`#stopWorkspaceBounded`), then proceed; cleanup keeps running. A rejected stop no longer blocks the operation. Test: removal while an open waits on a paused identity answer.
2. **Malformed selection (fixed).** `openWorkspace` created epoch/stop bookkeeping for any value, even `undefined`. It now rejects a selection without four non-empty strings before touching state. Test added.

## Reviewed, no change needed

- Identity: the resolver checks the saved backend and account before and after each async step, verifies the live identity, rereads the durable token (not the cache) and the destination, and quarantines a changed identity. Missing credential or 401/403 returns no target (revoked); other failures stay offline.
- Stale opens: the per-connection epoch plus the mutation barrier reject an open that was stopped, replaced, or overlaps remove/sign-out/edit. Overlap with an exclusive operation is also excluded by the existing queue (`#concurrent` and `#exclusive`).
- Stop paths: removal, sign-out, edit, replacement, `#disconnect` (identity quarantine, failed edit), and `dispose` all stop; replacement stops after the new credential is saved, and the adapter would revoke at its next renewal anyway.
- Isolation: state is keyed by connection id; stops and waits do not cross connections. The SSH path reuses `#target` unchanged (tunnel open, identity check). The resolver adds one control-lane identity request per open/renewal per connection; load is bounded by the adapter's renew cadence.
- Existing service/SSH behavior: `service.test.ts` passes unchanged.

## Checks

- `apps/desktop`: `clowdy with-lock tests -- bun run test -- src/main/backends/workspaceService.test.ts src/main/backends/service.test.ts src/main/backends/workspaceConnection.test.ts` exit 0, 3 files, 80 tests.
- `apps/desktop`: `bun run typecheck` exit 0.
- Root: `bunx biome check --write` on the two files, no findings; `git diff --check` clean.
- SHA-256: `service.ts` `420250272da456f0df015d5055673ed40cf961868cb283df0fe2198e3c1cc1db`; `workspaceService.test.ts` `53af18d454870287641af51cd39ab9972c384f7fa8a8e779e7a0c44b307dfff0`.

## Gaps

- The hung-backend test takes about 8 s: an exclusive operation still waits for in-flight shared requests (existing queue design), which this review did not change.
- Not run: real enrolled worker, CA-pinned HTTPS, real SSH endpoint changes, browser sign-in timing, two slow backends, packaged platforms, full suite, live hosts, app restart. `stage2-desktop-composition-evidence.md` lists earlier hashes and counts; the parent should update it.
- Nothing committed; no task status changed.
