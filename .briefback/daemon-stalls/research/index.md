# Intermittent stalled daemon requests

This is the initial investigation. A later isolated Electron experiment confirmed that six long-lived HTTP streams can queue a seventh request, which resumes when one stream closes. The original incident remains unproven; implementation checks and their limits are recorded on task CLO-568.

## Question and observed incident

Sending a message, attaching files and Git operations sometimes all wait for minutes, with many requests pending. The user reports that restarting the development app helped. The screenshot name indicates 19:20 local on 4 December 2026. At roughly 19:28 the daemon was PID 2307, started at 19:15 according to both `ps` and `daemon.log`; assuming the screenshot timestamp is accurate, that process predates the incident. This does not establish exactly which processes the restart replaced.

The current daemon log contains a Bun warning that a request timed out after 10 seconds following that startup. The warning has neither request identity nor timestamp, so it cannot establish that it belongs to the reported stall. An independent health request was fast after the incident; this does not describe the earlier state. The original stall was not reproduced or observed during this research.

## Likely transport failure worth testing

The desktop uses long-lived HTTP event streams on the same daemon origin as ordinary commands, uploads and Git requests. `FilesStore` keeps up to three recently used places. Each place can have separate Files and Docs managers, and each started manager creates a separate file-watch stream. Unsaved edits can retain more places. Therefore six watches can coexist even within the nominal cache limit, alongside the root event stream. If Chromium's connection pool for that origin is exhausted, further requests may wait in the browser while the daemon remains responsive to an independent client. A renderer restart would close its streams and fit the reported recovery. This is a hypothesis: the actual connection pool limit, streams present during the incident, cross-window sharing and the queued request timings have not been measured. Some pending requests are expected for healthy streams.

The root event stream receives heartbeats every 15 seconds and is retried after 30 seconds of silence. A banner follows a detected disconnect after 3 seconds. A healthy long-lived stream occupying a connection is not itself detected as a problem, and regular requests generally lack a deadline. A timeout of an individual operation must not automatically replay a mutation: the server may already have accepted it.

## Other possible blockers

`apps/daemon/src/domain/git.ts` uses synchronous `Bun.spawnSync` for some Git operations and explicitly notes that these block the daemon event loop, with a default 10-second limit per call. This can delay unrelated requests, but no evidence associates such a call with this incident. SQLite runs synchronously, configured with a five-second busy timeout in `apps/daemon/src/db/connection.ts`; database size or lock contention has not been shown to cause this incident.

## Code map

- `apps/desktop/src/renderer/features/files/FilesStore.ts` — managers cached by place and Files/Docs kind; keeps three places except dirty editors; disposes evicted managers
- `packages/file-manager/src/FileManager.ts` — starts one provider watch per manager and stops it on disposal
- `apps/desktop/src/renderer/daemon/httpFileSystem.ts` — file-watch SSE, reconnect and cancellation
- `apps/desktop/src/renderer/daemon/httpTransport.ts` — root SSE, commands, attachment uploads, Git requests; command retries reuse a request ID
- `apps/desktop/src/renderer/stores/RootStore.ts` — feed reconnect state and delayed banner
- `apps/daemon/src/http/routes.ts`, `apps/daemon/src/http/fs-routes.ts` — event and file-watch routes kept open
- `apps/daemon/src/http/server.ts` — Bun HTTP server and routing
- `apps/daemon/src/domain/git.ts` — synchronous and asynchronous Git helpers

## Next evidence

In an isolated Electron and daemon instance, create Files and Docs managers across several places, verify active stream counts and request timing, and compare a renderer health request with an independent health request. Close one watch and check whether queued operations immediately proceed; also check multiple windows and dirty editors. Preserve the running user's instance. If the incident recurs, capture Network request names and timing phases (especially stalled/queueing), feed/watch counts and independent health timing without credentials or message contents.

## Coverage limits

No live screenshot of DevTools requests, historical network trace, profiler, incident-time process sample, SQLite lock inspection or complete review of every blocking operation was available. No product behavior was modified or tests run as part of this research.
