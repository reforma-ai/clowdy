# Stage 2 backend intermediate evidence

2026-12-11, macOS, Bun 1.4.4. Base revision: `3927a1bcf3424b4c21ef56a81a27a4a9112feb63`.

This is a partial route-policy contract, not an implemented workspace session or completed CLO-759. No backend or worker production behavior changed. No public connection endpoint, forwarding service, listener, credential transfer or desktop adapter was added. The route classifier is currently unused by production code. It is ready for review as an intermediate contract; it must not be advertised as live worker capability.

## Exact implemented interface

`packages/protocol/src/backendWorkspace.ts`, exported from the package root:

- `BackendWorkspaceOperation = 'health' | 'snapshot' | 'events' | 'terminal-stream'`
- `BackendWorkspaceTransport = 'http' | 'sse' | 'websocket'`
- `BackendWorkspaceRoute = { operation: BackendWorkspaceOperation; transport: BackendWorkspaceTransport; target: string }`
- `classifyBackendWorkspaceRoute(method: unknown, target: unknown, transport: unknown): BackendWorkspaceRoute | null`

Only GET is accepted. HTTP supports `/v1/health` and `/v1/snapshot`, without queries. SSE supports `/v1/events` with optional unique `cursor` (nonnegative safe integer) and `projectId` (1–200 ASCII letters, digits, underscores or hyphens). WebSocket supports `/v1/terminals/:id/stream` with the same identifier alphabet and no query. Input is capped at 4096 characters. Route validation precedes URL normalization. Absolute URLs, fragments, whitespace, backslashes, doubled slashes, encoded path segments, dot segments, unknown queries, unknown routes, wrong methods and wrong transport classes return null.

The classifier deliberately denies `/v1/commands`, `/v1/interactive`, backend-worker administration, browser control and managed previews. An interactive socket cannot be admitted just by checking its opening path: every nested request and command needs its own finite policy. This initial list is not sufficient for workspace parity. File requests and file-watch sockets are not implemented in this slice.

## Grant and session lifecycle

Stage 1 grants remain unchanged. The classifier conveys no authority, member identity, backend account rights, ownership or live support. It cannot replace `BackendMachines.authorizeWorkspace` on a currently authenticated member.

There is no implemented session lifecycle in this slice: no open/close endpoint, lease, actor binding, disconnect cleanup, stream cancellation, revocation hooks, periodic credential validation, reconnect handshake, bounded data frames, backpressure or session audit events. Existing backend scoped chats and durable worker operations are unchanged. In particular, do not place workspace writes into the existing worker durable outbox: its reconnect replay behavior is unsuitable for non-idempotent workspace operations.

## Checks

All checks ran on the base revision plus the new classifier/test and index export. The parent-owned plan modification and existing untracked security review documents were left untouched.

| Command | Observed result |
| --- | --- |
| `bun run test -- src/backendWorkspace.test.ts` in `packages/protocol` | Exit 0; 25 passed |
| `bun run typecheck` in `packages/protocol` | Exit 0 |
| `bunx biome check packages/protocol/src/backendWorkspace.ts packages/protocol/src/backendWorkspace.test.ts packages/protocol/src/index.ts` | Exit 0; 3 files checked |
| `bun test test/backend-machine-workspace.test.ts test/backend-auth.test.ts test/backend-worker-routes.test.ts --timeout 20000` in `apps/daemon` | Exit 0; 32 passed, 0 failed, 229 assertions |
| `bun run typecheck` in `apps/daemon` | Exit 1; 18 errors in browser-electron and interactive-execution-diagnostics tests and desktop renderer transport files; same paths and count recorded in Stage 1 evidence; no error in new files |

The closest protocol suite, `api.test.ts`, checks route builders. The new suite checks admission policy, so it has separate scenarios for allowed operations, transport mismatch, unavailable administrative/interactive operations, route identity, query bounds and methods. Checks were self-reviewed; no independent review occurred in this slice.

## Remaining integration

The requested backend/worker implementation remains outstanding. It needs a separate ephemeral outbound worker channel bound to its enrolled machine; a fixed local daemon service adapter; authenticated client session endpoints; repeated member credential and workspace authorization checks; immediate invalidation on access/credential/account/enrollment changes; bounded HTTP/SSE and WebSocket traffic; current-worker capability advertisement independent of grants; and access-only auditing. Expand the explicit operation policy with tests before supporting additional workspace routes. Keep application owner administration separate. Desktop main integration remains the parent's later work.

No disposable workspace transport or real worker round trip was run because neither exists in this slice. Existing fixture tests do not establish that new sessions or streams work. No full suite, live host, app restart, commit or PR was performed. CLO-759 remains In progress.

# Read-only vertical pilot (supersedes the implementation status above)

Continued 2026-12-11 on the same base `3927a1bcf3424b4c21ef56a81a27a4a9112feb63`, with uncommitted changes in `packages/protocol/src/{backendWorkspace,backend,index}.ts`, new protocol policy tests, `apps/daemon/src/backend/{server,workspacePilot}.ts`, `apps/daemon/src/backend/worker/{worker,workspacePilot}.ts`, `apps/daemon/src/daemon.ts`, and `apps/daemon/test/backend-workspace-pilot.test.ts`. Prior check results above are historical, scoped to the earlier classifier-only candidate. No plan or security-review documents were edited by this worker.

## Running public interface

All native backend client requests use the existing bearer credential and `x-clowdy-backend-protocol: 1`; existing origin/host guards apply.

- `POST /v1/machines/:machineId/workspace-sessions`, no body: returns `BackendWorkspacePilotSession` (`id`, `backendId`, `machineId`, `userId`, `expiresAt`, `operations`). `BackendWorkspacePilotOperation = 'health' | 'snapshot'`. The same credential that opens a session must use it. A session ID alone has no authority.
- `GET /v1/workspace-sessions/:id/health` and `GET /v1/workspace-sessions/:id/snapshot`: return the corresponding native daemon JSON. These are bounded JSON reads, not streaming endpoints. Unsupported operations do not route to the daemon.
- `DELETE /v1/workspace-sessions/:id`: closes a valid session for that exact credential, returning `{ ok: true }`. Removed sessions answer not_found on subsequent use.
- A worker alone opens outbound WebSocket `/v1/workspace-worker/connect` with its enrolled worker bearer and protocol header. This is separate from `/v1/worker/connect`; no durable request or outbox behavior changed.
- `BackendWorkerOptions.workspaceRead?: WorkspacePilotRead` is supplied by the owning daemon only. `WorkspacePilotRead(operation: 'health' | 'snapshot', signal: AbortSignal): Promise<unknown>` calls the daemon's own fixed loopback listener with its private local token. Remote messages cannot provide a destination, target URL, headers, port, token or command. Redirects are refused. JSON read size is capped before parsing.

Wire handshake: backend sends `{ type: 'bound', backendId, machineId }`; worker checks both enrollment identities and answers `{ type: 'ready', backendId, machineId, operations: ['health', 'snapshot'] }`. Read frames are `{ type: 'read', id, backendId, machineId, operation }`. Worker result is `{ type: 'result', id, ok: true, value }` or `{ type: 'result', id, ok: false }`. Backend cancellation is `{ type: 'cancel', id, backendId, machineId }`. Both worker and backend validate their side's identity and operation policy. Ready capability is live, socket-specific state; persisted workspace grants do not imply support. No terminal operation is offered by this pilot, even though the earlier classifier recognizes its route.

## Session and resource behavior

`WorkspacePilot` in the backend binds each session to the exact member credential, backend machine, authenticated worker socket and a fixed 30-second expiry. Every open/read/result calls `BackendMachines.authorizeWorkspace` after current credential authentication. A 250 ms sweep repeats member and worker credential validation and workspace authorization; removal cancels pending reads. Worker credential revocation, account disable, unpair and eligibility/grant changes are therefore observed within that interval under normal event-loop scheduling. Credential rotation does not silently transfer an old session to a new credential.

The backend limits all sessions to 64 and pending reads to 32. The worker admits at most 8 active reads, 4096-character incoming frames, a 5-second abort deadline and 1 MiB outgoing frames. The local response reader caps raw JSON bytes at 900,000. Backend WebSocket ingress also uses the existing 1 MiB ceiling. Oversized or malformed messages close the pilot peer rather than invoking another service.

Peer replacement or close drops that peer's sessions and rejects pending requests. Worker disconnect/stop aborts local reads. A cancelled read is not retried; reconnect after 500 ms establishes fresh capability state, and clients must open a new session. The worker membership lifecycle closes this extra connection on token/URL/CA changes or membership removal. Backend shutdown closes pilot peers and clears its sweep. Explicit DELETE releases a client session; otherwise the short lease bounds abandoned HTTP-client sessions. There is no persistent client socket whose disconnect can be observed across requests.

Open and close audit events are `machine.workspace-session-opened` and `machine.workspace-session-closed`, containing machine/session identifiers and the backend actor only. No token, workspace content or response body is audited. Denied opens currently use the existing request error handling without a new denial audit event.

## Observed checks for this pilot

- `bun test test/backend-workspace-pilot.test.ts test/backend-worker-routes.test.ts test/backend-machine-workspace.test.ts test/backend-auth.test.ts --timeout 20000` in `apps/daemon`: exit 0, **36 passed, 0 failed, 252 assertions**. Disposable native daemon and backend instances only. The pilot's four scenarios compare actual native health/snapshot JSON through the enrolled connection, accept a regular explicit member grant, deny scoped-only and administrator access, deny using another credential's session, close revoked sessions without restoring them on re-grant, revoke the member credential, rotate the worker credential, reconnect and explicitly close the replacement session.
- `bun run typecheck` in `apps/daemon`: exit 1, the same 18 errors in previously recorded browser/interactive tests and desktop transport files; none in pilot files.
- `bun run typecheck` in `packages/protocol`: exit 0 after adding `BackendWorkspacePilotSession` and `BackendWorkspacePilotOperation`.
- `bunx biome check` on the ten changed protocol/daemon source and test paths: exit 0, ten files checked.

The nearest existing integration test is `backend-worker-routes.test.ts`, which pairs the disposable native daemon but exercises membership/link APIs. The new suite exercises the separate pilot session and daemon data roundtrip. Self-reviewed only; parent independent review remains necessary.

## Still outstanding

CLO-759 is not complete. Events/SSE, file reads, file-watch sockets, terminal streams, interactive request classification, writes, desktop main integration and packaged-worker acceptance remain unimplemented. No general route forwarding is provided. This pilot currently audits successful opens/closes only. Natural 30-second expiry, slow-reader pressure, concurrent cap saturation, malformed worker results, account disable during a pending native read, abrupt network loss and every individual Stage 1 revocation trigger were not separately exercised end-to-end in this pilot; existing authorization tests cover grant rules, not pilot stream behavior. No long-lived stream exists to test.

No full suite, live host, running-app restart, commit or PR was performed. The parent-owned plan and existing security review files remain untouched. Parent review and integration are pending.

Final focused rerun after the session return type and local redirect refusal changes: `bun test test/backend-workspace-pilot.test.ts --timeout 20000` in `apps/daemon`, exit 0, **4 passed, 0 failed, 23 assertions** (11.30 seconds). The earlier 36-test check predates those two small changes; this rerun checks the affected native pilot path.
