# Stage 6 evidence

CLO-688, parent CLO-682. Implemented and independently reviewed in WDHNSJDK on `89e4ea211a3c9d5d3ca62de8dc117bc1d7a6a079` plus the uncommitted paths below. Parent integrates; no commit, push, plan edit, running app restart or full suite. Final review reports zero unresolved defects. This record supersedes the incomplete first review and intermediate implementation checks.

## Delivered behavior

Settings Add backend offers SSH alongside the existing address connection. SSH uses a managed native OpenSSH forward to the backend's remote IPv4 loopback HTTP origin. It reuses native SSH configuration and keys, resolved host settings, strict tunnel arguments, app-owned known_hosts, explicit fingerprint confirmation and loopback readiness primitives. It never discovers a daemon, switches a window, executes a generic remote command or widens a listener.

Unknown host keys require an independently verified fingerprint and an exact matching rescan before connecting. Changed keys fail strict OpenSSH verification. Backend member authentication remains separate: its encrypted credential is bound to the Desktop connection id, independently of the SSH key and ephemeral local port. The remote origin, backend id and member id remain stable across reconnects. SSH requests verify backend and account identity before forwarding; mismatch quarantines the connection across restart until a matching edit or removal.

Edit preserves connection identity, Retry and subsequent requests recreate dead tunnels on demand, and removal/application shutdown close managed processes. Read operations may run concurrently while mutations exclude them. Mutation ordering prevents removed records from being restored by an older edit. Credential replacement uses a durable pending marker; failed metadata saves restore the old secret, and failed rollback keeps authorization blocked, including after restart.

Existing local and HTTPS behavior has focused regression coverage. SSH rows explain their transport and restrictions. Browser sign-in, browser administration and machine enrollment through this tunnel are unavailable; they cannot treat a remote loopback or temporary local forward as an independently reachable backend address. These restrictions do not change enrollment of an already configured remote daemon.

## Co-located backend and daemon setup

Run the existing collaboration backend on its remote private IPv4 loopback port, with its daemon's existing backend membership configured separately. This feature installs neither service. In Desktop Settings, choose Add backend, select SSH, enter the native SSH host alias/settings and the backend's remote `http://127.0.0.1:<port>` origin. Independently verify the displayed host fingerprint, confirm it in the form and provide a backend member credential. No public listener or manually maintained tunnel command is required.

First contact with a ProxyJump-only host is unsupported: the existing key scanner requires direct reachability. Untrusted proxied targets fail before scanning or sending backend credentials, and the form states the limitation. Previously trusted keys can use native ProxyJump. No live host, including max.reforma.dev, was contacted.

## Changed paths

- `apps/desktop/src/shared/backends.ts`
- `apps/desktop/src/main/backends/client.ts`
- `apps/desktop/src/main/backends/index.ts`
- `apps/desktop/src/main/backends/secrets.ts`
- `apps/desktop/src/main/backends/service.ts`
- `apps/desktop/src/main/backends/store.ts`
- `apps/desktop/src/main/backends/ssh.ts` (new)
- `apps/desktop/src/main/backends/ssh.test.ts` (new)
- `apps/desktop/src/main/index.ts`
- `apps/desktop/src/renderer/features/backends/BackendDialog.tsx`
- `apps/desktop/src/renderer/features/backends/BackendsPage.test.tsx`
- `apps/desktop/src/renderer/features/backends/BackendsPage.tsx`
- `apps/desktop/src/renderer/features/backends/PairMachine.tsx`
- `apps/desktop/src/renderer/features/backends/SharedPreferences.tsx`
- `apps/desktop/src/renderer/features/backends/backendActions.ts`
- `.briefback/unified-machine-connections/stage6-implementation.md`
- `.briefback/unified-machine-connections/stage6-review.md`
- `.briefback/unified-machine-connections/stage6-final-review.md`
- `.briefback/unified-machine-connections/stage6-evidence.md`

The parent's untracked `plan.md` was preserved unchanged.

## Final checks and independent review

Final independent reviewer ran these after its last code edit on macOS with disposable data, all exit 0:

- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends src/main/remote/ssh.test.ts src/main/remote/trust.test.ts src/renderer/features/backends` — 20 files, 329 tests passed
- `clowdy with-lock types -- bun run --cwd apps/desktop typecheck` — desktop and scripts types passed
- `bunx biome check` over the 15 changed TypeScript files above — passed
- `git diff --check` — passed; stage owner repeated it before this evidence file

Fixtures exercise real backend service/store/secret adapter/HTTP and disposable loopback endpoints with an injected native process boundary. They cover add/edit/reconnect/remove/shutdown, host trust refusal without backend credential transmission, backend/account mismatch quarantine, credential isolation, metadata-save and rollback failures, stale-startup cleanup, lifecycle ordering, request concurrency, SSH 401 status, pairing path variants, marker cleanup, and existing local/HTTPS regressions. The new SSH fixture suite is separate because existing remote connection fixtures exercise daemon discovery/window switching, which this backend contract must avoid.

The first review found edit/remove resurrection and secret overwrite on failed save. Implementation repaired both and added hostile fixtures. Fresh independent review fixed request blocking across backends, SSH authorization status, unintended HTTPS quarantine, a stale identity latch after edit, pairing path variants, pending-marker cleanup and missing UI restriction states. See `stage6-final-review.md` for the final assessment and `stage6-implementation.md` for implementation detail. Earlier failures and checks are historical, not final pass evidence.

## Gaps and integration

Not checked: a real OpenSSH server, live Electron/visual flow, installed or packaged application, Windows, two live accounts or full monorepo suite. Native-process fixtures model forwarding and exits, not OpenSSH itself. New BackendsPage and SharedPreferences restriction branches lack dedicated component tests. Each SSH operation adds a credential read and identity round trip; no performance acceptance was measured. ProxyJump-only bootstrap remains unavailable as stated above.

Code is ready for parent integration with these limits. CLO-688 is left in Review for the parent's acceptance and integration decision; no completion or commit of the parent plan is claimed here.
