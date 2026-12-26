# CLO-959: live scratch-daemon recovery

Measured on 26 December 2026. This supplements the synthetic RootStore and desktop adapter measurements with a real daemon,
real interactive WebSockets, and the production RootStore, ProjectState, and StreamStore. All data is synthetic and held in
temporary directories; no production backend, account, SSH server, app process, or data directory is used.

The harness opens a temporary repository and chat, finishes a deterministic ScriptEngine turn, and appends 250 notes. It
enrolls that daemon into RootStore through the real HttpTransport and a loopback TCP latency proxy. The opened history has
251 rows. After workspace-offline and a real TCP drop, the daemon updates a retained note, truncates the final note,
appends a replacement at its reused sequence, and renames the chat. Recovery finishes only when the new feed acknowledges
its subscription and the project and stream expose all of those changes.

## Before and after

Baseline store source: `c545b5c3fa44cf32839a261ddf715245b921a88a`. Current source hashes and representative ordered frames
are recorded in [remote-live-results.json](remote-live-results.json). The wrapper substitutes baseline store sources while
leaving the checkout and the scratch daemon implementation unchanged. Values below are medians of three samples per cell.
Timings vary with this shared machine's load; request, socket, and byte counts do not depend on CPU scheduling.

| Added RTT | TCP stall | Root snapshot ready, before → after | Full recovery, before → after | Recovery requests | Snapshot reloads | Incoming socket payload |
| --- | --- | --- | --- | --- | --- | --- |
| 0 ms | none | 20.1 → 8.8 ms | 27.3 → 11.4 ms | 4 → 0 | 2 → 0 | 27,775 → 2,150 B |
| 80 ms | none | 250.8 → 249.8 ms | 661.1 → 245.3 ms | 4 → 0 | 2 → 0 | 27,779 → 2,153 B |
| 250 ms | none | 762.6 → 760.6 ms | 2,027.1 → 760.5 ms | 4 → 0 | 2 → 0 | 27,783 → 2,156 B |
| 250 ms | 1,000 ms | 764.2 → 757.8 ms | 2,657.0 → 1,384.1 ms | 4 → 0 | 2 → 0 | 27,783 → 2,156 B |

The stall pauses reading both TCP directions for one second, including newly accepted sockets. The latency proxy remains
active. The stall overlaps some connection setup, so it need not add precisely one second to the no-stall result.

At 250 ms RTT, complete recovery is 2.67× faster and incoming socket payload is 12.89× smaller. Initial root-snapshot
connection time is effectively unchanged. The speedup is not 10× in elapsed time.

### Ordered work

Before: request WebSocket handshake/ready (about two added RTTs), root snapshot (one RTT), project snapshot (one RTT),
history-journal delta (one RTT), feed WebSocket handshake/ready (two RTTs), then subscribe and agents reload together
(one RTT). At RTT250 the representative sequence sends root at 505 ms, project at 759 ms, history at 1,012 ms, then opens
the feed at 1,773 ms and receives its subscription acknowledgement at 2,025 ms. Four requests, two snapshot reloads,
one stream recovery, and an agents reload accompany the feed restart. Two TCP connections carry 1,339 B up and 28,251 B
down, including HTTP/WebSocket framing and handshakes.

After: feed WebSocket handshake/ready (two RTTs), then subscribe at the retained cursor (one RTT), followed by four
replayed mutation events. At RTT250 the representative sequence subscribes at 503 ms and receives its acknowledgement
and replay at 755 ms. No snapshots, stream journal, or agents reload run. One TCP connection carries 386 B up and
2,391 B down, including framing and handshake. The store keeps the history page and applies only the missed events.

## Correctness and checks

All 24 final recovery cases passed: three samples × four link shapes × before/after. Each verifies exact loaded item IDs
in order, the changed note body, absence of the truncated ID, the replacement ID at the reused sequence, the renamed chat,
no duplicate item IDs, retention of the older-page boundary, and the final daemon event cursor. This is real feed replay
through RootStore, rather than an explicit call to StreamStore.reloadAll.

Commands, both exit 0:

```sh
bun .briefback/runtime-speedup/tools/remote-live-run.ts current /tmp/clo959-remote-live-after.json
bun .briefback/runtime-speedup/tools/remote-live-run.ts c545b5c3fa44cf32839a261ddf715245b921a88a /tmp/clo959-remote-live-before.json
```

The benchmark defaults to three samples; `REMOTE_LIVE_SAMPLES` overrides that count. The build wrapper writes a temporary
bundle in its own tools directory and removes it afterward. Daemons, proxies, and their temporary data are closed and
removed in finally blocks. Both benchmark files passed Biome through stdin using the desktop scripts configuration;
the repository excludes `.briefback` from its ordinary lint file selection.

Supplemental worker inspection found no justified production change: durable and workspace sockets already start
independently; workspace disconnect aborts active operations; durable receipts and results survive reconnects; and the
backoff resets only after an authenticated welcome. Existing focused worker tests passed: heartbeat and limits, seven
tests; tunnel resilience, eight tests. The tunnel suite initially failed collection because generated i18n messages were
absent, then passed after the i18n build.

## Limits

This check uses Bun WebSockets over loopback HTTP, not Electron or TLS, and it simulates the workspace status notifications
from main. It verifies enrolled peer data recovery but does not time local navigation, list rendering, trust enrollment,
SSH setup, or a full desktop restart. The other CLO-959 harnesses cover those synthetic startup and render cases. Feed
cursor expiry and older-server compatibility belong to the focused tests and separate journal harness. All 251 rows fit
the latest-turn history page, so its older-page boundary is undefined; this workload does not exercise populated paging. No worker source
was changed by this investigation.


## Final source validation

After the final RootStore adjustment to retry interrupted agent metadata only when its status is not ready, the successful
metadata path above was unchanged. Its three-sample medians remain applicable. A fresh one-sample run of all four live
link shapes passed on the final sources:

```sh
REMOTE_LIVE_SAMPLES=1 bun .briefback/runtime-speedup/tools/remote-live-run.ts current /tmp/clo959-remote-live-final.json
```

Exit 0. Recovery was 11.6 / 249.0 / 760.4 / 1,383.5 ms at RTT0 / RTT80 / RTT250 / RTT250 with the one-second TCP stall.
All cases again used zero reload requests and received 2,150 / 2,153 / 2,156 / 2,156 bytes of socket payload. Exact IDs,
updated content, truncation/replacement, chat rename, and no duplication or loss passed. The final validation's source
hashes and ordered frames are appended under `finalValidation` in `remote-live-results.json`; all four hashes were checked
against the files after the run. This fresh run checks final-source correctness and does not replace the three-sample
performance comparison.
