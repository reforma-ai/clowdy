# Stage 2 streaming and file operations evidence

2026-12-11, macOS, Bun 1.4.4. Base revision `1efebb793` (pushed), uncommitted changes listed below. Built on the read-only pilot: the pilot's JSON read path is replaced by one streamed channel on the same separate worker socket. There is no second transport. Self-reviewed only; parent independent review is pending. `CLO-759` stays In progress.

## Changed paths

- `packages/protocol/src/backendWorkspace.ts`, `packages/protocol/src/backendWorkspace.test.ts`: route policy extended, session contract renamed
- `apps/daemon/src/backend/workspace/wire.ts` (new): frame codec, credit flow control, shared limits
- `apps/daemon/src/backend/workspace/sessions.ts` (new, replaces `apps/daemon/src/backend/workspacePilot.ts`, deleted)
- `apps/daemon/src/backend/worker/workspace.ts` (new, replaces `apps/daemon/src/backend/worker/workspacePilot.ts`, deleted)
- `apps/daemon/src/backend/worker/worker.ts`: option `workspaceRead` → `workspaceFetch`
- `apps/daemon/src/daemon.ts`: fixed loopback adapter
- `apps/daemon/src/backend/server.ts`: session routes, body limits, sweep after mutations, `too_large` → 413
- `apps/daemon/src/backend/store.ts`: `BackendErrorCode` gains `too_large`
- `apps/daemon/test/backend-workspace-pilot.test.ts` renamed to `apps/daemon/test/backend-workspace-sessions.test.ts` and rewritten
- `apps/daemon/src/backend/README.md`: one paragraph updated

The two deletions and the test rename are staged in the index (`git rm`/`git mv`); nothing is committed. The parent-owned `plan.md` change and the untracked security review files were left alone.

## Client interface

All requests use the existing backend bearer credential and `x-clowdy-backend-protocol: 1`; existing host/origin guards apply.

| Request | Answer |
| --- | --- |
| `POST /v1/machines/:machineId/workspace-sessions` | `BackendWorkspaceSession` `{ id, backendId, machineId, userId, expiresAt, operations }` |
| `POST /v1/workspace-sessions/:id/renew` | the same object with `expiresAt` 30 s from now; only the opening credential, only while still authorized |
| `DELETE /v1/workspace-sessions/:id` | `{ ok: true }` |
| `GET\|PUT /v1/workspace-sessions/:id/<native target after /v1/>` | the native daemon's answer |

Native targets admitted (`classifyBackendWorkspaceRoute`, both peers check it, the daemon adapter checks it a third time):

| Operation | Method, target | Transport |
| --- | --- | --- |
| `health`, `snapshot` | `GET health`, `GET snapshot`, no query | http |
| `events` | `GET events?cursor=&projectId=`; `Last-Event-ID` becomes `cursor` when the query has none | sse |
| `fs-list` | `GET projects/:id/fs/list?folderId=&workspaceId=&path=&depth=` | http |
| `fs-read` | `GET projects/:id/fs/file?folderId=&workspaceId=&path=` (path required) | http |
| `fs-write` | `PUT projects/:id/fs/file?…` with `If-Match` or `If-None-Match: *`, raw body | http |
| `fs-watch` | `GET projects/:id/fs/watch?folderId=&workspaceId=` | sse |

IDs are 1–200 of `[A-Za-z0-9_-]`. `path` is folder-relative: no leading or trailing `/`, no `\`, no control characters, no empty, `.` or `..` segment, at most 4096 characters. Duplicate or unknown query keys, other methods, `fs/move|copy|delete|folder|find|search`, `path/resolve`, commands, interactive, terminals, servers and previews are refused with 400 before anything reaches the machine. `terminal-stream` is still recognized by the policy but not live, and is refused.

The response keeps the native status and body bytes (JSON errors such as 410 cursor `ahead`/`pruned`, 409 `version` with `currentVersion`, 400 `outside`) and only these headers: `content-type`, `cache-control`, `x-clowdy-version`, `x-content-type-options`, `content-security-policy`, `x-accel-buffering`. Request headers forwarded: `If-Match`, `If-None-Match` only. A machine that fails before answering gives 502 `{ error: 'unavailable' }`; no answer within 15 s gives 409.

Exported from `@clowdy/protocol`: `BACKEND_WORKSPACE_LIVE_OPERATIONS`, `BackendWorkspaceLiveOperation`, `BackendWorkspaceSession`, `BACKEND_WORKSPACE_SESSION_TTL_MS` (30 000), `MAX_BACKEND_WORKSPACE_WRITE_BYTES` (8 MiB), `BackendWorkspaceMethod`, and `BackendWorkspaceRoute` now with `method`. `BackendWorkspacePilotSession`/`BackendWorkspacePilotOperation` are removed (no other users).

## Backend ⇄ worker wire (`/v1/workspace-worker/connect`)

JSON control frames (each carries `backendId`, `machineId`; at most 16 KiB): backend → worker `bound`, `request { id, operation, method, target, transport, headers, body }`, `end` (upload done), `credit { id, bytes }`, `cancel`; worker → backend `ready { operations }` (must equal the live list exactly), `response { id, status, headers }`, `credit`, `end`, `error`. Binary frames: 36-character request UUID, then at most 64 KiB. Each direction of each request has a 256 KiB credit window; the receiver grants credit only as its consumer reads, so a slow client stops the worker reading the native response (bounded to about two windows per request). Sending past credit, unknown frames or oversize frames close the socket with 4002. Workspace writes are not in the durable outbox and are never replayed.

Daemon side: `BackendWorkerOptions.workspaceFetch(route, { headers, body?, signal })`, supplied only by `daemon.ts`, calls `http://127.0.0.1:<own port><route.target>` with its private token, `redirect: 'error'`, after re-checking the route.

## Session, limits and lifecycle

- Sessions are bound to the exact credential, machine, worker socket, owner and the schema-22 epochs, as in the pilot. Every request start and every response start re-runs authentication, `authorizeWorkspace` and the epoch comparison.
- Revocation: the 250 ms sweep remains, and now also runs right after every non-GET backend request, so grant/credential/account/enrollment changes made through the backend close open streams immediately. A dropped session cancels each of its requests on the worker (native call aborted). An event stream then ends cleanly; a finite body ends with an error so a cut file never looks complete. A revoked then restored grant does not revive the session.
- Expiry: 30 s lease, extended by `renew`. Streams do not extend it; expiry closes them. Long-lived clients renew every few seconds and reconnect events with their last id.
- Reconnect: worker disconnect or credential rotation drops its sessions and streams; the worker redials after 500 ms; the client opens a new session and resumes with `cursor`/`Last-Event-ID`.
- Limits: 64 sessions; 64 open requests per backend, 8 per session, 16 per machine (`MAX_MACHINE_REQUESTS`, which the worker also enforces); remote write body 8 MiB (413 above, from `content-length` or while streaming); native response must start within 10 s on the worker. Client disconnect or stream cancel cancels the request on both sides.
- Body limits: the backend listener ceiling is raised from 256 KiB to 8 MiB + 64 KiB for workspace writes; every JSON route body (`readBody`) now streams with its own 256 KiB cap and answers 413 above it, the same limit as before. `authHttp` already had its own caps.
- HTTP idle timeout: event streams are exempt (`server.timeout(request, 0)`); finite answers get 60 s.
- Audit unchanged: open and close events only, no content.

## Checks

| Command (from `apps/daemon` unless stated) | Result |
| --- | --- |
| `clowdy with-lock tests -- bun test test/backend-workspace-sessions.test.ts --timeout 30000` | exit 0, 10 pass, 0 fail |
| `clowdy with-lock tests -- bun test test/backend-workspace-sessions.test.ts test/backend-worker-routes.test.ts test/backend-machine-workspace.test.ts test/backend-auth.test.ts test/backend-upgrade.test.ts --timeout 30000` | exit 0, 58 pass, 488 assertions |
| `clowdy with-lock tests -- bun test $(ls test/backend-*.test.ts) --timeout 30000` (35 files) | exit 1, 282 pass, 2 fail: `backend-local-task-status` "a local chat on a backend task sends its run status…" and `backend-invitations` "v13 upgrade recovers invitation authority…". Both fail the same way on base `1efebb793` in a throwaway detached worktree (8 pass, 2 fail), so they predate this change |
| `bun run typecheck` | exit 1, 18 errors, the recorded baseline (desktop `httpFileSystem`/`httpTransport`/`requestScheduler`, `browser-electron`, `interactive-execution-diagnostics`); none in changed files |
| `bun run test -- src/backendWorkspace.test.ts` in `packages/protocol` | exit 0, 49 passed |
| `bun run typecheck` in `packages/protocol` | exit 0 |
| `bunx biome check` on the changed protocol/daemon paths (51 files under `apps/daemon/src/backend` plus the others) | exit 0; `git diff --check` clean |

What the real fixtures observed (disposable `BackendStore` + backend server + native daemon harness, enrolled through `/v1/backend-worker/pair`):

- health and snapshot equal to the local daemon's JSON, native `content-type`
- live `clowdy` event frames for a project added during the stream; after cancel, a missed event replayed by both `?cursor=N` and `Last-Event-ID: N`, only ids above N; `cursor` ahead gives 410 with the native body
- fs list equal to local; read with the same version, content type, nosniff and CSP; 3 MiB read through the credit window byte-exact; write with `If-Match`, stale `If-Match` → 409 `version` with `currentVersion` and the file untouched, `If-None-Match: *` on an existing file → 409, 2 MiB + 7 bytes upload byte-exact, 8 MiB + 1 → 413; a link outside the folder → native 400 `outside`; traversal, move, search, commands, terminals and path resolve → 400 at the backend
- fs watch delivers a native change; 3 rounds of 16 streams over two sessions are cancelled and reopened (the 9th on a session and the 1st on a third session are refused with 409 by the per-machine limit), proving slots are released on both peers
- member grant: scoped-only denied; granted member streams events and watch; other credential 403; revoking through the backend API closes both streams within 150 ms; re-grant does not revive (404); a fresh session reads
- credential revoke closes a stream within 350 ms then 401; administrator denied
- renew extends; another user's renew 403; with the clock moved past expiry the stream closes and renew answers 404
- worker credential rotation ends the open stream, old session 404, a new session streams live events, DELETE closes it
- owner disable rollback leaves the session usable; committed disable and restore → 404
- a receiver that stops reading holds the sender to two windows and resumes when read (direct wire check)

## Not done or not verified

- No terminal streams, interactive requests, file move/copy/delete/folder/find/search, path resolve, uploads beyond 8 MiB, desktop main integration, commands, previews or credential transport. The renderer's file system and transport do not use sessions yet.
- Natural 30 s expiry ran only with a moved clock; abrupt network loss without a socket close, malformed worker results, saturation of the 64 session and 64 request caps, the 15 s/10 s deadlines and account disable during a pending native call were not exercised.
- Revocation made outside a backend HTTP request (direct store calls or another process on the same database) is still seen only at the 250 ms sweep.
- A stalled finite answer whose client never reads holds its slot until the client disconnects, the 60 s idle timeout fires, or the session expires; renewal keeps it alive.
- No packaged Linux worker, live host, full suite, app restart, commit or PR. Self-review only.
