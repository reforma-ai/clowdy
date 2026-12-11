# Stage 6 implementation candidate

CLO-688, based on `89e4ea211`, with uncommitted changes in the shared WDHNSJDK checkout. Parent owns final evidence, independent review and integration. No commit, push, plan change, app restart or live host access was performed.

## Contract and behavior

`BackendRemoteInput` accepts optional `ssh: { host, user?, port?, identityFile? }`, an explicitly confirmed `fingerprint`, and an existing connection `id` for an edit. `BackendConnection` and the durable backend store retain SSH metadata. Existing addRemote IPC/preload forwarding carries this additive contract without introducing another bridge or generic remote operation.

The durable URL is the remote backend's `http://127.0.0.1:port` origin. Only main knows the ephemeral local tunnel URL. Connection id, backend id, account id and encrypted secret filename do not depend on that port. SSH credentials remain in native OpenSSH configuration, keys and agent. Backend credentials remain in BackendSecrets, encrypted independently.

BackendTunnels reuses resolveHost, native runner, strict tunnel arguments, KnownHosts fingerprint confirmation, loopback allocation and unauthenticated HTTP readiness probing. It does not discover a daemon, switch windows, execute remote shell commands or change listener configuration. Unknown hosts produce a fingerprint without sending a backend credential; the user verifies it independently and enters it in the form. Confirmation rescans and requires the exact key. Changed trusted keys fail in strict OpenSSH. Alias configuration, native identity files and ProxyJump settings are preserved; configured extra forwards are refused by the existing resolver.

Settings Add backend selects HTTPS or SSH. SSH uses the member credential flow; the host may be a native SSH config alias. The existing Rename action opens SSH editing fields for SSH records; the id is preserved. Retry and subsequent backend requests recreate a dead tunnel on a fresh local port. Removal and application will-quit close managed processes. This is demand-driven reconnect, without a background reconnect timer.

Before forwarding an SSH backend operation, main checks identity through the current tunnel against the stored backend and account. Mismatch sets both an in-memory latch and durable identityRejected flag; later ordinary requests and Retry cannot restore authorization. Tunnel exit aborts requests carrying that generation's signal. Browser sign-in and administration explicitly reject SSH records rather than opening remote loopback on the local machine. Sign-out revocation uses the verified tunnel. Machine pairing creation and this-computer enrollment are refused over SSH, so neither the remote loopback origin nor the ephemeral local forward becomes a daemon worker endpoint.

## Changed paths

- `apps/desktop/src/shared/backends.ts`
- `apps/desktop/src/main/backends/client.ts`
- `apps/desktop/src/main/backends/index.ts`
- `apps/desktop/src/main/backends/service.ts`
- `apps/desktop/src/main/backends/store.ts`
- `apps/desktop/src/main/backends/secrets.ts`
- `apps/desktop/src/main/backends/ssh.ts` (new)
- `apps/desktop/src/main/backends/ssh.test.ts` (new)
- `apps/desktop/src/main/index.ts`
- `apps/desktop/src/renderer/features/backends/BackendDialog.tsx`
- `apps/desktop/src/renderer/features/backends/BackendsPage.test.tsx`
- `apps/desktop/src/renderer/features/backends/PairMachine.tsx`
- `apps/desktop/src/renderer/features/backends/backendActions.ts`
- This evidence note

Parent's untracked `plan.md` is preserved.

## Checks observed

All commands ran in this worktree on macOS with disposable fixture data. Final focused tests and typechecks used Clowdy command locks.

- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends src/main/remote/ssh.test.ts src/main/remote/trust.test.ts src/renderer/features/backends`: exit 0, 20 files, 317 tests passed
- `clowdy with-lock types -- bun run --cwd apps/desktop typecheck`: exit 0, renderer/main TypeScript and desktop scripts
- `bunx biome check` over all 12 changed TypeScript files listed above: exit 0, no fixes required in final run
- `git diff --check`: exit 0

New backend-tunnel tests exercise a disposable loopback HTTP backend behind an injected native-process runner. They cover unknown/misconfirmed host rejection before backend authentication, verified add/reconnect/remove/shutdown, stable durable endpoint and identity, SSH host refusal without credential transmission, backend/account mismatch rejection across later operations with durable quarantine, browser/enrollment refusal, and edit identity preservation. Existing BackendsPage suite is extended for SSH selection and credential submission without browser sign-in. Existing backend/local/HTTPS, SSH argument and trust suites provide regression coverage.

The standalone ssh.test.ts is needed because the nearest remote/connection suite tests daemon discovery and window switching, which this contract must not invoke. Existing backend service fixtures do not model a native tunnel process and loopback forward. Tests use the real BackendService, store, encrypted secrets adapter, HTTP client and tunnel manager; only the native process boundary is disposable.

## Co-located setup and remaining gaps

An existing remote collaboration backend should listen on its private IPv4 loopback port. Its daemon may run on the same host with its existing backend membership; this Desktop connection does not install either service or enroll that daemon. In Settings choose SSH, enter the host alias and the remote loopback HTTP origin, obtain and independently verify the host fingerprint, then supply the backend member credential. No public backend listener or terminal tunnel command is needed. Native SSH config supplies alternate users, ports, keys and jump hosts.

Important incomplete edge: initial key discovery still uses the existing direct ssh-keyscan primitive. A target reachable only through ProxyJump cannot bootstrap its key through the jump with this implementation; an already trusted reachable target can use native ProxyJump. Do not claim full jump-only first-contact support. A narrowly scoped proxied key-discovery design and disposable acceptance are still needed to finish that requirement.

No real OpenSSH server, live Electron visual flow, installed application, Windows, physical host, packaged startup or two-account live backend was checked. The runner fixture models process exits and forwarded HTTP behavior, not OpenSSH itself. No independent review has run in this thread; parent arranges it. Concurrent edit/remove/request races deserve particular review because backend service lifecycle operations are not all serialized. No full monorepo suite ran. CLO-688 remains In progress and this is a partial candidate until the remaining transport edge and review are resolved.

## Review repairs and final candidate

This section supersedes the earlier partial-candidate status and concurrency concerns. Parent explicitly narrowed ProxyJump completion to a clear limitation rather than a new scanner. Independent re-review is still the parent's gate; CLO-688 is not marked Done.

All backend mutations, startup checks, retries, administration operations and forwarded member requests now share one service operation queue. Public wrappers enter it once; private implementations call private helpers without re-entering. Browser authorization runs outside the queue while waiting for the user, then queues only its save. Mutations cancel pending browser flows and invalidate their captured service revision; stale completion cannot replace a removed or edited account. Sign-in also refuses an existing connection's backend/account mismatch. Removal and sign-out cancel a flow without waiting for its queued save from inside the lock, avoiding nested-lock deadlocks. A request completes before a later edit can replace its tunnel or credential; a queued request after removal fails before dispatch.

Shutdown closes admission, invalidates browser completion, aborts HTTP transport and managed tunnels, and rejects queued operations. An in-flight edit checks shutdown before credential persistence and metadata commit. The service always checks durable credential availability before forwarding remote operations instead of bypassing interrupted-update state with its token cache.

Credential replacement creates a durable pending-update marker before touching the encrypted secret. Successful metadata save or successful rollback clears it. Failed rollback leaves it in place, deletes cached authorization and attempts durable quarantine and secret removal. Even when quarantine metadata cannot be written, future credential reads fail closed on the marker, including after process restart. Existing encrypted-secret ownership and native SSH credentials remain separate.

BackendTunnels retains the reviewer's conditional cleanup: an older failed startup closes only its own current entry. The new public-interface fixture cancels an older startup during readiness, establishes a newer tunnel for the same id, then lets the older operation fail; the newer URL and live generation survive.

Untrusted proxied configurations now fail with an explicit direct-reachability requirement before key scanning or backend authentication. The SSH form states that first contact needs direct reachability and jump-only hosts are unsupported. Existing trusted keys may still use native ProxyJump; no bypass or proxied scanner was added.

Seven added hostile cases extend the existing SSH fixture suite: edit/remove/request ordering without resurrection, real metadata rename failure with old account and secret restored, stale startup cleanup, shutdown with queued mutation, failed credential rollback quarantine, proxied first-contact rejection, and ordered edit/rename/sign-out/request behavior. The real metadata failure temporarily replaces the disposable connections.json pathname with a directory so ConnectionStore's atomic rename fails, then restores and reloads the old metadata. The rollback-failure case separately injects store/keychain failures at their dependencies. Existing sign-in fixtures remain in the complete focused selection.

Final checks on the current shared candidate (macOS, disposable fixtures):

- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends src/main/remote/ssh.test.ts src/main/remote/trust.test.ts src/renderer/features/backends`: exit 0, 20 files, 324 tests passed
- `clowdy with-lock types -- bun run --cwd apps/desktop typecheck`: exit 0
- `bunx biome check` on all 13 changed TypeScript paths in the changed-path list: exit 0, no fixes required
- `git diff --check`: exit 0

An intermediate focused run failed because the first queue refactor temporarily duplicated a private leave helper name; this was corrected before all final checks. Subsequent gates passed. No live host, native SSH server, app restart, visual/packaged/Windows check, full suite, plan edit or commit was performed. The remaining gate is independent review and the previously documented live/platform acceptance, not a known unresolved in-scope defect.
