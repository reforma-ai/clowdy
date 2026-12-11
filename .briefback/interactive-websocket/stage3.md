# Backend desktop transport: Stage 3 handoff

Task: CLO-746. Reviewed locally against `d4dda89d605318f0edeaaa41cdb39276e4ede72b` plus the uncommitted files below. Parent owns independent review, integration, commit and push. No live application or user data was used.

## Contract

The backend accepts native authenticated `GET /v1/interactive`, with `Authorization: Bearer`, `x-clowdy-backend-protocol: 1` and subprotocol `clowdy.interactive.v1`. Existing Host and no-Origin checks apply. Only client credentials upgrade; workers retain their existing socket. The endpoint uses Stage 1 `InteractiveSession`, including envelope validation, deadlines, cancellation, priority, permits and byte limits. PATCH now joins the shared methods because desktop task and administration updates require it.

HTTP and socket requests share the existing route dispatch, parameter decoding, JSON validation and domain authorization. The socket admits route-table entries except worker-only local-chat records; pair, worker connect, auth and admin-peer endpoints are outside that table. Credential-producing route limits are applied per peer and principal. The credential is authenticated again before every route starts and again at dispatch; domain services read current membership. Revocation closes the session with 4401. Server stop closes interactive sessions and aborts outstanding work.

`InteractiveBackendPool` is the default pool in desktop main. It keeps foreground and background sessions separately for each saved account, with a digest of endpoint, credential and CA identifying the scope. Changing any of them closes the old scope. Credentials stay in main; existing checked IPC and service path/method checks remain. Native `ws` uses the saved CA and normal hostname verification, with redirects disabled. There is no HTTP retry for an unsupported endpoint or failed socket.

Each session admits at most 64 calls, including calls waiting for ready. Requests over 1 MiB and sends behind more than 1 MiB of buffered traffic are refused before sending. Responses use the Stage 1 4 MiB limit. Calls use their deadline while connecting as well as while awaiting an answer. Cancel sends the session cancel frame. An unanswered sent call becomes `unknown_outcome`; a server-reported completed failure becomes `completed_outcome`. No request is replayed. A later independent call can establish fresh sessions. HTTPS sign-in and session revocation remain HTTP authentication operations; existing HTTP bulk and non-desktop APIs remain available.

## Changed files

- `apps/daemon/src/backend/server.ts`
- `apps/daemon/test/backend-interactive-helper.ts`
- `apps/daemon/test/backend-interactive.test.ts`
- `apps/daemon/test/backend-chats.test.ts`
- `apps/desktop/src/main/backends/interactive.ts`
- `apps/desktop/src/main/backends/interactive.test.ts`
- `apps/desktop/src/main/backends/service.ts`
- `apps/desktop/src/main/backends/service.test.ts`
- `packages/protocol/src/interactive.ts`
- `packages/protocol/src/interactive.test.ts`
- `apps/desktop/package.json`, `bun.lock`, `THIRD-PARTY-LICENSES.md`
- This handoff

Added `ws@8.23.0` and development types `@types/ws@8.18.2`. Regenerated licenses with `./clowdy licenses` (exit 0; existing khroma license warning).

## Observed checks

- Desktop: `bunx vitest run src/main/backends/interactive.test.ts src/main/backends/service.test.ts src/main/backends/ipc.test.ts src/main/backends/client.test.ts`: 109 passed, exit 0. Real native sockets cover scope replacement, separate sessions, mutation disconnect without replay, request size refusal, disposal, pinned CA acceptance and unpinned TLS refusal, and HTTP-only backend refusal. Service fixtures now serve interactive sockets while retaining HTTP auth.
- Daemon: `clowdy with-lock tests -- bun test test/backend-interactive.test.ts test/backend-chats.test.ts test/backend.test.ts test/interactive-session.test.ts --timeout 20000`: 46 passed, exit 0 before the additional membership test. The final affected rerun of `backend-interactive.test.ts` and `backend-chats.test.ts`: 11 passed, exit 0. The existing two-member/two-worker chat case now sends its client operations over the socket, verifying deduplication, ordered turns, history, machine outage, worker restart and backend restart. Other chat cases retain HTTP coverage. New tests cover revocation and membership removal on established sockets, unavailable data, and forbidden worker/admin operations.
- Protocol: `bunx vitest run src/interactive.test.ts`: 11 passed, exit 0. Existing accepted-frame coverage now includes PATCH; TRACE is the unknown-method case.
- Biome on all 11 changed TypeScript/JSON source and test files: exit 0.
- Protocol `tsc --noEmit`: exit 0. Desktop typecheck passed before concurrent Stage 2 renderer edits; latest run exits 1 for three missing exports in `renderer/daemon/httpTransport.test.ts` (`FEED_IDLE_MS`, `RECONNECT_MAX_MS`, `RECONNECT_MIN_MS`). No main-process diagnostic. Daemon typecheck exits 1 only for the seven already documented `test/browser-electron.test.ts` diagnostics.

The closest existing integration test was extended for worker semantics instead of duplicating its disposable workers. New backend endpoint and main transport suites cover distinct socket authority and lifecycle boundaries. Author self-review only; independent review remains with the parent.

## Limits and remaining acceptance

No real relay, SSH, constrained network comparison, Windows, packaged Electron, full suite or renderer-integrated user flow was checked. Backend subscriptions are unsupported because this backend has no durable event feed; current backend polling reads use the background session. There is no eager reconnect or mutation reconciliation UI in main: the next call reconnects, and the caller must reconcile `unknown_outcome` using authoritative reads and existing command IDs. Stage 4 owns performance comparison and integrated acceptance. Parent should review whether the backend session handling belongs in a separate backend module as it grows.
