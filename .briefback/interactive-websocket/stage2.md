# Stage 2: desktop daemon transport (as built)

Task: CLO-746, stage 2. Code: `apps/desktop/src/renderer/daemon/interactiveSocket.ts` (one session), `interactiveRoutes.ts` (lane or HTTP), `httpTransport.ts` (two sessions per daemon and the `fetch` routing). Uncommitted on `clowdy/dev`; the parent integrates.

## Routing

- `interactiveLane(method, path)`: `POST /v1/commands` → `control`; reads `classifyRequest` calls metadata (git facts, lists, `fs/list|find`, worktrees, agents, skills) → `background`; any other `GET|POST|PUT|DELETE` → `interactive`.
- HTTP only: `GET /v1/health` (sent bare, so a daemon of another major still says which it is), `/v1/events`, clone and sync streams, uploads and downloads (attachments, annotation images, run images, `fs/file`), `fs/watch|watch-socket`, project icon, `/v1/shutdown`, `/v1/database/compact`, `/v1/backend-worker/*`, `PATCH`. Terminal and folder-watch sockets unchanged.
- Contract-allowed HTTP use, nothing else: a body that is not a JSON string or would not fit one frame (`maxRequestBytes` less 4 KiB), and the repeat of a `GET` that ended `completed` (`response_too_large`, `unsupported_response`). `unsupported_route` and every other socket error reach the caller; no fallback.
- Two sessions per daemon: `fg` (`control`, `interactive`) and `bg` (`background` and the feed). Each has its own queue, slots, send buffer and reconnect.

## Correlation

- Ids `<fg|bg>.<r|sub|probe>.<base36 counter>`, unique per session object, so never reused within a daemon session. Every request ends with exactly one settle: its `response`, its `error`, the caller's abort, its waiting deadline, the overdue retirement, or the socket's loss.
- A late frame for an id no longer in flight is dropped. `event` frames below or at the subscription's applied cursor are skipped.

## Bounds and timing

- On the socket at most the session's `maxPending` (from `ready`); waiting here at most 256 requests and 8 MiB of serialized frames; one frame at most `maxRequestBytes`. Over any of these: refused at once, `not_started`.
- No request frame while `bufferedAmount` > 1 MiB (polled every 25 ms) or `readyState` is not open; a frame counts as sent only once `send` took it. Cancel, subscribe, unsubscribe and probe frames go at once.
- `timeoutMs` on every frame: 30 s for `background`, 300 s for the rest (the contract's maximum), the caller's when given. Waiting past it: `timeout`, `not_started`, never sent. Sent and without any terminal frame 10 s past it (canceled ones included): the socket is retired (close 4008); that request ends `timeout`/`unknown`, the others it carried `disconnected`/`unknown`, the queue goes to a new socket.
- Open: 10 s to `ready`, else a failed open. Liveness: 30 s of silence with work sends a permit-free probe (live `subscribe`, then `unsubscribe`); nothing back in 10 s drops the socket.

## Retry and outcomes

- The session sends nothing twice. `not_started` (never handed over, refused by limits, failed open, waited too long), `unknown` (carried by a socket that closed or was retired, overdue, canceled while running per the daemon), `completed` (ran, answer lost).
- Only `command()` retries: 3 attempts, 500 ms and 1 s apart, same body and `requestId` (the daemon deduplicates). A route refusal with a `CommandResult` body is an answer, not retried.
- Reconnect 0.5 s to 10 s backoff while a request waits or a subscription follows; a new request opens at once. Fatal until `reset` (`setAddress`): close 1008 or 4400, a `ready` of another major, a failed open whose `GET /v1/interactive` answers 401 or 403. A protocol mismatch at open looks like a failed open (the HTTP probe answers 400) and keeps retrying.

## Feed and resume

- `subscribe(cursor)` on `bg`: `connected` at `subscribed`, events in order, cursor advanced after the handler (a throwing handler is logged and skipped past). Drop: `reconnecting`, resubscribe from the last applied cursor. `resync` ends it; `RootStore` reloads snapshots as before. A daemon `error` for a subscription retries the subscribe with backoff. Unsubscribe is sent whenever the session is ready, live or not yet confirmed.
- No change journal yet: recovery after `resync` is the existing full snapshot reload (stage 4).

## Checks

`interactiveSocket.test.ts` (52), `httpTransport.test.ts` (40), `daemonSocket.integration.test.ts` (5, real daemon harness under Bun, three runs green, contiguous cursors across a restart). `src/renderer/daemon` + `src/renderer/stores`: 1054 passed, 2 failed (tool image and project icon MIME, failing before stage 2). Mutation runs: removing the buffer check and byte bound failed 3 tests; removing the retirement failed 2. Desktop `tsc` and Biome clean.

## Not checked

Electron app, SSH or relay links, Windows, many windows, load, memory. Subscriptions are not capped client-side (the app opens 2 plus the probe; the daemon allows 4). Writes over 300 s end `timeout`/`unknown`. The class is still named `HttpTransport`.
