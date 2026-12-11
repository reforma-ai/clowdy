# Stage 2 desktop adapter review (CLO-759)

Checked revision: `18fae4378043b6ce9d54e1dbf1200d6c3ce9213a` plus uncommitted, untracked `apps/desktop/src/main/backends/workspaceConnection.ts` and `workspaceConnection.test.ts`. Review by a single reviewer (not independent of the fixes).

## Findings and fixes

1. **Version header not exposed (fixed).** The native daemon sends `access-control-expose-headers: x-clowdy-version` on every origin response (`apps/daemon/src/http/server.ts`); the file manager reads it cross-origin (`httpFileSystem.ts`). The adapter now sets it on authorized origin responses and on preflight. Test: read response and preflight.
2. **Every upstream 401/403 revoked the connection (fixed).** The native daemon's own permission errors are 403s, so one denied path would have killed the workspace. The refusal is now passed through unchanged (status, body, allowlisted headers) and triggers one authoritative revalidation (resolver identity check, then session renew). Only a failed revalidation revokes. Revalidation is single-flight and shared with the timer; `stop()` still awaits it. Tests: native 403 keeps the connection `connected` and the session renews; backend-wide refusal still ends `revoked` and later requests get 503.
3. **Operations assumed, not negotiated (fixed).** The session had to advertise exactly the full live list. Now a session is accepted when it advertises at least one known live operation; the set is re-read at every renewal, unknown operations are ignored, and an unadvertised operation gets a local `501 {"error":"unsupported"}` without contacting the backend. A missing or expired session still returns 503 first. Test: a session with only health and snapshot.

## Reviewed, no change needed

- Session identity: backend, user and machine must equal the frozen selection; ids match a strict pattern; wrong machine ends `revoked`.
- Credential lifetime: the backend token never leaves main; a changed token, URL or CA at renewal revokes; the lease timer closes streams if renewal stalls.
- Loopback/CORS: `127.0.0.1` listener, exact Host, independent local bearer compared in constant time, only `app://clowdy` as origin, WebSocket upgrades destroyed, upstream headers rebuilt and a response-header allowlist.
- Routes: GET/PUT only through `classifyBackendWorkspaceRoute`; backend destination is fixed, no commands or arbitrary hosts. Limits: 8 concurrent, 8 MiB writes, 15 s header deadline, 60 s inactivity on finite responses, no buffering.

## Checks (all from the revision above, with the two files as modified)

- `apps/desktop`: `clowdy with-lock tests -- bun run test -- src/main/backends/workspaceConnection.test.ts src/main/backends/client.test.ts src/main/remote/connection.test.ts` — exit 0, 3 files, 80 tests (14 adapter tests); adapter file rerun after the formatter — exit 0, 14 tests.
- `apps/desktop`: `bun run typecheck` — exit 0.
- Root: `bunx biome check --write` on the two files fixed one import order; afterwards no findings. `git diff --check` — exit 0.
- SHA-256: `workspaceConnection.ts` `bd9e6bc0d2c1cc09a46794b0af6342bd2acd1104e4fba7d93617c45952d4c508`; `workspaceConnection.test.ts` `861f5325fc3225f22cf69943d51b8ee63777a55b291284604e220859173366f2`.

## Gaps

- Fixture backend only; not run against the real backend/worker, Electron renderer CORS, pinned-CA HTTPS or packaged platforms.
- A 403 revalidation lets requests continue until the renew answer arrives; the backend still refuses them authoritatively.
- The native transport still needs WebSocket routes (interactive, fs watch); the adapter refuses them. Stage 3/4 must map `HttpTransport` to the advertised SSE subset.
- Full suite, live hosts, app restart, commit and PR not done. The evidence file `stage2-desktop-adapter-evidence.md` still lists the previous hashes and the exact-operations rule; the parent should update it.
