# Stage 4 matrix (CLO-745)

Candidate against baseline on the extended fixture. Everything below was read from the JSON in [archived baseline-runs](https://github.com/reforma-ai/clowdy/tree/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/remote-transport/baseline-runs). Where a number is a simulation, the text says so.

## Conditions

- macOS arm64, Electron 45, Bun 1.4.4, 2026-12-10/11, loopback only, temporary profile and store. No live app or data.
- HEAD moved during the runs because other chats committed auth and web work. The measured files (`StreamStore.ts`, `httpTransport.ts`, `requestScheduler.ts`, `main/backends/client.ts`) did not change from `b06b5f058` (`git diff --name-only b06b5f058 HEAD` lists none of them). Recorded revisions: candidate A `b06b5f058`, full-history baseline `44949282c`, one-shot baseline and candidate B `5568dbd1e`. All were dirty with these fixture edits.
- Runner hash at launch: `88d194a3…`. After the runs one fix was made, `drop = true` for the backend `linkdrop` cell (it had defaulted to false, so the first run never dropped a link; that cell was rerun separately), plus a removed debug line. Runner now `f6f0583b…`. Other fixture files: `transport-baseline-backend-client` `8da7fa0f`, `-lib` `1a682b74`, `-page.tsx` `376eaea2`, `-proxy` `521df818`.
- Files changed (fixture only): `apps/desktop/scripts/check-transport-baseline.ts`, `transport-baseline-page.tsx`, `transport-baseline-lib.ts`, `transport-baseline-backend-client.ts`.
- Runs (all in [archived baseline-runs](https://github.com/reforma-ai/clowdy/tree/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/remote-transport/baseline-runs)):
  - `final-candidate-a.json`, `final-candidate-b.json`: candidate renderer plus pooled backend. Exit 1, caused only by the backend 1 Mbit/s cells (below).
  - `final-baseline-fullopen.json`: renderer, chat open as full history. Exit 0.
  - `final-baseline-oneshot.json`: backend, one connection per call. Exit 1 (its TLS 1 Mbit/s cell).
  - `final-candidate-linkdrop.json`, `final-baseline-linkdrop.json`: backend dropped-link cells.
- Repeat command: `bun scripts/check-transport-baseline.ts [--open page|full] [--backend-mode pool|oneshot] [--only renderer|backend] [--cells <regex>] [--samples N] --out f.json` from `apps/desktop`. A full run takes about 17 minutes.

## What changed in the fixture

- The synthetic daemon now serves `/v1/runs/:id/items`. With `history=page` it mirrors `listItemPage`: the latest 200 rows below `before`, ascending, and a `before` boundary when older rows remain. Without it, the full array. The daemon's extra rule (open approvals and unanswered questions prepended to the latest page) is not modelled: this data has none.
- The page drives the app's real `StreamStore` and `RunStream`. A cold open is a fresh store per sample, `hold` plus `load()`. A cached reopen releases the hold and holds again on the same store. Recovery holds four chats loaded, drops the link, waits for the feed, then calls `StreamStore.reloadAll()`, which the fixture invokes itself to stand in for the app's resync.
- Baseline "full" is the same `RunStream` over a transport without `getHistory`, so it reads `?after=0`. It is a simulation of the earlier behavior on the candidate code, not a run of the earlier revision. The stage 1 numbers in `baseline.md` used the chat route and agree with it.
- New cells: Git remotes held 10 s and 30 s, jitter ±100 ms at RTT 200, bandwidth 1, 2 and 5 Mbit/s, dropped link at RTT 50, 200 and 100 ms with 5 Mbit/s, a held feed, a held bulk download with a second download queued, and repeated 1 MiB bulk downloads on a 5 Mbit/s link. The backend adds jitter, 1/2/5 Mbit/s and a link drop before every fourth sample.
- Resource Timing now also records bytes and rows. Background failures (deadline, full queue) are counted per route instead of failing the cell.

## History: first messages and bytes (renderer, run A candidate against full-history baseline)

Chat open = `load()` until ready, p50/p95 ms. Same seeded data (short 20, medium 300, large 2000 rows).

Bytes per open, p50: short 35.7 KB both; medium 210 KB against 312 KB; large 185 KB (207 KB in the 10-sample cells) against 2.09 MB. The large chat moves about 91% fewer bytes. The medium chat shows the 200-row page limit, not a 2000-row one.

| Cell | open large A / B / baseline | health A / baseline | send ack A / baseline | send → event A / baseline |
| --- | --- | --- | --- | --- |
| RTT 0 idle | 5.7/9.9, 7.1/10.7, 9.1/13.4 | 4.7/5.5, 4.1/9 | 9.7/10.1, 9.3/13.5 | 31/32, 31/35 |
| RTT 50 idle | 53/54, 54.5/58.9, 59.5/63.3 | 52.8/54.9, 53.7/63.1 | 58.2/59.5, 59.1/63.1 | 78/80, 79/83 |
| RTT 100 loaded | 102.8/103.8, 105.2/106.8, 107.7/108.2 | 102.9/104.1, 103/107.9 | 108.4/108.9, 108.5/110.5 | 129/131, 129/131 |
| RTT 200 loaded | 203.5/204.9, 204.8/208.3, 208.6/214.1 | 203.2/204.7, 203.5/214 | 208.2/209.2, 208.5/214 | 229/230, 229/233 |
| RTT 500 loaded | 503/503, 503/505, 509/510 | 502/1002, 505/1003 | 508/1008, 509/1009 | 529/1029, 530/1029 |
| RTT 100 slow Git 3 s | 103/105, 106/108, 108/110 | 103/105, 104/109 | 109/109, 109/111 | 129/130, 129/132 |
| RTT 100 slow Git 10 s | 103/105, 108/113, 110/115 | 103/104, 104/113 | 109/109, 109/114 | 129/130, 130/134 |
| RTT 100 slow Git 30 s | 103/105, 106/110, 110/116 | 103/105, 104/116 | 109/114, 109/116 | 129/131, 130/133 |
| RTT 100 ±40 jitter | 157/159, 162/176, 171/177 | 146/172, 137/172 | 152/180, 160/178 | 168/203, 174/205 |
| RTT 200 ±100 jitter | 322/379, 352/371, 337/397 | 312/382, 301/392 | 305/396, 292/394 | 356/412, 322/379 |
| RTT 100, 5 Mbit/s | 437/437, 441/442, **3479/3482** | 400/441, 446/3460 | 401/442, 575/3479 | 401/442, 576/3480 |
| RTT 100, 2 Mbit/s | 937/945, 938/940, **8529/8532** | 847/956, 1287/8529 | 848/957, 1288/8532 | 849/958, 1289/8535 |
| RTT 100, 1 Mbit/s | 1769/1770, 1773/1776, **16952/16953** | 1590/1806, 2451/16953 | 1592/1809, 2454/16962 | 1594/1818, 2455/16981 |

Baseline columns here are the full-history run; the three-value open-large cells list A, B (repeat), baseline.

- On unconstrained links the open takes one RTT plus server time for both. Paging changes the open only by the body: p50 within ±5 ms of the baseline at RTT ≥ 50, and about 2–4 ms faster at RTT 0 (5.7 against 9.1 ms), where the 2 MB body cost shows. A and B agree within 1.5–2 ms p50 at RTT ≥ 50.
- On constrained links paging is the difference. At 5/2/1 Mbit/s the large open is 8×/9×/9.6× faster, health and send acknowledgements are no longer queued behind it (5 Mbit/s: 446/3460 → 400/441), and events arrive on time. What remains at 1 Mbit/s (about 1.8 s) is mostly the 207 KB page and the other foreground bodies sharing the link.
- Whole run, one RTT-100 loaded cell: item bytes 14.9 MB → 2.76 MB (−81%) for the same 20 navigations. At 1 Mbit/s the full baseline opened 21 connections (against 6) in the cell, since long-held sockets stall.
- Cached reopen: 0 requests in every cell of both candidate runs (summed reopens in A and B: 0 requests), `load()` p50 ≤ 0.1 ms. This is the in-store cache of `StreamStore`, not a persistent one.
- Foreground scheduler queue p95 ≤ 0.8 ms in every cell. Command retries 0. Errors 0 in all three renderer runs. Protocol `http/1.1` only. 40 preflights across the whole run.

## Background metadata, Git held 10 s and 30 s

Identical in the candidate and in the full-history run (the scheduler is the same code):

| Cell | background reads that hit the 30 s deadline | queue of one read |
| --- | --- | --- |
| Git 3 s | 0 | git-status 12.4 s p50, 18.6 s p95 queue |
| Git 10 s | 11 of the cell's reads (git-status 5, git-head 4, worktrees 1, projects-info 1) | rest queue behind 2 permits |
| Git 30 s | 15 (6, 6, 2, 1) | every admitted read ends at its deadline |

Foreground stays at RTT + a few ms in all three (health p95 ≤ 116 ms, send ≤ 116 ms), so held Git reads do not stall chat open, health or send. The cost is metadata freshness: with 10 s Git a refresh round does not finish, and failures are counted rather than retried. That follows from the CLO-744 two-permit design; stage 3's backoff reduces how often the app asks, which this fixture (a fixed 1 s re-poll after each answer) does not exercise.

## Probes

- **Held feed (simulated, the daemon keeps frames back; not a stalled TCP connection):** 20 sends at RTT 100 kept health 103/104 and send ack 108/109 ms, i.e. the held feed does not delay foreground reads. After release all 20 held events (and 94 frames in all) were delivered, the last 52 ms later, in order, none lost.
- **Held bulk download plus a second queued behind it:** the second download stayed queued 8.9 s (A; 9.2 s B; 8.7 s baseline) behind the held first one (bulk permit is 1), then completed 207–210 ms after the first was cancelled. The daemon saw the cancel (`heldOpen` 1, `heldReleased` 1), so cancellation frees the permit and the connection. **Finding:** foreground paid for it: send ack 162/211 ms and health p95 151 ms against 108/109 and 104, in A, B and the baseline alike. The browser stall of the send is 54 ms p50 and 104 ms p95 (about one new connection RTT). Cause: the held bulk (1), the feed (1), two metadata permits and the foreground requests need more than Chromium's 6 connections per host. The scheduler reserves permits but not a connection for foreground. The cost is at most ≈ one RTT at p95, but it is reproducible. Not fixed here (outside owned files).
- **Bulk on a constrained link (5 Mbit/s, repeated 1 MiB downloads, 11 completed):** foreground p50 about 1.8 s for all of open, health and send, in all three runs: the bulk stream shares the link, which the app cannot schedule below TCP. The scheduler queue was ≤ 0.1 ms. Large open on the baseline was 4.9 s, on the candidate 1.9 s.
- **Dropped link (feed reconnect, renderer):** the feed is back at 604–610 ms (RTT 50), 905–910 ms (RTT 200), 706–711 ms (RTT 100, 5 Mbit/s), health 707–716, 1307–1316 and 909–916 ms. Candidate and baseline agree. **Finding:** recovery after the drop reloads whole histories in both modes, 4.80 MB for four held chats, 7.8 s at 5 Mbit/s (reload p50 118/413/7795 ms). `RunStream.reload` after feed loss is a full snapshot by design (stage 3 has no trustworthy change cursor), so paging does not reduce this cost.
- **Dropped link (backend pool), rerun with `drop` working, RTT 100:** 60 calls, link dropped before samples 4, 8, 12, … : 0 failures, 0 stale-socket retries, 18 sockets opened (42 reused). Board p50/p95 112/213 ms HTTP and 113/323 ms TLS (the p95 is the first call after a drop, which opens a new socket: 2 RTT over HTTP, 3 RTT over TLS). The one-shot baseline: 213/217 and 317/322 ms with 60 sockets. A pooled call is faster at p50 but a call after a drop costs the old handshake.

## Backend (pooled candidate against one connection per call), p50/p95 ms, `board` read

| Link | HTTP pool A / B / one-shot | TLS pool A / B / one-shot | Sockets (pool / one-shot, loaded) |
| --- | --- | --- | --- |
| RTT 0 | 7.6/8.5, 11.5/13.2¹, 11.3/13.5 | 13/14, 16/18, 16/19 | 5 / 169 |
| RTT 50 | 56.8/57.7, 61.3/63.4, 108/111 | 61.8/64, 66/68, 166/169 | 5 / 161 |
| RTT 100 | 108/110, 112/115, 211/216 | 112/129, 117/122, 318/320 | 5 / 157 |
| RTT 200 | 209/214, 212/215, 412/416 | 212/216, 217/219, 619/622 | 5 / 152 |
| RTT 500 | 510/1012, 513/1015, 1009/1014 | 511/1517, 519/1524, 1521/1525 | 5 / 74 |
| RTT 100 ±40 jitter | 162/185, 159/187, 241/250 | 164/184, 173/191, 385/417 | 5 / 156 |
| RTT 200 ±100 jitter | 348/396, 332/383, 487/503 | 341/391, 319/406, 763/841 | 5 / 150 |
| RTT 100, 5 Mbit/s | 1608/1693, 1606/1691, 2736/2820 | 1899/2610, 1898/2621, 3188/4978 | 5 / 74 |
| RTT 100, 2 Mbit/s | 4497/7070, 4497/7048, 7276/7359 | 5126/6684, 5129/6697, 8098/8232 | 5 / 74 |

¹ At RTT 0 the pool is ≈ 3–4 ms faster in run A and about the same as the baseline in run B (the A/B difference is local noise).

- Pool saves 1 RTT over HTTP and 2 RTT over TLS from the p50 at every RTT ≥ 50 ms, repeating stage 2's figures in a second run, with 3–5 sockets in place of up to 173. Failed calls: 0 everywhere except the 1 Mbit/s cells.
- **1 Mbit/s backend cells saturate the link and fail:** four background board loops plus foreground exceed the 15 s call timeout. Candidate: 34 failed calls on HTTP and 32 on TLS (62 and 49 sockets opened, since timed-out sockets are replaced); one-shot: 0 on HTTP and 32 on TLS. The cell shows that a link this size cannot carry the fixture's background board load, not that the pool is slower, but it is not a clean pass and the exit code 1 of the runs comes from it. The fixture does not track the call timeouts for the candidate separately from abandoned connections.

## Thresholds the data supports (fixture conditions only)

- Chat open, health and send over an unconstrained link: ≤ RTT + 6 ms at p50 and ≤ RTT + 12 ms at p95 for RTT 0–500, except that p95 at RTT 500 includes one extra RTT for the first request on a new connection. Scheduler queue p95 ≤ 1 ms.
- Large chat open bytes ≤ 210 KB (one page); on 5 Mbit/s, p95 ≤ 450 ms; at 1 Mbit/s ≈ 1.8 s.
- Warm backend call ≈ RTT + server time (≤ RTT + 12 ms p95 over HTTP and TLS) with at most 5 sockets in the fixture.
- Cached reopen: 0 requests.
- Held feed: no foreground delay; held bulk: one extra RTT at p95 for foreground (above).
- With 10 samples per cell p95 is near the maximum, so none of these is a population estimate.

## Not measured, or not valid

- **Packet loss (1–3%) is not modelled.** The proxy sits above the kernel's TCP and only delays chunks; a delay model would not be loss, and kernel-level shaping (`dnctl`/`pfctl`) needs root and would affect other traffic. No loss number is reported.
- Real SSH tunnel, real remote worker or relay, the real daemon with SQLite, Git and agents, multiple windows or connections, expired credentials, worker restart, HTTP/2, Windows, and UI render time after `load()`: unmeasured. A real-Electron UI check of scroll anchoring with older pages is also unmeasured. The relay path is covered only by the separate `512f7f6bc` acceptance notes, not this fixture.
- Daemon-side paging cost with SQLite and unresolved-decision retention: the daemon's own tests and the stage 3 byte check cover it; this fixture's route is a copy of the page rule.
- A stale-socket retry was never observed in the pooled link-drop cell (`retriedCalls` 0), so that path is covered only by `client.test.ts`.
- The main-process `reloadAll` after a resync is invoked by the fixture, not by the app's own feed handler.
- Typecheck: `bunx tsc -p scripts --noEmit` and the page checked with a temporary renderer-config tsconfig (removed after): exit 0. Biome on the six fixture files: clean. `transport-baseline-lib.test.ts`: 5 passed (run before the last edits; the lib change since adds types only).

## Follow-up: combined background admission

The renderer now caps the combined metadata and bulk workload at two per origin (metadata ≤2, bulk ≤1). A queued bulk request gets the next free slot; metadata keeps at least one slot. This leaves three of Chromium's six HTTP/1 sockets available for foreground when one feed is open. The isolated follow-up ([archived held-bulk-followup.json](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/remote-transport/baseline-runs/held-bulk-followup.json)) passed all cells with zero renderer errors: held-bulk send p95 211→127 ms, browser stall p95 ~104→1 ms; slow Git health p95 ≤112.5 ms. The 5 Mbit/s bulk case still saturates link bandwidth (foreground ~1.6–1.9 s); socket stall is reduced, not link transmission time. Metadata throughput falls while bulk holds a permit. One slow-Git 3 s short-open sample stalled 204 ms; cause unverified. Independent review found no defects; 27 scheduler tests passed in four runs, scoped Biome clean. The broader renderer-daemon suite had 615 pass and 3 failures reproduced with the HEAD scheduler (two blob content-type expectations and the backend worker fixture). No live app/data used.

## Follow-up: backend background yielding

The pool caps new background admissions at one while foreground work is active (two when idle), retaining FIFO and separate foreground socket capacity. See [archived yield-candidate.json](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/remote-transport/baseline-runs/yield-candidate.json). At 1 Mbit/s HTTP foreground p95 improved by ~3 s and all foreground calls succeeded; failed background calls fell 34→26. TLS failures fell 32→20, with one foreground mutation failing on a closed socket and not replayed. At 2 Mbit/s all calls succeeded and HTTP/TLS board p95 improved 7070→5225 / 6684→4293 ms. At 100 ms unconstrained RTT foreground p95 remained ~110–112 ms. The 1 Mbit/s cells still exit 1; the proxy's FIFO shared byte queue accepts server bytes at loopback speed, cannot reclaim already booked bytes when cancelled, and can close a socket while bytes are queued. Four background board loops plus foreground demand exceed 1 Mbit/s. This is an overload observation, not an acceptance pass or proof of real TCP behavior. Independent review found no defects; 185 backend tests passed, including 13 client tests rerun by reviewer; scoped Biome and desktop types passed.
