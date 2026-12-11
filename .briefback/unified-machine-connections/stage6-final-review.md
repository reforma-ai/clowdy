# Stage 6 final independent review (CLO-688)

Candidate: `89e4ea211` plus the uncommitted Stage 6 files in this checkout. No commit, no live host, no restart, no full suite, no plan edit.

## Assessment

The stage does what the brief asks: a backend-only native OpenSSH tunnel to the remote loopback backend, explicit fingerprint trust (rescan and exact match, strict OpenSSH afterwards), native SSH key/config, the backend credential encrypted on its own, a connection/account id that does not depend on the local port, and no daemon or window switching or generic relay. Local and HTTPS paths are kept, except for the quarantine change below, which this review narrowed back to SSH.

The previous reviewer's two defects are repaired and verified in code and tests: edit/remove can no longer resurrect a record (all mutations, sign-out and sign-in saves share one queue; edits read `existing` inside it), and a failed metadata save restores the previous credential, with a durable pending marker that fails closed when rollback fails. Trace of reentrancy found no nested lock: private `#` helpers never call a queued public method, and sign-in cancellation inside a queued operation is `void`, not awaited.

## Fixed in this review

1. **Head-of-line blocking.** `request`, `retry` and `start` ran in the exclusive queue, so one slow or dead backend (an SSH tunnel start can take 15 s resolve plus about 22 s of readiness polling) froze every request, including those to the local backend. They now run through `#concurrent`: beside each other, never across an exclusive operation. Ordering guarantees are unchanged (a request finishes before a later edit/remove; one queued after them runs after).
2. **Expired credential over SSH looked like a dead host.** A 401 from the identity check in `#target` was reported as `unreachable`; it now reports `unauthorized` (status 401), as for HTTPS.
3. **HTTPS behaviour change.** The periodic check set a permanent durable quarantine for HTTPS connections too, and added an account check. It is back to the previous transient message for HTTPS; the latch applies to SSH connections only.
4. **Edit left a stale latch.** An edit that matched the stored backend and account cleared the durable flag but not the in-memory latch, so the connection stayed blocked until restart. The latch is now cleared with the save.
5. **Pairings guard bypass.** Only the exact `/v1/pairings` path was refused over SSH; a trailing slash or case variant went through. The comparison is now normalised like `REFUSED_PATHS`.
6. **Orphaned `.pending` marker** after removing a connection whose credential update was interrupted. Removal now deletes it.
7. **Restrictions in the UI** (`BackendsPage.tsx`, `SharedPreferences.tsx`, `PairMachine.tsx`): for SSH rows, browser Sign in is hidden, Manage backend is disabled with the reason "Browser administration is unavailable over SSH", Web administration in shared preferences is hidden, the edit action is labelled Edit, the row says "via SSH host", and the Machines page states that enrollment is unavailable over SSH. Cleaned the dead `if (!token)` branch in `#target`.

Five regression tests added to `ssh.test.ts` (slow request vs other request and edit, SSH 401, pairings variants, edit ends quarantine, marker removal).

## Checks (macOS, disposable fixtures, after the final edit)

- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends src/main/remote/ssh.test.ts src/main/remote/trust.test.ts src/renderer/features/backends`: exit 0, 20 files, 329 tests
- `clowdy with-lock types -- bun run --cwd apps/desktop typecheck`: exit 0 (an earlier run exited 1 on a type error in my edit, fixed)
- `bunx biome check` on the 15 changed TypeScript paths: exit 0
- `git diff --check`: exit 0

## Unresolved

Defects: 0.

Known limits, unchanged and documented: first contact cannot bootstrap a ProxyJump-only host (stated in the form and rejected before any scan or credential); already trusted keys may use native ProxyJump. Browser sign-in, administration and machine enrollment over the tunnel are refused on purpose.

Gaps: every SSH request does a credential read and an identity round trip before forwarding (accepted cost of the fail-closed design). Quarantine ends only by a matching edit or removal. Not checked: real OpenSSH server, Electron visual flow, packaged app, Windows, two live accounts, full suite. The new `BackendsPage.tsx`/`SharedPreferences.tsx` UI branches have no component test.
