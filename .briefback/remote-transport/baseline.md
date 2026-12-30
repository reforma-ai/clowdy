# Transport baseline (CLO-745, stage 1)

Measured before any stage 2 change. Code under test: `b33944f7a` (CLO-744 scheduler integrated). The runs were on `08f36da31`, a merge of `next` that changes only `apps/daemon/src/runs/prompts.ts` and `apps/daemon/test/orchestration.test.ts`. No measured file differs from `b33944f7a`. The only uncommitted files were the fixture files and notes listed below. macOS arm64, Electron 45 (Node 24.22.1 in main), Bun 1.4.4. Two full runs: A 22:33–22:40Z and B 22:40–22:47Z on 2026-12-10. Both exited 0 with 0 failed requests.

## How to repeat

From `apps/desktop`:

```
bun scripts/check-transport-baseline.ts [--samples 20] [--rtt 0,50,100,200,500] [--only renderer|backend] [--out file.json]
```

The run takes about 6.5 minutes. It writes JSON with p50/p95/max per operation and phase, plus counters. The JSON of runs A and B is in [archived baseline-runs](https://github.com/reforma-ai/clowdy/tree/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/remote-transport/baseline-runs) for comparison with stage 2 and 3 candidates. It exits 1 if a cell fails to run. It uses only loopback, a temporary Electron profile and a temporary backend store, and it removes them at the end, including after SIGINT or SIGTERM. It never touches the running app, the daemon, user data or the network.

Files, all new:

- `apps/desktop/scripts/check-transport-baseline.ts`: the runner, the synthetic daemon and the real backend setup
- `transport-baseline-page.tsx`: the hidden-window page that drives the app's `HttpTransport`
- `transport-baseline-backend-client.ts`: drives the app's `callBackend` in Electron's Node
- `transport-baseline-proxy.ts`: the latency proxy
- `transport-baseline-lib.ts`: seeded data, percentiles and shared types
- `transport-baseline-lib.test.ts`: 5 tests

The page is `.tsx` so that the Bun-typed `scripts` project leaves it out. Check it against the renderer config with a temporary tsconfig that extends `apps/desktop/tsconfig.json` and includes the page and `src/renderer/*.d.ts`.

## What is real and what is simulated

| Path | Real | Simulated |
| --- | --- | --- |
| Renderer → daemon (local and SSH-forwarded) | The app's `HttpTransport`, including the CLO-744 metadata scheduler, `#shared` reads, command retries and the SSE reader. Runs in Chromium in a hidden Electron 45 window, cross-origin with CORS preflights as in the app (`app://clowdy` → `http://127.0.0.1`). | The daemon: Bun.serve with the daemon's CORS rules, `ALLOWED_HEADERS` and `max-age 600`. It adds `Timing-Allow-Origin` and `Server-Timing` so the page can read phases. Data is seeded (seed 745): 2 projects, each with a main checkout and 2 worktrees (6 places), and per project chats of 20, 300 and 2000 items (36 KB, 312 KB and 2.1 MB of JSON). Git metadata answers after 250 ms, or 3000 ms in the slow-git cell. A command is acknowledged after 5 ms and its event is emitted 20 ms later. In loaded cells an active run streams ten 1 KB events a second. |
| Desktop main → backend | The app's `callBackend` (`agent: false`, 15 s timeout, pinned CA) in Electron's Node, and the real backend (`startBackend`, a `BackendStore` seeded with 2 spaces of 300 tasks each) over plain HTTP and over TLS with a self-signed certificate pinned as `ca`. | Nothing in the client or server. Only the link is simulated. |
| Link | — | A loopback TCP proxy that delays each direction by RTT/2, adds one RTT before a new connection's first bytes (TCP SYN to a remote host, or SSH channel open), and optionally adds jitter (order kept) or a shared FIFO bandwidth limit. It does not model loss or retransmission. |

Each foreground sample runs three operations at once: open a chat (`getItems`, cycling short, medium and large), `getHealth`, and `command` (send). It then waits for that command's event on the feed. Samples are 150–350 ms apart (seeded). The seed makes the input and pseudo-random sequence repeatable, but asynchronous scheduling and chunk boundaries can change the order in which draws are consumed; the timings and jitter schedule are not deterministic. There are 20 per cell, 10 at 500 ms RTT and in the 5 Mbps cell, and 5 reconnects. Loaded cells also refresh git status and head for all 6 places, the worktree lists and project info: 15 reads per round, each read repeated 1 s after its last answer. Backend samples run `revision`, the task `board` (a populated read) and `create task` (a mutation) at once. Loaded cells add four loops that read the other space's board.

Phases. Renderer phases come from Chromium Resource Timing:

- scheduler queue: the method call until the request reaches `fetch`
- browser stall: before the request goes out, preflight included
- connect, TTFB and body
- server: the synthetic daemon's own time

Backend phases come from Node diagnostics channels: TCP connect, TLS handshake, TTFB after the handshake, and body. The proxy makes the local connect instant, so the remote handshake RTT appears in TTFB (plain HTTP) or in TLS.

## Results (p50/p95 ms, run B; run A agrees except where Repeatability says otherwise)

### Renderer → daemon, foreground

| Cell | health | send ack | open short | open medium | open large | event delay¹ | send → event |
| --- | --- | --- | --- | --- | --- | --- | --- |
| RTT 0, idle | 4.1/9.8 | 9.3/12.5 | 4.1/8 | 4.7/7.8 | 10.1/12.2 | 1/2 | 30/33 |
| RTT 0, loaded | 4.4/7.6 | 9.3/10.2 | 4/5 | 4.5/4.7 | 7.9/8 | 2/2 | 30/32 |
| RTT 50, idle | 53/58 | 58/60 | 52/103² | 53/54 | 57/58 | 26/27 | 78/81 |
| RTT 50, loaded | 53/58 | 58/60 | 53/104² | 53/54 | 57/58 | 26/27 | 78/81 |
| RTT 100, idle | 103/107 | 108/109 | 103/203² | 103/104 | 107/108 | 50/51 | 129/130 |
| RTT 100, loaded | 103/107 | 108/110 | 103/203² | 103/104 | 106/107 | 51/52 | 129/131 |
| RTT 200, idle | 203/207 | 208/210 | 203/403² | 203/204 | 207/208 | 101/102 | 229/231 |
| RTT 200, loaded | 203/207 | 208/210 | 202/403² | 204/204 | 207/207 | 101/102 | 229/231 |
| RTT 500, idle | 503/1003² | 509/1009² | 503/1003² | 504/504 | 507/510 | 251/252 | 529/1030 |
| RTT 500, loaded | 503/1004² | 508/1009² | 503/1004² | 503/504 | 507/507 | 251/252 | 529/1031 |
| RTT 100, loaded, git 3 s | 104/111 | 109/116 | 103/204² | 103/105 | 107/111 | 51/52 | 129/137 |
| RTT 100 ±40 jitter, loaded | 142/164 | 155/182 | 145/246 | 164/175 | 160/185 | 71/91 | 177/200 |
| RTT 100, 5 Mbit/s, loaded | **575/3477** | **576/3477** | 130/260 | 606/606 | **3476/3477** | **494/3396** | **575/3478** |

¹ From the server's emit to the page's handler: one-way transit plus app delay. ² The p95 includes the first request on a new connection: one extra RTT for the connection handshake.

Breakdown at every RTT, idle or loaded, with no bandwidth limit:

- scheduler queue p95 ≤ 0.2 ms
- browser stall p50 0.4–1 ms (p95 up to 4 ms at RTT 0, when the cell's first preflights run)
- TTFB ≈ RTT + server time (send ≈ 5.6 ms of server time, items 0.1–1 ms)
- body ≤ 3 ms, even for the 2.1 MB chat

For these fixture samples, the measured scheduler queue and browser stall were small. The remaining time includes the simulated link, fixture server work, serialization and client processing; it cannot be attributed exclusively to network transit. With 10–20 samples per cell, p95 is near the observed maximum and is not a stable population estimate.

Background metadata (the cost of the CLO-744 protection), p50/p95 of the scheduler queue alone:

| Cell | Queue |
| --- | --- |
| RTT 0 | 0.6/0.9 s |
| RTT 100 | 1.2/1.7 s |
| RTT 200 | 1.8/2.3 s |
| RTT 500 | 3.6/5.6 s |
| Git 3 s at RTT 100 | 9.3–18.6 s / up to 21.7 s; a whole refresh round takes 12–22 s |
| 5 Mbit/s | 5.2/8.7 s |

Requests per cell (RTT 100, loaded): 20 each of items, health and command, 53 metadata reads, 1 feed. Peak concurrent non-stream requests at the server: 4. Six connections through the proxy, all `http/1.1`. Bytes from the daemon per cell: about 15 MB. Every chat open reloads the whole history (`after=0`): 36 KB, 312 KB or 2.1 MB per navigation. Preflights: 8 in the first idle cell and 15 in the first loaded cell, then 0 (the preflight cache lasts 600 s per URL, and the cells share one window). Command retries: 0. Errors: 0 in both runs.

Reconnect (RTT 50, idle, all link connections dropped, 5 samples): the feed is connected again at 605/606 ms and the next health check answers at 708/711 ms. That is the 500 ms minimum backoff plus the new connection's round trips.

### Desktop main → backend (`callBackend`, one connection per call)

| Cell | revision | board | create task | TLS phase | Connections |
| --- | --- | --- | --- | --- | --- |
| HTTP, RTT 0 | 7.9/9.3 | 8.5/9.8 | 8.1/9.8 | — | 60 per 60 calls |
| HTTP, RTT 50 | 108/110 | 109/110 | 109/110 | — | 60/60 |
| HTTP, RTT 100 | 208/210 | 209/210 | 208/210 | — | 60/60 |
| HTTP, RTT 200 | 408/410 | 409/411 | 408/410 | — | 60/60 |
| HTTP, RTT 500 | 1009/1012 | 1010/1013 | 1009/1012 | — | 30/30 |
| TLS, RTT 0 | 11.8/13.2 | 14.1/15.6 | 13.6/15.6 | 3.9/4.5 | 60/60 |
| TLS, RTT 50 | 162/164 | 163/164 | 163/164 | 104/104 | 60/60 |
| TLS, RTT 100 | 312/314 | 313/315 | 313/315 | 203/204 | 60/60 |
| TLS, RTT 200 | 612/614 | 613/616 | 613/615 | 403/404 | 60/60 |
| TLS, RTT 500 | 1514/1522 | 1515/1523 | 1515/1522 | 1004/1009 | 30/30 |

Loaded cells (four background board loops) are within 10 ms of idle at every RTT, and their connections equal their calls (149–172). Every response was HTTP/1.1. The client offers no ALPN, so HTTP/2 is never negotiated. No calls failed (0 of 1,966 in run A and 0 of 1,963 in run B).

## What the baseline shows

1. **Measured foreground scheduler and browser delays are small under the modelled load.** Health, send acknowledgement and chat open take about one RTT plus server time at every RTT from 0 to 500 ms, and slow git (3 s per read) adds ≤ 7 ms at p95. CLO-744 holds: metadata waits in its own queue instead.
2. **The protection moves the cost to background freshness.** At RTT 100 a metadata read waits 1.2–1.7 s in the queue. With 3 s git it waits 9–22 s. Git status shown in the app can be that stale. Stage 2 should bound and coalesce this, not widen the permits.
3. **A shared, constrained link is the main foreground risk.** At 5 Mbit/s and 100 ms, opening the 2000-item chat moves 2.1 MB and takes 3.5 s. Health and send wait behind it (p95 2.2–3.5 s), and events arrive up to 3.4 s late. Bounded latest-page history (stage 3) and bulk limits (stage 2) address this. The queue that causes it is the link, not the app, so separate connections alone will not fix it.
4. **Each backend call pays a new handshake.** `agent: false` costs one extra RTT on plain HTTP (2 RTT per call) and two on TLS (3 RTT per call), and opens one connection per call. That is 100 ms extra per call at 50 ms RTT over TLS, 200 ms at 100 ms RTT, and 1 s at 500 ms RTT. A scoped keep-alive pool (stage 2) should bring a warm call down to about one RTT.
5. **The modelled renderer traffic shows no HTTP-level contention:** 4 permits in use at peak plus the feed, within Chromium's 6 per host. The earlier `check-request-starvation.ts` contention, in which 8 slow reads saturate the 6 connections without the scheduler, remains the reproduction of that mechanism.

## Repeatability

Runs A and B agree within about 1–2 ms at RTT ≥ 100 ms for both paths. At RTT 0–50 ms run A was up to about 16 ms higher at p50/p95 on some renderer cells (health at RTT 50, idle: 62/73 against 53/58), which is local scheduling noise. An earlier attempt (run 1) found a fixture bug: per-chunk timers delivered jittered chunks out of order and corrupted two responses. It was fixed with one ordered queue per direction and a regression test, then A and B were run. Run 1's numbers are discarded.

## Gaps (not measured; nothing above stands in for them)

- **Real SSH tunnel.** There is no sshd on this machine, and the docker test host (`apps/daemon/server/test-host`) is not running. Building it may download images, which would be external traffic. The proxy's extra RTT on new connections models only a channel open, not SSH flow control or the multiplexing of channels over one TCP connection.
- **Real daemon in the renderer path.** The renderer talks to a synthetic daemon (deterministic data and timings), not `apps/daemon` with SQLite, git or agents. Server times are the fixture's own.
- **Backend worker WebSocket and relayed chats.** Not timed: no relayed send, approval or transcript, no worker admission at 32 in flight, no worker restart. The backend has no chat data without paired worker daemons; `apps/daemon/test/backend-chats.test.ts` builds those, but this stage left that path out. Backend measurements cover task reads and writes only.
- **Packet loss, real bandwidth sharing, retransmission and TCP slow start.** The proxy only delays. The bandwidth cell is one FIFO bottleneck shared by all connections.
- **UI time.** Click-to-first-message stops at the transport: parsing and resolution of `getItems`. It does not include `StreamStore` or React rendering. Neither does any multiple-window or multiple-connection cell.
- **Expired credentials, paused feeds, 10–30 s git remotes** (3 s was used to keep the run short), bulk uploads and downloads, **HTTP/2** (neither Chromium against the synthetic daemon nor Node against the backend negotiated anything but HTTP/1.1, and neither server was tried with h2), **Windows**.
- Timing-Allow-Origin and Server-Timing are fixture-only headers. Production would not expose these phases without them.
