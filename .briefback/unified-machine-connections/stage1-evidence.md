# Stage 1 evidence

Task: CLO-683 (parent CLO-682)

Candidate: `b6ea2789474744735c65f757578b1451b6bc4b64` plus the uncommitted Stage 1 paths below, tested on macOS with Bun 1.4.4. The supplied plan remains untouched. No commit, app restart, `next` merge or full monorepo suite was performed.

## Behavior and settings

Desktop launches its backend with `CLOWDY_BACKEND_LOCAL=1`. The existing private HTTP endpoint and member credential discovery remain unchanged. Optional `network.json` in the same backend data directory explicitly enables an additional TLS listener. The two listeners share routes, authorization and one live worker hub. A single `stop()` closes both listeners; a failed secondary bind closes the primary listener.

The configuration validates the enabled boolean, bind address, fixed port, HTTPS origin, matching advertised port, absolute PEM paths, certificate validity period, certificate host identity and matching private key. It never disables client TLS verification. The file is read before opening the store. Invalid settings release the lock and refuse startup. Settings changes apply at backend process start; removing the file or setting `enabled: false` recovers private operation with the same data. The private endpoint is advertised only after all configured listeners bind; its optional `networkUrl` advertises the TLS origin.

The local backend README documents configuration, trust distribution, application timing and recovery. Hosted backend environment configuration remains supported. Direct is unchanged.

## Changed paths

- `apps/daemon/src/backend/network.ts` — local network settings parser and certificate validation
- `apps/daemon/src/backend/main.ts` — local mode, configuration loading and optional advertised network URL
- `apps/daemon/src/backend/server.ts` — shared handlers and worker hub across private and TLS listeners; combined shutdown
- `apps/daemon/src/backend/README.md` — local settings and recovery reference
- `apps/daemon/test/backend-network.test.ts` — disposable process and dual listener integration checks
- `apps/desktop/src/main/backends/localBackend.ts` — explicitly launch local mode while retaining environment filtering
- `apps/desktop/src/main/backends/localBackend.test.ts` — local mode override and launch expectations

All Stage 1 Read paths in the supplied plan exist; no path correction was required. `config.ts` is not an existing module; new local configuration belongs in `network.ts` beside its backend lifecycle owner.

## Verification

- `bun test apps/daemon/test/backend-network.test.ts apps/daemon/test/backend.test.ts apps/daemon/test/backend-machines.test.ts apps/daemon/test/backend-access.test.ts --timeout 20000` — 35 passed, 0 failed, 245 assertions. Covers prior backend, account/Space authorization, machine lifecycle and existing TLS worker behavior alongside the new listener integration.
- After adding shutdown assertions, `bun test apps/daemon/test/backend-network.test.ts --timeout 20000` — 13 passed, 0 failed, 38 assertions. Disposable process transitions private startup → enabled TLS → invalid settings refusal → disabled recovery, preserving backend identity, local credentials and a Space. TLS requests reject an untrusted certificate and accept an explicitly supplied CA. Dual listener checks reject invalid/reused codes, invalid bearer and unauthorized account provisioning, observe a TLS worker online from the private listener, revoke it through that listener and reject its revoked credential over TLS. Both endpoints refuse requests after the combined stop. Host mismatch, port mismatch, HTTP, URL credentials, wildcard advertised URL, missing key, mismatched key, certificate expiry (test clock advanced), and occupied TLS port are rejected.
- From `apps/desktop`, `bun run test src/main/backends/localBackend.test.ts` — 22 passed, 0 failed. An initial expected-environment assertion needed the new local-mode flag; the updated test passed.
- From `apps/daemon`, `bun run typecheck` — passed after the final source changes.
- From `apps/desktop`, `bun run typecheck` — failed at unrelated `packages/components/src/MermaidDiagram/MermaidDiagram.tsx:18` with TS2307: cannot find module `mermaid` or its type declarations. No Stage 1 diagnostic appeared; the scripts typecheck after `&&` did not run. No dependency or unrelated source change was made to work around it.
- `bunx biome check apps/daemon/src/backend/network.ts apps/daemon/src/backend/main.ts apps/daemon/src/backend/server.ts apps/daemon/test/backend-network.test.ts apps/desktop/src/main/backends/localBackend.ts apps/desktop/src/main/backends/localBackend.test.ts` — passed, six files, no fixes needed.
- `git diff --check` — passed.

The closest existing test is `backend-machines.test.ts`'s TLS worker test. It verifies one TLS listener and worker pinning. The standalone integration suite is necessary for the new two-listener shared-state boundary and the real local-mode process's persisted configuration and recovery; it does not replace the existing test.

## Remaining verification

Independent review is coordinated by the parent after this implementation handoff. Parent integration and commit remain required. Desktop typecheck needs the unrelated Mermaid dependency resolved. No live Desktop or packaged build, UI setting editor, second physical machine, external interface reachability, DNS/firewall setup, public CA chain, Windows or macOS packaged startup was checked. The tests use disposable directories, temporary loopback clients and generated test certificates; the TLS bind test listens on all IPv4 interfaces without connecting to a real external machine. Default isolation is enforced by the pinned loopback bind and verified through private process discovery, not by probing a physical LAN interface. Existing remote enrollment continues to use its prior contracts; later unified machine UI and Direct removal remain out of scope.

## Independent review

Reviewed the completed uncommitted Stage 1 diff, configuration parser, listener construction and shutdown, Desktop launch/discovery callers, worker pairing trust handling, and account/machine revocation routes. No in-scope defect or broader structural refactor was identified. The listener extraction retains one authorization service and worker hub, preserving immediate cross-listener revocation and enrollment state. No production or test edits were needed during review.

Independent checks on the same candidate:

- `bun test apps/daemon/test/backend-network.test.ts apps/daemon/test/backend.test.ts apps/daemon/test/backend-machines.test.ts apps/daemon/test/backend-access.test.ts apps/daemon/test/backend-web.test.ts --timeout 20000` — exit 0, 38 passed, 0 failed, 276 assertions. The web suite additionally checked that the shared request-handler extraction preserves static-page and API guards.
- From `apps/desktop`, `bun run test src/main/backends/localBackend.test.ts` — exit 0, 22 passed.
- From `apps/daemon`, `bun run typecheck` — exit 0.
- `bunx biome check apps/daemon/src/backend/network.ts apps/daemon/src/backend/main.ts apps/daemon/src/backend/server.ts apps/daemon/test/backend-network.test.ts apps/desktop/src/main/backends/localBackend.ts apps/desktop/src/main/backends/localBackend.test.ts` — exit 0, six files checked, no fixes.
- `git diff --check` — exit 0.

The existing reported Desktop typecheck failure was not rerun during review. Physical-machine reachability, public CA deployment, packaged startup and a UI setting editor remain outside the observed evidence. Configuration is intentionally a documented file read at backend process start; a saved change does not reconfigure a backend that Desktop reuses. No app restart, full suite or commit was performed.
