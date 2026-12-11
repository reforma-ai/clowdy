# Interactive transport measurements

Task: CLO-746 Stage 4, compared with CLO-745. Acceptance is incomplete: history recovery awaits the journal, and real SSH, remote relay and Windows have not been measured.

## Method and scope

The existing CLO-745 fixture now accepts native sockets through production `InteractiveSession`, its daemon route allowlist and upgrade helper. Requests dispatch to the same synthetic HTTP handler as before. The renderer drives production `HttpTransport` and `StreamStore` in a hidden, disposable Electron window. This is an isolated fixture, not the running application. HTTP remains for health probes and bulk bodies.

Seed 745, two projects, six places, histories of 20/300/2000 items, latest-page reads of 200 items, 250 ms metadata work, 5 ms command work and 20 ms simulated agent work are retained. Loaded cells emit ten 1 KB events per second. The unchanged CLO-745 TCP shaper supplies RTT, uniform extra one-way jitter and a shared directional FIFO bandwidth cap. It does not simulate loss, congestion control or real SSH. Its queued bandwidth reservations survive canceled connections, so overload results cannot establish real TCP performance.

Backend socket mode uses production `InteractiveBackendPool` against the real disposable backend, over HTTP and pinned self-signed TLS. Existing pool and one-shot modes remain available for explicit HTTP comparison; they are fixture modes, not desktop compatibility.

The separate `check-transport-native.tsx` probe uses two real daemon harnesses with empty temporary stores and production `HttpTransport`. It checks socket snapshots against HTTP, then drops one target while reading the other. These small empty snapshots are correctness probes, not populated latency acceptance.

## Evidence

Runs and results are recorded below after completion. All commands run from `apps/desktop`, under `clowdy with-lock tests --`. No live app/data, production edits, full suite, commit or push.

The first matrix, `measurement-runs/invalid-cross-cell-replay.json`, exited 0 but is invalid for comparison: its synthetic socket event log persisted between cells and subscription cursor 0 replayed previous cells. The corrected fixture clears the synthetic log and cursor before each cell. Do not use the invalid run for acceptance. The initial three-sample `smoke.json` is setup evidence only.

## Interpretation limits

- Compare with the page-based HTTP candidate in `.briefback/remote-transport/final-matrix.md`, not only the full-history HTTP baseline: paging would otherwise be mistaken for a socket improvement. Earlier raw results remain in `remote-transport/baseline-runs/`.
- Resource Timing cannot report individual socket frames. Socket connect, first-byte, body and server phases are unavailable. The fixture observes enqueue-to-send for renderer requests, total call time and TCP proxy byte/connection counters. Backend per-call HTTP diagnostic counters do not apply in socket mode, even when their legacy numeric fields are zero.
- Cached reopen counts now include socket request frames as well as fetch calls. Opens assert expected row counts; command-event matching and held-feed delivery checks remain. Neither these checks nor a transport acknowledgement establish real agent execution or rendered UI latency.
- Held feed means application-level withholding, not a peer failing to read TCP. Held bulk and constrained bulk remain HTTP.
- Production uses two sessions. A representative one-versus-two-session comparison remains open; these results cannot establish that two is optimal.
- Real backend worker relaying, credential rotation under shaped load, multiple populated targets/windows, real SSH, packet loss, Windows and packaged application behavior remain unmeasured.
- History reconciliation, edit/truncate/delete recovery, gap handling and recovery bytes must be checked against the journal after it lands. The synthetic fixture has no durable journal and must not pass those criteria.

## Populated synthetic renderer results

Corrected matrix exited 0 with zero foreground errors and zero command retries in all 16 cells. All cached reopens issued zero HTTP or socket requests. Nominal nine samples per cell (three per history size), five at RTT 500 and six at constrained bandwidth (two per size). p95 is effectively a maximum at these sample counts, not a population estimate.

Send acknowledgement, p50/p95 milliseconds; HTTP is the earlier page-based candidate, with the later combined-admission follow-up used where available. These are historical comparisons, not concurrent randomized A/B runs.

| Cell | Socket | Prior HTTP |
| --- | --- | --- |
| rtt0-idle | 9.7/16.6 | 9.7/10.1 |
| rtt50-idle | 58.8/160.7 | 58.2/59.5 |
| rtt100-idle | 107.8/312 | 108.3/109.1 |
| rtt100-loaded | 108.1/310.2 | 108.4/108.9 |
| rtt200-idle | 207.9/611.4 | 208/209.1 |
| rtt500-idle | 508.5/1512.5 | 508.6/1008.3 |
| rtt100-loaded-git10s | 108/312.1 | 110/112.9 |
| rtt100-loaded-git30s | 107.7/309.7 | 109.3/112.3 |
| rtt100-jitter40-loaded | 160.4/400.8 | 151.8/179.5 |
| rtt200-jitter100-loaded | 360.2/794.5 | 305.1/396.4 |
| rtt100-1mbps-loaded | 1587.5/1789.2 | 1592.4/1808.8 |
| rtt100-2mbps-loaded | 846.2/949.5 | 847.8/957.4 |
| rtt100-5mbps-loaded | 402.1/442.4 | 400.6/441.8 |
| rtt100-feedheld-loaded | 108.2/309.3 | 108.3/109.1 |
| rtt100-bulkheld-loaded | 108.4/310.3 | 109.3/127.2 |
| rtt100-5mbps-bulkdownload | 1834.7/1990 | 1871/2005.6 |

Warm medians remain near one RTT plus 8 ms, comparable to optimized HTTP. Native sockets do not show a warm-latency improvement in this workload. Cold foreground establishment costs about three shaped RTTs: send p95 312/611/1513 ms at RTT 100/200/500, while warm medians are 108/208/509 ms. The feed connects first on the background session; it does not warm the separate foreground socket. The HTTP health probe also starts cold (about two RTTs). These cold samples must remain visible rather than being hidden as warm performance.

At 1/2/5 Mbit/s, large-page p50 is 1586/847/403 ms, still dominated by the shared bytes. Repeated HTTP bulk at 5 Mbit/s pushes send p50/p95 to 1835/1990 ms. Sockets do not remove bandwidth contention. Held Git 10/30 s leaves send medians at 108 ms; metadata deadline failures are counted separately in raw results.

Held feed delivered all 9 matched command events after release; last delivery was 52.8 ms after release. Held bulk kept send median at 108 ms, but cold socket establishment dominates its 310 ms p95, so this run does not establish a warm p95 improvement over the HTTP follow-up. History row counts were checked on every open.

## Real daemon probe

The first run exited 0: two empty real daemon targets each returned 9 socket snapshots equal to their direct HTTP snapshots. At RTT 100, target medians were 101.9 and 101.6 ms; maxima 311.4/303.3 ms include cold setup. Dropping target 0, then reading target 1 and target 0, completed in 455.6 ms including an intentional 50 ms settling delay. A final rerun strengthens the post-drop equality checks; its raw file supersedes these preliminary numbers.

## Commands and revision

Base revision: `62271e511b6268bc14c6cfef2e545d99a8337197`, macOS arm64. The checkout also contains concurrent, uncommitted journal/renderer and web work. The corrected renderer bundle was created around 01:40Z on 2026-12-11; its cold history opens use the new journal-aware store, but the synthetic handler has no journal cursor. Only initial opens and cache reuse are accepted here. Subsequent source changes do not retroactively change that bundled run.

Corrected populated matrix:

```sh
clowdy with-lock tests -- bun scripts/check-transport-baseline.ts --only renderer --rtt 0,50,100,200,500 --cells 'idle$|^rtt100-loaded$|jitter|mbps-loaded|feedheld|bulkheld|bulkdownload|git10s|git30s' --samples 9 --out ../../.briefback/interactive-websocket/measurement-runs/renderer-socket.json
```

Real backend socket matrix:

```sh
clowdy with-lock tests -- bun scripts/check-transport-baseline.ts --only backend --backend-mode socket --rtt 0,100,200 --cells 'idle$|^rtt100-loaded$|jitter40|5mbps-loaded|linkdrop' --samples 8 --out ../../.briefback/interactive-websocket/measurement-runs/backend-socket.json
```

Backend names include `http-` or `tls-`, so the anchored `rtt100-loaded` expression does not select that backend cell; loaded backend coverage is jitter and 5 Mbit/s.

Real daemon rerun:

```sh
clowdy with-lock tests -- bun scripts/check-transport-native.tsx ../../.briefback/interactive-websocket/measurement-runs/real-daemon.json
```

Focused fixture validation: Biome on the four changed scripts passed. `bunx tsc -p apps/desktop/scripts --noEmit` passed after the journal owner fixed its transient domain diagnostic. The page passed a temporary renderer-config TypeScript project (page plus renderer ambient declarations); temporary config removed. The real daemon probe runs under Bun and is deliberately outside the Bun-typed scripts TypeScript project because it imports browser renderer code; no separate static check of that mixed-runtime probe is claimed. Existing synthetic workload was extended rather than adding duplicate workload unit tests; real daemon probe adds the distinct shaped-link two-target check.

## Real backend native socket results

Socket matrix exited 0: all 12 cells (six plain, six pinned TLS) reported zero failed calls. Eight foreground samples per cell, six for bandwidth cells. The board contains 300 seeded tasks per space before fixture mutations; four background loops poll the other space. HTTP per-call instrumentation is inapplicable to WebSocket envelopes; only total time, status and link counters are interpreted.

| Cell | Board p50/p95 ms | TCP connections opened |
| --- | --- | --- |
| http-rtt0-idle | 9.4/18.8 | 2 |
| http-rtt100-idle | 111.6/318.3 | 2 |
| http-rtt200-idle | 206.5/613.8 | 2 |
| http-rtt100-jitter40-loaded | 160.6/182 | 2 |
| http-rtt100-5mbps-loaded | 2543.6/2628.8 | 2 |
| http-rtt100-linkdrop | 107.5/317.8 | 6 |
| tls-rtt0-idle | 9.9/23.3 | 2 |
| tls-rtt100-idle | 108.5/416.9 | 2 |
| tls-rtt200-idle | 208.8/813.1 | 2 |
| tls-rtt100-jitter40-loaded | 152/176 | 2 |
| tls-rtt100-5mbps-loaded | 2590.9/2776.4 | 2 |
| tls-rtt100-linkdrop | 108.1/413.7 | 5 |

Warm idle board reads remain near one RTT. Cold setup costs about three RTTs plain and four with TLS (RTT 100 maxima 318/417 ms). Link-drop cells include fresh setup and report zero failed calls, but drops occur before calls, so this does not test an unknown mutation outcome during an in-flight send. At 5 Mbit/s the shared link still dominates (2.54/2.59 s medians). Socket byte totals include envelopes/upgrade and TLS overhead. No backend feed or worker relay is exercised.

## Fresh backend HTTP comparison

The fresh HTTP pool run also exited 0 with zero failed calls. Same current backend, seed, 300-task initial boards, delays, sample counts and polling workload; sequential runs, no randomized repeats.

| Cell | Socket board p50/p95 ms | HTTP pool board p50/p95 ms |
| --- | --- | --- |
| http-rtt100-idle | 111.6/318.3 | 107.7/210.8 |
| http-rtt100-jitter40-loaded | 160.6/182 | 156.1/247.5 |
| http-rtt100-5mbps-loaded | 2543.6/2628.8 | 1382.1/1485.7 |
| http-rtt100-linkdrop | 107.5/317.8 | 108.1/209.1 |
| tls-rtt100-idle | 108.5/416.9 | 108.1/315.8 |
| tls-rtt100-jitter40-loaded | 152/176 | 161.4/373.7 |
| tls-rtt100-5mbps-loaded | 2590.9/2776.4 | 1431.1/1618.3 |
| tls-rtt100-linkdrop | 108.1/413.7 | 109/315.3 |

**Unresolved regression:** at 5 Mbit/s the native backend path is about 1.8 times slower than the HTTP pool in this fixture. Existing HTTP background admission yields to foreground, whereas the native session permits a different in-flight mix. This is a candidate mechanism, not an established causal result. Do not mark constrained-link responsiveness accepted. Investigate equivalent admission/byte budgeting and repeat the same fixture before attributing the result to sockets themselves. The shaper's FIFO reservations and sequential-run noise remain limitations. No production change was made.

HTTP pool repeat command:

```sh
clowdy with-lock tests -- bun scripts/check-transport-baseline.ts --only backend --backend-mode pool --rtt 100 --cells 'idle$|jitter40|5mbps-loaded|linkdrop' --samples 8 --out ../../.briefback/interactive-websocket/measurement-runs/backend-http-pool.json
```

## Final real-daemon rerun and remaining acceptance

The final real-daemon rerun exited 0 and now checks post-drop snapshots against the correct target's HTTP snapshot, not merely successful completion. Its raw results supersede the preliminary values above:

```json
[
  {
    "target": 0,
    "snapshot": {
      "n": 9,
      "p50": 102.4,
      "p95": 310.8,
      "max": 310.8
    },
    "link": {
      "connections": 1,
      "peakOpen": 1,
      "bytesUp": 1414,
      "bytesDown": 5984
    }
  },
  {
    "target": 1,
    "snapshot": {
      "n": 9,
      "p50": 101.7,
      "p95": 303.1,
      "max": 303.1
    },
    "link": {
      "connections": 1,
      "peakOpen": 1,
      "bytesUp": 1414,
      "bytesDown": 5984
    }
  },
  {
    "reconnectAndIndependentTargetMs": 459.37879200000043
  }
]
```

History journal implementation and its focused tests are now available in uncommitted shared-checkout changes (see `stage4-history.md`). Per the assignment, integrated journal recovery measurements remain deferred until parent integration. This synthetic server does not implement the journal; running its old forced-full-reload recovery cell would not establish incremental recovery. Parent independent review remains required.

## Journal acceptance follow-up

The parent authorized recovery measurements after the bounded atomic journal implementation and reviewer checks became available. This section supersedes the earlier deferred-recovery status. Revision `30523338f2fc9283ea2c113e6d0d3981dca939c9` plus current uncommitted history/fixture changes, macOS arm64.

`check-transport-recovery.tsx` starts an actual disposable daemon, seeds 2000 note rows with CLO-745 seed-745 large-history text (plus the fake agent's startup rows), and drives production `HttpTransport` and `StreamStore` through the unchanged TCP shaper. It checks initial paging, cached reuse, feed drop/reconnect, then updates a retained item, truncates the tail and appends at the reused sequence. The stream must retain its older-page boundary and show the edited/replacement rows without the removed identifier. Valid cursor recovery must be one finite response with three changes and no reset. An explicit full recovery reads the actual populated snapshot; 10,001 further revisions expire the original cursor and must return an authoritative full reset.

Command from `apps/desktop`:

```sh
clowdy with-lock tests -- bun scripts/check-transport-recovery.tsx ../../.briefback/interactive-websocket/measurement-runs/real-recovery.json
```

Exit 0. RTT 100 ms, no bandwidth cap: initial page 200 rows, 314.3 ms; cached load 0.07 ms and zero requests/bytes; feed reconnect 805.9 ms; valid recovery one request, 304.3 ms, 809 received socket payload bytes including connection/session traffic. Delta JSON body 481 bytes versus actual full reset JSON 2,244,171 bytes (about 99.98% fewer body bytes). Full recovery was warm: 116.4 ms and 2,244,231 received socket payload bytes. Expired cursor reset returned 2040 surviving rows in 116.8 ms. The cold delta has a new foreground socket after the drop; comparing its time directly with the warm full reset would confound connection setup and transfer size.

Limits: setup uses daemon domain helpers to create changes in temporary data; reads/recovery use the real socket and store. The feed reconnect is real, but this fixture explicitly calls `StreamStore.reloadAll()` after reconnect instead of mounting RootStore and waiting for its recovery trigger. Feed callbacks are observed without applying replayed rows into the stream, so RootStore watermark race protection remains covered by its separate tests, not this measurement. Socket byte counts are UTF-8 message payloads, excluding WebSocket framing/TCP/TLS; delta/full body bytes are JSON encodings of actual endpoint answers. This is a single deterministic scenario, not a latency percentile estimate. No daemon restart, UI transcript scroll anchoring or simultaneous live edit race is claimed by this check.

### Constrained-link recovery repeat

```sh
RECOVERY_BPS=5000000 clowdy with-lock tests -- bun scripts/check-transport-recovery.tsx ../../.briefback/interactive-websocket/measurement-runs/real-recovery-5mbps.json
```

Exit 0 at `a6fd629c7878b116db3b5299c2f135b6cdafaa27` plus uncommitted fixture work. Same populated dataset and assertions, RTT 100 ms / 5 Mbit/s: initial page 668.7 ms; cached load 0.15 ms, zero requests/bytes; feed reconnect 793.9 ms; valid delta 313.3 ms / 809 socket payload bytes; actual full reset 3718.6 ms / 2,244,231 socket payload bytes; expired reset 3707.5 ms and 2040 rows. Valid recovery is about 11.9 times faster than the warm actual full reset in this scenario despite cold foreground establishment. JSON body bytes remain 481 versus 2,244,171. This is one sample per outcome, not p50/p95.

The parent integrated commits while this thread worked; each raw file records its own revision. Later revised backend admission results are owned by the contention thread and supersede the earlier regression only where that thread's evidence supports it. This recovery fixture made no production changes.

## Isolated build and Electron attempt

```sh
clowdy with-lock tests -- bun scripts/check-transport-build.ts ../../.briefback/interactive-websocket/measurement-runs/isolated-build.json ../../.briefback/interactive-websocket/measurement-runs/isolated-scroll.png
```

Main/preload `buildMain` and Vite renderer production build both exited 0, twice. All build outputs and Vite dependency caches went to a fresh temporary folder, removed afterwards. No `dist`, installed application, daemon or live data was replaced. The renderer build emitted warnings (including direct eval/plugin timing); its complete output is in the raw JSON. No packaging/signing check was attempted.

Electron visibility: the second attempt first captured the static-fixture renderer after 15 seconds in a separate temporary-profile Electron. `isolated-scroll-initial.png` was inspected: sidebar chats, new-chat composer and workspace panel visibly rendered. This capture uses synthetic app fixtures, not the actual journal daemon; it establishes startup/rendering only.

**Scroll acceptance failed to run.** Both attempts of the existing `check-worktree-scroll.ts` timed out after 30 seconds (child exit 2, wrapper exit 1), waiting for `button[aria-label="Manage worktrees"]`. The rendered fixture has no such visible button; the second attempt's warm initial capture rules out a generally blank renderer, but does not establish why the selector is unavailable. The existing script's worktree-dialog test is also unrelated to transcript recovery anchoring. No scroll/history viewport stability pass is claimed. First-attempt raw output is retained in `isolated-build-first-attempt.json`; second in `isolated-build.json`. A transcript-specific Electron scenario with current navigation is still needed.

New fixture scripts: `check-transport-recovery.tsx` and `check-transport-build.ts`. Scoped Biome and scripts TypeScript passed. The mixed Bun/browser recovery fixture is executed under Bun; like the earlier native probe, no separate mixed-runtime static typecheck is claimed. No production changes or commits.

## Final transcript and RootStore acceptance

This supersedes the earlier missing transcript-scroll/RootStore-trigger evidence, within the seam limits below.

```sh
clowdy with-lock tests -- bun scripts/check-transport-transcript.ts ../../.briefback/interactive-websocket/measurement-runs/transcript.json ../../.briefback/interactive-websocket/measurement-runs/transcript.png
```

Exit 0, at revision `a6fd629c7878b116db3b5299c2f135b6cdafaa27` plus uncommitted fixture scripts. A fresh temporary Vite cache and Electron profile mount production `RootStore`, `StreamStore/RunStream` and `StreamView` with real shared styles. The transport seam uses `FixtureTransport` for metadata and a 600-row synthetic paged history with one journal delta. No actual daemon is connected in this Electron check.

Observed JSON:
```json
{"rows":400,"olderAnchorShift":0,"recoveryAnchorShift":0,"deltaReads":1,"feedSubscriptions":2,"recoveredTail":"Recovered authoritative tail","syncStatus":"connected"}
```

Initial history has 200 latest rows. The harness scrolls to an older reading position, records a visible message's top coordinate, clicks the actual Load older messages button, and asserts 400 loaded rows and at most 2 px movement of that same message. It then changes a tail row and invokes the status callback supplied by RootStore to the transport's subscription with `resync`. It never calls `streams.reloadAll` itself. RootStore must issue exactly one retained-cursor delta read, re-establish its feed subscription, finish connected, and expose the changed tail through the mounted stream. The recovery anchor is measured and asserted again. Both observed shifts were 0 px. `transcript.png` was inspected and shows rendered user/assistant messages at the retained reading position.

Combined evidence is intentionally split: the earlier populated real-daemon fixture proves native socket/journal recovery and bytes; this actual Electron renderer seam proves RootStore's resync trigger and transcript geometry. It is not one continuous real-daemon-to-Electron resync run. It does not prove physical wheel behavior, every message type, images changing height, viewport resize, Windows or native remote network conditions.

Two initial transcript harness attempts did not reach the fixture because the custom Vite handler was registered after the app fallback (timeout / fixture-not-initialized). Moving the handler into a configureServer plugin before the fallback resolved the harness error. The final raw JSON contains the successful run; these setup failures are not production defects. The older unrelated worktree harness timeouts remain recorded above and do not count against the transcript assertions.

New files: `scripts/check-transport-transcript.ts` and `scripts/transport-transcript-page.tsx` under `apps/desktop`. Scripts typecheck and a temporary renderer-config typecheck of the page both exited 0; temporary config removed. Scoped Biome passed. No full matrix, full suite, live app/data, production edit or commit.

### One versus two sessions

Still unmeasured. The production HttpTransport hard-wires independent foreground/background session instances, and the backend pool likewise uses distinct sessions. A representative single-session mode would require an adapter or production injection point, while pretending two client sessions share one socket would alter correlation and lifecycle semantics. That is beyond a cheap fixture-only probe here. Existing two-session results establish observed behavior only; they do not establish that two sessions are optimal. A follow-up should use the same seeded payloads and shaper with one shared production session versus two, checking both foreground latency and event/backpressure correctness.

## Final integrated checks and admission follow-up

The backend background admission follow-up (`a6fd629c7`) restores two concurrent background calls, one while foreground is active, and a bounded waiting queue. At 5 Mbit/s board p50/p95 (ms), HTTP/TLS native before 2544/2629 and 2591/2776; native after 1394/1479 and 1409/1600; fresh HTTP 1375/1478 and 1409/1598. Both modes completed 34 calls and approximately 7.8 MB; all comparison cells reported zero failures. Raw files: `backend-socket-admission.json` and `backend-http-admission-comparison.json`. Independent review found no defects, 9 focused tests and types/lint passed. Cold socket establishment is still about one RTT slower; no claim that WebSocket intrinsically lowers warm request latency.

Integrated candidate `a6fd629c7` plus fixture scripts: 142 daemon tests across native session/socket, backend socket/chat, HTTP history, edit and rewind (exit 0); 224 desktop tests across native renderer/main sockets, isolated daemon, service, StreamStore and RootStore (exit 0); 11 protocol tests (exit 0). Root lint, desktop source/scripts and protocol typechecks exited 0. Daemon typecheck exited 1 only on the seven previously baseline-reproduced browser-electron.test.ts errors. Isolated builds passed as above. Source path prefixes in recorded build and screenshot output were redacted before commit. Full suite not run; no live data touched.

Real SSH forwarding, actual packet loss, a representative one-versus-two-session comparison, multiple populated windows, and packaged Windows remain unverified. Backend metadata continues polling over the bounded background socket because the backend has no durable client event feed. The measured native transport matches optimized HTTP for warm calls and yields substantial savings on journal recovery rather than headline HTTP-to-WebSocket latency alone.
