# Remote connection delivery (CLO-959)

Worktree: `/Users/bionic/Clowdy/workspaces/clowdy/K9AC1TXF/clowdy`, branch
`clowdy/speedup-remote-connections`. Parent plan: `../plan.md`. Baseline:
`c545b5c3fa44cf32839a261ddf715245b921a88a`. All test services and data were disposable and local.

## Evidence

- [Desktop connections](remote-desktop.md): production probes through the existing TCP latency proxy, independently
  scheduled device connection/enrollment, ordered requests, channel counts, bytes and medians
- [Store comparison](remote-measurement.md): healthy/slow/dead/stalled device startup and recovery at RTT 0/80/250,
  three interleaved samples, actual React observer list renders, observable mutations and ordered request traces
- [Actual daemon recovery](remote-live.md): production stores and HttpTransport against a scratch daemon with TCP
  latency and a paused-reader stall, exact message IDs/order, edits, truncation/reused sequence and chat rename
- [Electron App/Shell startup](remote-ui.md): 72 isolated starts of the actual UI, including process launch,
  navigation, module parsing, layout and paint; six usable local chat rows for every device/link condition

Each note names its raw JSON and runnable harness. Store readiness and full desktop launch are explicitly distinguished.

## Settled and implemented

The earlier reconnect-lag fixes remain: failed cloud reads retain navigation, shared directory refreshes preserve
equal objects, wakes are debounced, resync is single-flight, and connecting cards remain delayed.

Short workspace outages retain the feed cursor while project and stream state remain intact. Activity is hidden
offline but retained privately, including in-flight read/draft acknowledgements. An authorized reconnect restores it
and follows the cursor. Existing feed refusal triggers authoritative resync for a discarded cursor; stale state,
replaced transports, revoked/incompatible connections and interrupted resyncs cannot take this shortcut. The 30 s
stale-state expiration clears the retained activity too. No new server API is required.
Interrupted agent metadata is retried on resume; an already successful catalog is retained without another request.

Equal snapshots retain project data, map and entity identities. Full resync still refreshes comment, timeline, pull
request and archive revisions because the snapshot cannot describe all their changes. Project and transcript reloads
now run together after the root snapshot arrives.

Independent SSH connection/enrollment work no longer waits on another device. Short mutations retain their queues;
explicit install/uninstall and host trust operations retain their exclusive lifecycle. Required direct health and
authenticated membership checks run concurrently, and both must pass. SSH ControlMaster and per-target HTTP/TLS
keep-alive pools were already present. No authorization, host-key or trust check was removed. The 10 s authorization
revalidation and existing liveness intervals remain. Worker inspection found no justified production change.

## Verification and review

Self-review covered canceled/replaced sessions, repeat offline signals, interrupted resync, paused acknowledgements,
stale state, old optional snapshot fields, generation checks and device isolation. Independent review is deferred
to the parent. No visible layout or copy changed.

- App focused tests: RootStore 43, reconnect 13, ProjectState 61, ActivityStore 41, StreamStore 31: 189 passed
- Desktop: three focused suites initially passed 160 tests; the final remote service suite passed 56 after two new
  isolation cases, for 162 distinct current tests across those suites
- Daemon worker heartbeat/limits: 7 passed; tunnel resilience: 8 passed
- App and desktop typecheck/lint passed; desktop lint retained four existing informational findings
- Regression checks show local load, Space switch and send complete with a device that never answers; missed chats
  appear once; expired resumed cursors reload authoritative chats/activity; equal snapshots retain lists; revocation
  prevents paused activity from returning

The new snapshot-identity and short-outage tests failed against the baseline and passed after the changes. The prior
failed-open retry test now expires the peer first, because a short outage correctly needs no snapshot read. New tests
cover distinct retained-cursor and unchanged-identity behavior absent from the closest existing reconnect/snapshot tests.
Self-review also reproduced an interrupted agent read remaining failed after a resumed feed; its regression fails
without the conditional metadata retry and passes with it. The short-outage test covers both a main-process status
notification and reopening through the ordinary asynchronous device-open path.

Full workspace tests and the integrated gate remain with the parent. The main checkout, live app, production cloud
and user SSH servers were not used or changed.

## Integration

No changes are required in `packages/app/src/daemon`, `apps/daemon/src/http/routes.ts` or the database. Resync background
lane scheduling remains coordinated with CLO-956. No ownership boundary was crossed.

Desktop commit `181a5f7c8` was automatically pushed by Clowdy's git wrapper despite the no-push brief. Subsequent commits
use system git to avoid that automatic push. The parent integrates the branch; it was not merged or switched.

Implementation commits: `181a5f7c8` (desktop connection scheduling/probes), `d0cd5a849` (retained feed recovery and stable
snapshots), `1c368c6be` (interrupted metadata retry and asynchronous reopen regression). Benchmark and check artifacts
are delivered separately so the parent can audit them without mixing them into the production diff.

The raw samples the notes name (`remote-*.json`, 9,000 lines) are in history only: `git show b243c6d50:.briefback/runtime-speedup/research/<file>`.

After the independent review: a resumed device's last state stays hidden until the device answers the subscription, so a chat
deleted during the outage is not shown for a round trip, and never when the cursor was discarded. One-sample rerun of
`remote-live-run.ts`: 11 / 246 / 760 / 1,391 ms, zero reload requests, as before.
