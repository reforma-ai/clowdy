# Stage 2 measurement (CLO-745)

One full candidate run of the transport fixture against the stage 2 code, compared with baseline run B (`baseline.md`). The candidate JSON is [archived stage2-candidate-pool.json](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/remote-transport/baseline-runs/stage2-candidate-pool.json).

## What was measured

- HEAD `0b40190b8` (renderer metadata scheduling committed), working tree dirty with the uncommitted backend pool. The run took 23:01:51Z–23:07:18Z on 2026-12-10, macOS arm64, Electron 45, Bun 1.4.4. It exited 0 with no failures and no failed calls.
- SHA-256 of the files under test at the moment of the run:
  - `apps/desktop/src/main/backends/client.ts` `711d3c21079ff8a6eee851cc72d47f6b38eb355e09db4f2b53f0f195cd8bc7d9`
  - `apps/desktop/src/main/backends/service.ts` `c08510662e93692e93970cdd5eb1a68862f4b81d232fce481d81f06c0c2df5f2`
  - `apps/desktop/scripts/transport-baseline-backend-client.ts` `6d9c4520c2902983d018eb7f6d4677167bff7615aea68180e30eac85bcbf64b8`
  - `apps/desktop/scripts/check-transport-baseline.ts` `abe30115d8a8635f67f4b8637ac21465de01e1146b346625a6dd999376ba974a`
- The pool was later committed as `9255f738d` (`perf(desktop): reuse scoped backend connections`). Its `client.ts` has the same hash as the measured file, so this run measures the committed `BackendPool`. Its `service.ts` differs from the measured file (`64c0735d…`), but the fixture does not load `service.ts`. If `client.ts` changes again, repeat the backend half with `bun scripts/check-transport-baseline.ts --only backend --out <file>` (about 5 minutes).

## Fixture changes

`apps/desktop/scripts/transport-baseline-backend-client.ts` and `check-transport-baseline.ts`:

- `--backend-mode pool|oneshot`, default `pool`. `pool` creates a `BackendPool` with its default limits for each cell, uses one scope for the cell and disposes the pool when the cell ends, so no socket carries over between cells. `oneshot` calls `callBackend`, one connection per call, as stage 1 did. Each cell result records its `mode`; pool cells record the lane limits and idle time.
- The four loops in loaded cells run on the `background` lane. Foreground calls use the default lanes: `read` for GET and `control` for the POST.
- Correlation no longer depends on a global "next request" variable, which a queued call or a stale-socket retry would break. Each call's path carries a `fixture=<id>` query marker. The backend matches routes on the path name and ignores unknown query parameters. The `http.client.request.created` subscriber reads the marker from `request.path`. A retry adds a second attempt to the same call. Requests without a marker are counted as `unmatched`, and an unmatched count above 0 fails the cell. It was 0 in every cell.
- New fields per call: `queue` (call start to request creation: the lane queue in pool mode), `reused`, `attempts`. `connect` now counts from request creation, which is the call start in oneshot mode. On a reused socket it has no `connect` listener, so listeners do not accumulate. New per-cell `stats`: `socketsOpened`, `calls`, `reusedCalls`, `retriedCalls`, `busy`, `unmatched`. The proxy's own `link.connections` count is still reported and matched `socketsOpened` in every cell.

Checks: Biome and `tsc -p scripts` pass on both files. Smoke runs: pool at RTT 0 and 100 with 3 samples, and oneshot at RTT 100 with 3 samples. The oneshot smoke reproduced the baseline: 207–211 ms over HTTP and 311–312 ms over TLS at p50, with one connection per call.

## Backend results (p50/p95 ms, baseline run B → stage 2 pool)

| Cell | revision | board | create task | Connections/calls |
| --- | --- | --- | --- | --- |
| HTTP, RTT 0, idle | 7.9/9.3 → 7.1/12.5 | 8.5/9.8 → 7.7/13 | 8.1/9.8 → 7.8/13 | 60/60 → 3/60 |
| HTTP, RTT 0, loaded | 7.6/14 → 6.8/9.6 | 8.1/14.9 → 7.3/10.1 | 8.2/14.7 → 7.4/10.1 | 172/172 → 5/172 |
| HTTP, RTT 50, idle | 108/110 → 55/61 | 109/110 → 57/61 | 109/110 → 57/61 | 60/60 → 3/60 |
| HTTP, RTT 50, loaded | 108/117 → 56/61 | 108/119 → 57/62 | 108/117 → 57/62 | 161/161 → 5/168 |
| HTTP, RTT 100, idle | 208/210 → 106/107 | 209/210 → 107/109 | 208/210 → 107/109 | 60/60 → 3/60 |
| HTTP, RTT 100, loaded | 208/210 → 106/109 | 209/212 → 107/109 | 209/210 → 107/109 | 157/157 → 5/163 |
| HTTP, RTT 200, idle | 408/410 → 206/207 | 409/411 → 207/209 | 408/410 → 207/209 | 60/60 → 3/60 |
| HTTP, RTT 200, loaded | 408/410 → 206/212 | 409/411 → 208/213 | 409/411 → 208/213 | 152/152 → 5/156 |
| HTTP, RTT 500, idle | 1009/1012 → 507/1007 | 1010/1013 → 508/1009 | 1009/1012 → 508/1008 | 30/30 → 3/30 |
| HTTP, RTT 500, loaded | 1008/1010 → 506/1007 | 1009/1011 → 508/1009 | 1008/1010 → 508/1008 | 74/74 → 5/64 |
| TLS, RTT 0, idle | 11.8/13.2 → 8.4/17 | 14.1/15.6 → 9.6/18.3 | 13.6/15.6 → 9.6/18.5 | 60/60 → 3/60 |
| TLS, RTT 0, loaded | 11.7/13.7 → 8.5/12.7 | 14.1/17.3 → 9.3/13.7 | 13.3/17.4 → 9.4/13.7 | 171/171 → 5/173 |
| TLS, RTT 50, idle | 162/164 → 57/58 | 163/164 → 59/60 | 163/164 → 59/60 | 60/60 → 3/60 |
| TLS, RTT 50, loaded | 161/164 → 57/60 | 163/165 → 58/61 | 162/165 → 58/61 | 160/160 → 5/168 |
| TLS, RTT 100, idle | 312/314 → 107/109 | 313/315 → 109/110 | 313/315 → 109/110 | 60/60 → 3/60 |
| TLS, RTT 100, loaded | 312/318 → 108/117 | 313/319 → 109/119 | 312/319 → 109/119 | 153/153 → 5/163 |
| TLS, RTT 200, idle | 612/614 → 208/209 | 613/616 → 209/211 | 613/615 → 209/211 | 60/60 → 3/60 |
| TLS, RTT 200, loaded | 613/614 → 208/209 | 614/615 → 210/211 | 613/615 → 210/211 | 149/149 → 5/156 |
| TLS, RTT 500, idle | 1514/1522 → 509/1508 | 1515/1523 → 511/1515 | 1515/1522 → 511/1515 | 30/30 → 3/30 |
| TLS, RTT 500, loaded | 1513/1514 → 509/1504 | 1515/1516 → 511/1514 | 1514/1516 → 511/1514 | 74/74 → 5/64 |

Connections are the proxy's count. Calls include the background loops.

- **A warm call takes one RTT plus server time**, down from 2 RTT over HTTP and 3 RTT over TLS. The p50 saving is 1 RTT over HTTP and 2 RTT over TLS: at 100 ms RTT, 208 → 106 ms over HTTP and 312 → 107 ms over TLS.
- **The p95 is the cold first sample.** Each cell starts with a new pool and opens 3 sockets in its first sample, which pay the old handshake cost. With 20 samples, p95 is close to the maximum, so it shows that cold sample at RTT 0 and 500. At RTT 500 (10 samples) the p95 equals the cold call: 1007 ms over HTTP and 1508 ms over TLS. In steady use the pool stays warm while calls arrive within the 3 s idle time. The fixture's gaps between samples are 150–350 ms, so this run does not measure a call that follows an idle period longer than 3 s.
- **Connections:** 3 per idle cell (one per concurrent foreground call) and 5 per loaded cell (3 foreground plus 2 background sockets), instead of one per call. TLS handshakes: 1 measured per socket. Reused calls are 57 of 60 in idle cells and 151–168 in loaded cells. Retries on stale sockets: 0. Busy refusals: 0.
- **Foreground isolation:** the lane queue was ≤ 0.7 ms at p95 for every foreground call in every cell, loaded included.
- **The background lane pays for its limit.** Four loops share 2 background sockets:

  | RTT | Background board, total p50/p95 (lane queue p50/p95) |
  | --- | --- |
  | 0–100 | 7–106 / 10–114 (0.1–0.2 / 0.4–2.5) |
  | 200 | 209/214 HTTP, 210/224 TLS (4/8, 4/10) |
  | 500 | 810/1396 HTTP, 811/1898 TLS (304/890, 304/1391) |

  At RTT 500 the loops therefore complete fewer reads: 34 background calls against 44 in the baseline, which is why loaded cells show 64 calls instead of 74. This is the bounded background lane working as designed, not a failure.

## Renderer (no stage 2 change in this run's backend work; `0b40190b8` scheduling)

Foreground health, send acknowledgement, chat open and send → event are within about 2 ms of run B at p50 in every cell, and within a few ms at p95 except:

- **Slow git (3 s), RTT 100:** p95 of health 110 → 190 ms, send 116 → 190 ms, large open 111 → 182 ms. The scheduler queue was ≤ 0.1 ms and browser stall ≤ 13.5 ms, so the app's queue did not cause it. The extra time is in TTFB (p95 183 ms, max 203 ms), about one extra RTT, which matches a request on a new connection. There were 6 connections, as in the baseline. This is a single run with 20 samples, where p95 means one or two samples. It needs a repeat before it is treated as a regression.
- **Jitter ±40 ms, RTT 100:** chat opens improved (medium 164/175 → 143/147, large 160/185 → 148/164). Health p95 went from 164 to 180 ms. This falls within jitter noise.
- **5 Mbit/s:** unchanged. Health 575/3477 → 420/3274. Large open is still 3476 ms because the link is the queue, as stage 1 found.
- Background metadata queue times are within about 1–2 % of run B in every cell, including 9–19 s with slow git. Stage 2 has not changed metadata freshness yet.

## Gaps

- **One candidate run.** The repeatability check in `baseline.md` used two runs; this comparison uses one. A second run is needed before the renderer slow-git p95 or any p95 difference under 10 ms is treated as real.
- **No full oneshot run at this revision.** The oneshot comparison is the stage 1 baseline (run B, `08f36da31`), plus a 3-sample oneshot smoke on this tree that matched it.
- **The pool's idle expiry and stale-socket retry are not exercised.** Gaps between samples are shorter than the 3 s idle time, and no cell drops the link while sockets are kept alive. `retriedCalls` was 0. The cold-after-idle cost and retries remain covered only by `client.test.ts`.
- **The service is not measured.** The fixture drives `BackendPool` directly with one scope per cell. It does not drive `BackendService`: credential transitions, sign-out revocation during teardown and lane choice by the real service callers are not timed here.
- **Unchanged from stage 1:** no real SSH, worker WebSocket or relay, packet loss or slow start, UI time, HTTP/2 or Windows (`baseline.md`, Gaps).
