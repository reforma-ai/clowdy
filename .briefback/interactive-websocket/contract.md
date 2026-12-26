# Interactive socket contract (stage 1)

Task: CLO-748 (stage 1 of CLO-746). Source of truth: `packages/protocol/src/interactive.ts`. This note says what stages 2 and 3 build on and how to check it.

## Shape

- Daemon endpoint `GET /v1/interactive` (`INTERACTIVE_SOCKET_PATH`), WebSocket only. Offer `clowdy.interactive.v1` (`INTERACTIVE_SUBPROTOCOL`) and the bearer as `terminalTokenProtocol(token)`; `Authorization: Bearer` also works for clients that can set headers. Optional `?protocol=2`: another major is refused before the upgrade.
- Host and origin go through the daemon's normal checks first (loopback Host, `app://clowdy` or `CLOWDY_CORS_ORIGINS`).
- Refusals are plain HTTP with the usual error body: 401 bearer, 403 host or origin, 400 not a WebSocket, missing subprotocol or protocol mismatch (`details.supported`), 503 when 16 interactive sockets are open (`MAX_INTERACTIVE_SOCKETS`). A browser `WebSocket` only sees a failed open; an HTTP `GET /v1/interactive` with the bearer tells a bad bearer (401) or origin (403) apart from the rest (400), and `GET /v1/health` gives the daemon's protocol.
- Server sends `ready` first: `{ v: 1, type: 'ready', session, protocol: 2, limits }`.

## Frames

Client to server (zod `interactiveClientFrameSchema`, strict, so unknown keys such as `headers` are refused):

| Frame | Fields |
| --- | --- |
| `request` | `id` (1–64 of `[A-Za-z0-9_.:-]`), `lane` (`control`, `interactive`, `background`), `method` (`GET`, `POST`, `PUT`, `DELETE`), `path` (`/v1/...` with query), `body?` (JSON, not for GET), `timeoutMs?` (≤ 300 000, default 30 000, counted from arrival) |
| `cancel` | `id`; an unknown id is ignored |
| `subscribe` | `id`, `cursor?` (absent means live from the head), `projectId?` |
| `unsubscribe` | `id` |

Server to client: `ready`, `response { id, status, body }` (the route's own status and JSON body, `null` when empty), `error { id?, code, message, outcome, details? }`, `subscribed { id, cursor }`, `event { id, event }` (`event` is the same `ClowdyEvent` the SSE frame carries), `resync { id, details }` (same details as the 410 of `GET /v1/events`), `unsubscribed { id }`.

Every request ends with exactly one `response` or one `error`. Route refusals (400, 404, 409, 413, 499) arrive as `response`, never as `error`.

## Outcomes

| `outcome` | Meaning | Client action |
| --- | --- | --- |
| `not_started` | The route never ran | Safe to resend |
| `unknown` | It may have run (canceled or timed out while running, internal failure) | Reconcile by reading state; resend a command only with the same `requestId` |
| `completed` | It ran to the end, the answer could not be delivered (`response_too_large`, `unsupported_response`) | A read may be repeated over HTTP; a write is applied |

Socket close: every request already handed to the socket and unanswered is `unknown`; nothing is replayed by the server. Commands keep their `requestId` deduplication (`POST /v1/commands` with the same body returns the first result: tested over the socket).

Error codes: `invalid_frame`, `duplicate_id`, `unsupported_route`, `unsupported_lane`, `overloaded`, `timeout`, `canceled`, `response_too_large`, `unsupported_response`, `revoked`, `closing`, `internal`.

Close codes (`INTERACTIVE_CLOSE`): 1001 going away or a dropped frame, 1008 non-JSON or binary frame, 1009 frame over 1 MiB, 1013 send buffer over 12 MiB (Bun drops frames at 16 MiB) (client not reading), 4400 another envelope version, 4401 credential revoked. Do not reconnect automatically after 1008 or 4400.

## Limits per session

`MAX_INTERACTIVE_REQUEST_BYTES` 1 MiB per client frame (bigger bodies stay on HTTP), `MAX_INTERACTIVE_RESPONSE_BYTES` 4 MiB per answer, `MAX_INTERACTIVE_PENDING` 64 open requests, `MAX_INTERACTIVE_FOREGROUND` 8 running on `control` + `interactive`, `MAX_INTERACTIVE_BACKGROUND` 4 running on `background` (its own permits), `MAX_INTERACTIVE_SLOW` 4 more running on `background` for the slow reads (`isSlowRead`: git over a project's worktrees, GitHub, GitLab, a models probe; `ready` names the number as `limits.maxSlow`, and at most `MAX_SLOW_READS` 12 run for all sessions of a daemon together), `MAX_INTERACTIVE_SUBSCRIPTIONS` 4. `control` starts before `interactive`; FIFO within a lane, slow reads in a queue of their own. The client keeps at most half of the pending requests for slow reads, or one less than `maxBackground` when `ready` names no `maxSlow` (an older daemon). A canceled or timed-out route keeps its permit until it really ends, while its id is free at once. No new route starts and no event is sent while the socket's send buffer is over 1 MiB (`INTERACTIVE_HIGH_WATER_BYTES`); both resume on drain. Events are pulled in batches of 200 at the client's pace; a subscription the pruner passes ends with `resync`, never with a gap.

## Daemon route classes

`apps/daemon/src/http/interactive-socket.ts` (`INTERACTIVE_ROUTES`) is an explicit allowlist checked against the normalized path, then the request goes through the same `route()` as HTTP (body limits, `forgetTreeReads`, parameter decoding, handler validation, error mapping); only the bearer check is skipped, because the socket checked it at upgrade. The socket builds the `Request` itself: no client headers, a fixed origin, the JSON body as `content-type: application/json`, an `AbortSignal` that cancel, timeout and socket close abort.

- Reads (any lane): health, snapshots, project info, run and chat items and prompt suggestions, task detail and comments, archived tasks, workflow runs, settings reads, git reads, worktrees, provider accounts, docs and file names, annotation drafts and pins, agents and models, skills, servers, terminals, path resolve, fs list and find.
- Writes and commands (`control` or `interactive` only): `POST /v1/commands`, settings writes, git writes (commit, discard, init, publish, fetch, pull, push, update, abort, merge, stash, switch, branches, pull-request create and archive, message, viewed, github-access), provider sign-in and install, annotation and attachment deletes, briefback install, server start and stop, terminal create and delete, sign-in terminal, fs folder, move, copy, delete and search.
- HTTP only (refused with `unsupported_route`): `/v1/events` (use `subscribe`), git clone and sync streams, fs watch and watch socket, fs file read and write, attachment and annotation-image upload and download, run images, project icon, shutdown, database compaction, backend-worker pairing and links.

A route missing from the allowlist is the daemon's change: add it to `INTERACTIVE_ROUTES` and a case to `apps/daemon/test/interactive-socket.test.ts`. Do not add a desktop-side workaround.

The daemon writes a single slow-route snapshot to `daemon.log` after 5 s, then the answer, timeout, cancellation or socket closure, and any late handler release. A queued snapshot lists the current routes holding the same pool of permits, including aborted handlers that have not returned, along with queue depths and buffered bytes. Route labels come from the admitted endpoint templates; identifiers, queries and bodies are omitted. Fast requests are silent.

## For stage 2 (desktop daemon transport)

- Open from the renderer with the browser `WebSocket`, the same subprotocol pair as the terminal. Keep HTTP for the routes listed above as HTTP only and for bodies over 1 MiB.
- Map lanes from today's `classifyRequest`: `control` for commands and health, `interactive` for foreground, `background` for metadata. The daemon refuses writes on `background`.
- Replace `/v1/events` with `subscribe` from the snapshot cursor; on `resync` take a new snapshot. Resume after reconnect from the last applied cursor. Retain full reload after feed loss (no change journal yet).
- Treat `unknown` honestly in the UI; resend only `not_started`, and commands only with their original `requestId`.
- Each socket is an independent session with its own limits. The desktop uses separate foreground and background/feed sockets, plus a lazy Source Control socket for place-scoped local Git (`interactive`) and pull request/GitHub access (`background`) reads. These Git reads retain their 30 s deadlines. Broad folder discovery and other metadata remain in the general background session.

## For stage 3 (backend desktop transport)

`InteractiveSession` (`apps/daemon/src/http/interactive-session.ts`) is target-neutral: give it an `InteractiveHost` with `protocol` (`BACKEND_PROTOCOL_VERSION`), `admit` (the backend's own allowlist of client routes; never worker, pair, auth or admin-peer paths), `dispatch` (a refactored backend dispatch that runs a route with the socket's authenticated actor and the checks `fetch` does today), `authorize` (recheck the credential and membership before each route; returning false answers `revoked` and closes with 4401), optionally `feed`, `limits` and `origin`. The daemon's token never rotates during its life, so the daemon host sets no `authorize`; the backend must.

## Checks that ran

- `bunx vitest run src/interactive.test.ts` in `packages/protocol`: 11 passed (frame schema accepts the four frames, refuses another version, foreign paths, unknown lanes and methods, bad ids, long timeouts, client headers, negative cursors).
- `bun test test/interactive-session.test.ts test/interactive-socket.test.ts --timeout 20000` in `apps/daemon`: 42 passed. Session tests use a fake host: correlation out of order, unadmitted routes and lanes never dispatched, dot segments, duplicate ids, pending limit, lane priority and separate background permits, cancel while waiting and while running (signal aborted, late answer dropped, permit kept), timeouts from arrival, response cap, non-JSON answers, empty bodies, revocation, high water and drain, slow consumer close, socket close aborts routes, malformed, binary, oversized and wrong-version frames, feed order, ahead and pruned resync under backpressure, unsubscribe, subscription limit. Socket tests run a real daemon on a temp data dir: bearer, origin, subprotocol and protocol refusals (WebSocket and HTTP statuses), HTTP-equivalent answers for reads, a `keepOpen` route and route refusals, command deduplication, shutdown, stream, dot-segment and backend-pair refusals, real change feed and ahead resync, socket count limit, close on a non-envelope frame.
- Existing suites run with the server change: `test/http.test.ts`, `fs-watch-socket`, `terminals`, `browser-control`, `fs-http`: all passed (146 tests together with the two new files).
- Biome on every changed file: clean. `tsc --noEmit` in `packages/protocol`: clean; in `apps/daemon`: only the 7 errors already in the untouched `test/browser-electron.test.ts`.

Not checked: real network or relay latency, real desktop client, Windows, many concurrent sockets under load, memory under the 12 MiB buffer bound, backend reuse.
