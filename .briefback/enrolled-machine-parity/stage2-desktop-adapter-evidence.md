# Stage 2 desktop workspace adapter

Task: `CLO-759`. Base revision: `1efebb7939d76a2d30887424795339f1cadb12cf`. Tested as uncommitted additions in the shared `clowdy/dev` worktree, 2026-12-11. Concurrent backend/protocol changes belong to the parent and streaming reviewer.

## Adapter contract

`apps/desktop/src/main/backends/workspaceConnection.ts` exports `WorkspaceConnection`, `WorkspaceSelection`, `WorkspaceConnectionOptions` and `WorkspaceConnectionStatus`.

The constructor copies and freezes `{ connectionId, backendId, userId, machineId }`. Its main-only `resolve(selection)` dependency must resolve that exact saved connection/account, validate its current identity and return its current `BackendTarget` with decrypted credential and pinned CA (including the existing backend SSH tunnel endpoint where applicable). Returning undefined means removed access. This dependency is trusted main composition, never IPC input or a renderer-supplied destination. Backend session creation is the authoritative grant check; the session must match backend, account and machine identities and advertise exactly the live operations.

`start()` binds one ephemeral IPv4 loopback listener and opens the session. `address` returns the existing `DaemonAddress` shape with a new independent random local bearer. Only this address/bearer may go to a future window. Backend credentials, CA, session and resolver remain main-owned. `status` and the optional status callback report idle, connecting, connected, offline or revoked. `reconnect()` reopens an offline session, without replaying requests. `stop()` aborts streams and lease calls, closes the listener, waits for pending lifecycle work and attempts session DELETE with a two-second deadline. A stopped object cannot be restarted.

Session paths use authenticated POST `/v1/machines/:machineId/workspace-sessions`, POST `/v1/workspace-sessions/:id/renew` and DELETE `/v1/workspace-sessions/:id`. Renewal runs every ten seconds (earlier for a shorter lease). A separate expiry timer closes streams even if renewal stalls. Credential, destination or CA change at renewal revokes this object; composition must create a new one for a newly selected identity. Offline renewal/expiry abort streams and retry session creation after one second, keeping the same loopback address. Authorization refusal stays revoked; no local fallback exists.

Each native request must pass `classifyBackendWorkspaceRoute` and the current live-operation list. Admitted operations are health, snapshot, events, file list/read/write and SSE watch. The mapped path is `/v1/workspace-sessions/:id/<native suffix>`. GET and PUT only; no destination parameter, interactive socket, terminal, command or preview route. Eight concurrent upstream requests maximum, eight MiB per write; Node streams carry backpressure without buffering whole files. Requests wait at most 15 seconds for response headers; finite responses have a 60-second local inactivity timeout. No redirects are followed.

The listener requires its exact `127.0.0.1:port` Host and its local bearer, with absent Origin for native clients or exact `app://clowdy`. Browser preflight admits only that origin, classified methods/routes and the supported request header names. WebSocket upgrades are closed. Upstream request headers are freshly constructed: backend authentication/protocol plus If-Match, If-None-Match and Last-Event-ID. Response status/body and the backend's six allowlisted headers are preserved; cookies and backend credentials cannot pass. Upstream 401/403 revokes the connection while preserving the refusal response.

## Verification

The closest existing tests are `main/remote/connection.test.ts` (SSH lifecycle) and `main/backends/client.test.ts` (buffered backend JSON exchanges). Neither supplies a workspace listener/session or byte streams, so the new `workspaceConnection.test.ts` uses its own disposable HTTP fixture with authenticated session creation and native read/write/SSE endpoints. It does not start Electron or contact live hosts.

Observed checks before the final review fixes: three focused files passed, 76 tests, exit 0. They demonstrated read/write bytes, native conflict status/body, immediate SSE bytes and Last-Event-ID, cancellation and DELETE on stop, local-token isolation, origin rejection, disallowed route/path rejection, wrong-machine refusal, lease renewal, offline stream closure and reconnect on the same address, and access removal. Review identified preflight, refusal-body, cleanup-wait and stale-maintenance defects; these were corrected. Added preflight and refusal-body assertions after review.

Desktop `bun run typecheck` passed (exit 0), including renderer/main and scripts, after the review lifecycle changes. Scoped `bunx biome check` on the two new files and `git diff --check` passed (exit 0). Shared test lock refusals during concurrent daemon checks were coordination refusals, not failing tests. Final checks are recorded below.

## Integration still required

Stage 3 must compose `resolve` with BackendService's existing durable credential/identity checks, own each connection's stop on sign-out/removal/switch, and explicitly select its address through the remote lifecycle. Nothing imports or activates this adapter today. Local and SSH implementations are untouched.

Current `HttpTransport` uses interactive WebSockets and filesystem-watch WebSockets; the backend currently supports SSE only. This adapter deliberately refuses those unsupported routes. Stage 3/4 must negotiate the live subset and connect the existing transport to the SSE session capabilities before activating a workspace. No claim of full renderer compatibility or surface parity is made.

These desktop tests use a fixture backend, not the real enrolled-worker backend. The separate streaming evidence covers that backend boundary; a combined desktop adapter → real disposable backend/worker acceptance run remains for integration. Pinned-CA HTTPS, browser/Electron CORS behavior, packaged platforms, network stalls, write-size boundary saturation, and lifecycle race timing beyond focused coverage remain unverified. No app restart, task-status change, backend/renderer/protocol/plan edit, commit or PR was performed.

Final verification after review fixes:

- From `apps/desktop`: `clowdy with-lock tests -- bun run test -- src/main/backends/workspaceConnection.test.ts src/main/remote/connection.test.ts src/main/backends/client.test.ts` — exit 0, 3 files and 77 tests passed (11 adapter tests, plus existing SSH and backend client coverage)
- From `apps/desktop`: `bun run typecheck` — exit 0
- From root: `bunx biome check apps/desktop/src/main/backends/workspaceConnection.ts apps/desktop/src/main/backends/workspaceConnection.test.ts` — exit 0, no fixes
- From root: `git diff --check` — exit 0
- Root `bun run typecheck` also ran: exit 1 in the daemon, with the same 18 errors documented by streaming evidence in browser-electron, interactive-execution-diagnostics and renderer imports under daemon compilation; no adapter diagnostics. Desktop's own complete typecheck passed separately

The independent review reported the four defects described above. Fixes and final verification were performed by the author; the reviewer did not run a second pass. No backend contract files were changed by this work.

Tested source SHA-256:

- `workspaceConnection.ts`: `2d1debe4a0d8d06857bed5266d5444c485d57d69fc06d7d7861b0b4150171887`
- `workspaceConnection.test.ts`: `dc7b3a926ed168e3cfe29ff35084c4cf608c3a334bf2b5da6b64344a7810bbba`

## Superseding independent review

The final candidate and hashes are in `stage2-desktop-adapter-review.md`. It negotiates the advertised known subset on open and renewal, returns 501 for unadvertised operations, exposes the file version header to the app origin, and revalidates the backend session after a native 401/403 rather than assuming revocation. The independent reviewer verified 80 focused desktop tests, desktop typecheck and scoped lint. This supersedes the original exact-operations rule, refusal behavior, check counts and source hashes above. The adapter remains dormant until integration.
