# Remote store comparison (CLO-959)

26 December 2026. Baseline source: `c545b5c3fa44cf32839a261ddf715245b921a88a`. Three samples per case,
interleaved baseline/current, baseline/current, baseline/current. The runner substitutes baseline source for
`RootStore`, `DaemonSession`, `ProjectState` and `ActivityStore` while bundling; it never changes working-tree files.
The final current sample records the SHA256 of all four inputs. Raw samples, ordered calls, byte counts and the
separate real-daemon journal check are in `remote-measurement.json`.

## Scope and limits

The comparison runs production stores with `FixtureTransport` and synthetic asynchronous round-trip delays under
Bun on macOS arm64. A real React observer renders a minimal chat list in happy-dom. The clock starts at RootStore
construction; module load and Electron startup are excluded. This is a store-level benchmark, not a measurement of
launching the full desktop app or its complete sidebar. The desktop connection and actual-daemon transport checks
supply separate network evidence. No real account, cloud, daemon data directory or SSH target is used.

Each cell has one enrolled device while a separate local fixture loads. Healthy workspace resolution takes one
RTT; slow adds 800 ms; dead returns offline after 1500 ms; stalled adds 1200 ms to workspace resolution. During
stalled recovery, each read and feed subscription waits its RTT plus 1200 ms. This models a held response, not
TCP packet loss/retransmission. Local reads have zero added delay.

`localReadyMs` ends once the local selected project's snapshot is ready. `connectMs` ends when the enrolled peer's
root snapshot is usable (the feed connection and agent load continue independently). `recovery.ms` ends when the
feed reports connected. The copied journal check below uses real scratch daemon sockets through the existing
latency proxy.

## Medians (milliseconds)

| Added RTT | Device | Local ready before → after | Connect before → after | Recover before → after |
| --- | --- | --- | --- | --- |
| 0 | Healthy | 18.3 → 15.7 | 24.4 → 27.2 | 21.0 → 3.2 |
| 0 | Slow | 2.9 → 2.8 | 810.0 → 810.3 | 6.7 → 1.5 |
| 0 | Dead | 5.8 → 3.0 | Offline at 1505.0 → 1507.5 | — |
| 0 | Stalled | 3.9 → 3.2 | 1211.0 → 1206.3 | 3605.5 → 1200.8 |
| 80 | Healthy | 2.8 → 4.9 | 166.1 → 166.7 | 242.8 → 80.5 |
| 80 | Slow | 2.5 → 3.3 | 966.5 → 968.3 | 244.8 → 80.5 |
| 80 | Dead | 6.8 → 2.6 | Offline at 1508.1 → 1504.2 | — |
| 80 | Stalled | 2.4 → 2.4 | 1371.0 → 1367.3 | 3844.0 → 1281.2 |
| 250 | Healthy | 6.1 → 2.6 | 507.8 → 505.9 | 753.2 → 250.7 |
| 250 | Slow | 3.4 → 2.7 | 1310.8 → 1307.1 | 755.0 → 250.8 |
| 250 | Dead | 5.3 → 2.2 | Offline at 1508.6 → 1510.1 | — |
| 250 | Stalled | 3.9 → 3.6 | 1706.5 → 1712.0 | 4352.5 → 1450.6 |

Local startup already proceeds independently of the device. Store connection has the same required work before
and after; there is no demonstrated improvement there. Short reconnects at nonzero RTT and under stalls improve
about 3x, not 10x. The first healthy cell includes cold store/JIT overhead; small zero-RTT timing differences are noisy.

| Scenario | RTT 0 before → after | RTT 80 before → after | RTT 250 before → after |
| --- | --- | --- | --- |
| Unchanged short reconnect | 7.4 → 1.4 | 243.8 → 80.5 | 753.1 → 251.0 |
| Expired-feed full resync | 5.6 → 7.5 | 243.4 → 243.2 | 753.5 → 753.7 |

An expired feed still takes the full authoritative snapshot path. This fixture opens no transcript history,
so parallelizing project and stream reloads cannot improve its resync timing. Equal snapshots now avoid rerendering
the chat list even on that necessary full path.

## Ordered work and counts

Initial store connection, both revisions:

1. Workspace resolution (one simulated round trip; the separate desktop benchmark covers its actual probes)
2. Root snapshot, then publish the usable peer
3. Feed subscription and agent read begin together

Short offline → connected recovery, baseline:

1. Root snapshot: 4686 JSON response bytes
2. Project snapshot: 16395 JSON response bytes
3. Feed subscription and agent read begin together; agent response: 7499 bytes

Thus baseline recovery performs three reads, two snapshot applications and one feed subscription, with
28580 JSON response bytes. The feed connection waits three serial round trips (snapshot, project, subscribe).
The fixture contains one loaded remote project and no opened transcript; stream reloadAll has no reads here.

Short recovery, current:

1. Subscribe from the retained event cursor
2. Replay the one missed chat update; no snapshots or agent/model/git-provider reloads

Current recovery performs zero reads and zero snapshot applications. Its one missed chat event contains 307 JSON
bytes (separately counted in samples 2 and 3); snapshot response bytes are zero. These figures exclude wire framing,
subscribe messages, TLS and transport headers; zero snapshot bytes does **not** mean zero traffic. With no missed
change, only the subscription runs.

For every case, direct RootStore field mutations observed by MobX are 0 before and 0 after. Peer plus ProjectState
field mutations fall from 20 to 6. These are observable-field changes, not the count of every nested map operation.
The actual minimal React chat list renders once when the missed chat update arrives, before and after. An unchanged
short reconnect renders it 1 → 0 times, and an equal expired-feed resync renders it 1 → 0 times. The missed update is
present after recovery and chat ids remain unique. This fixture correctness check concerns chat upserts, not
message journal durability.

## Separate real-daemon journal check

The existing `apps/desktop/scripts/check-transport-recovery.tsx` failed only its obsolete assumption that the first
load contains exactly 200 rows: it returned ready with 2001. The owned copy `tools/remote-journal.tsx` changes that
assertion to require a populated history of at least 2000 rows; production code and the existing script are unchanged.
It ran against an empty temporary daemon using the fake engine and the existing TCP latency proxy at RTT 100 ms,
with CLI credentials removed and PATH set to ordinary system tools. Exit code 0.

Observed: cache hit 0 requests/0 bytes; feed reconnect 810.9 ms; cursor delta recovery 1 request/932 socket payload
bytes versus full reload 1 request/2226637 bytes. It asserted an edited row's new value, removed-row absence,
replacement at a reused sequence, retained older-page boundary, three finite delta changes without reset, full
populated reset, and an expired cursor's authoritative reset. This check exercises production HttpTransport and
StreamStore, independently of the RootStore fixture comparison.

## Reproduce

From this worktree, after `bun install --frozen-lockfile`, generate ignored prerequisites if missing by running
`bun run build` in `packages/i18n` and `packages/icons`.

```sh
bun .briefback/runtime-speedup/tools/remote-store-run.ts c545b5c3fa44cf32839a261ddf715245b921a88a /tmp/remote-before.json
bun .briefback/runtime-speedup/tools/remote-store-run.ts current /tmp/remote-after.json
```

Repeat each command three times in alternating order and compare medians. Each invocation removes its generated
bundle on exit. The raw JSON contains every call's relative start/end and response size, so serial waits remain visible.
The journal check is a separate command:

```sh
env -u CLOWDY_CLI_URL -u CLOWDY_CLI_AUTH -u CLOWDY_CLI PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin bun .briefback/runtime-speedup/tools/remote-journal.tsx /tmp/remote-journal.json
```

Use the absolute path to Bun when it is not on that sanitized PATH. Production data and cloud are never required.

## Final source validation

After the median comparisons, resume was wrapped in an action and gained a conditional retry for agent metadata that is not ready. These recovery-only changes do not run in the initial-startup UI harness. A final current fixture sweep after both fixes exited 0, retaining zero snapshot reads, one 307-byte replay event, six peer/project field changes and one required changed-list render; unchanged reconnect and equal full-resync list renders stay zero. Its four input hashes and every cell are recorded as `finalValidation` in `remote-measurement.json`. The original three-sample medians are retained rather than mixing in this validation run.
