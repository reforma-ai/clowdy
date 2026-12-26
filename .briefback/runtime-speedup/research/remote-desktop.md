# Desktop remote connections (CLO-959)

Baseline: `c545b5c3fa44cf32839a261ddf715245b921a88a`, macOS arm64. Worktree only; scratch loopback servers
and temporary environment stores. No user daemon, cloud or SSH connection was used. Raw samples:
`remote-desktop-results.json`.

## Findings and changes

- `WorkspaceConnection.#probeDirect` awaited public health, then the authenticated worker membership read. Both must
  pass, but neither request depends on the other. They now run concurrently and retain every validation. The backend
  relay probe was already concurrent with the direct probe. The 10 s authorization revalidation interval remains intact.
- `RemoteService.connectAuto` used Promise.all around jobs placed on one mutation queue; each job retained the queue until
  SSH discovery and tunnel startup finished. One absent device therefore blocked all following devices. Connection setup
  remains serialized, but the caller awaits the network result after releasing the queue. Manual Connect uses the same
  arrangement. Saving a changed target, including reconnecting the original target after a failed save, also releases the
  queue before waiting for the connection. Disconnect generations, pause/dispose cancellation, persistent store mutations and installation locking
  stay in place.
- `RemoteService` enrollment had one global promise queue. It now queues by device, retaining duplicate suppression and
  current-connection checks. `BackendService.#syncOnConnected` likewise starts independent SSH device enrollment together.
- SSH already uses ControlMaster with strict host key checks on supported platforms. Backend HTTP/TLS already has a
  per-target keep-alive pool. No replacement pooling layer or new protocol was needed.

## Measured comparison

Production WorkspaceConnection with the existing transport-baseline TCP latency proxy. Three interleaved baseline/current
trials per row, medians in milliseconds. The proxy models one RTT for each new channel plus request/response latency.
The stall delays both scratch server responses by 500 ms, modeling stalled response delivery, not TCP packet loss.

| Added RTT | Response stall | Before connect | After connect |
| --- | --- | --- | --- |
| 0 ms | none | 11 | 7 |
| 80 ms | none | 343 | 169 |
| 250 ms | none | 1012 | 508 |
| 0 ms | 500 ms | 1011 | 507 |
| 80 ms | 500 ms | 1335 | 668 |
| 250 ms | 500 ms | 2012 | 1007 |

Before: open channel → GET health → response → open channel → GET backend-worker → response → connected.
After: open both channels → GET health + GET backend-worker → both responses → connected. Each row has two requests,
264 request bytes, 423 response bytes, two channel opens, zero reloads. Peak simultaneous channels rises from one to two.
The high-latency improvement is about 2x, not 10x. A reconnect uses these same probes; complete feed recovery is measured
separately by the coordinating thread.

RemoteService scheduling isolation uses the real service and scratch persisted environments with scripted Connection
objects, not a real SSH server. The first connection takes its normal latency plus a 500 ms stall; the next is healthy.
Three trials per row, baseline/current run concurrently to limit machine-load skew. These milliseconds are scheduling
evidence, not end-to-end SSH connection times.

| Scripted connection latency | Healthy device before | Healthy device after |
| --- | --- | --- |
| 0 ms | 502 | 0 |
| 80 ms | 664 | 82 |
| 250 ms | 1004 | 251 |

Before, healthy startup begins only after the slow connection completes. After, both start in the same millisecond. The
regression suite also covers a device that never responds: a healthy device still connects, and disconnecting the absent
device allows connectAuto to settle. The scheduling harness makes no network requests and cannot count bytes or RTTs.

## Reproduction

- `bun .briefback/runtime-speedup/tools/remote-desktop.ts` checks the current direct probe behavior.
- To interleave an old implementation, write the chosen revision's workspaceConnection.ts beside its source as a temporary
  `.speedup-baseline.ts`, then set CLO959_WORKSPACE_FILE to that absolute path while running the same harness. Remove the
  temporary file afterwards. The recorded baseline was also measured before editing.
- `bun .briefback/runtime-speedup/tools/remote-auto.ts` checks current scheduling. CLO959_SERVICE_FILE can similarly name
  a temporary old remote/service.ts beside its source. Temporary environment stores are removed by the harness.

## Checks and limits

- `bun run test src/main/remote/service.test.ts src/main/backends/workspaceConnection.test.ts src/main/backends/service.test.ts`
  in apps/desktop: 160 passed, exit 0. After adding the stalled-enrollment and edit-reconnect isolation regressions,
  `bun run test src/main/remote/service.test.ts`: 56 passed, exit 0 (the other two suites were unchanged).
- `bun run typecheck` in apps/desktop: exit 0, covering main/preload/shared and scripts. This ran after all production edits.
- Full `bun run lint` in apps/desktop: exit 0, 341 files, four existing informational regex-escape findings in the untouched
  browser-observation fixture. The four changed desktop files also passed separately. Benchmark files live under the repository's ignored Biome
  path and were formatted through Biome stdin. `packages/i18n` build generated missing ignored locale outputs, exit 0.
- The new auto-connect test differs from the existing auto-connect preference test by holding the first device indefinitely.
  The new enrollment test differs from the reconnect deduplication test by holding one device's pairing request indefinitely.
  The edit-reconnect isolation test differs from existing target-change and rollback tests by hanging the changed device's
  network startup while another device is saved and connected.
  Existing lifecycle and queued-installation tests were adapted to retain their outcomes without relying on cross-device
  connection serialization.
- No UI presentation changed. No live app startup, actual SSH/TLS server, OS sleep, production cloud, RootStore render count
  or end-to-end message recovery is claimed by these desktop-only measurements. The coordinating thread owns those checks.
- Explicit Trust still serializes host-key verification; install/uninstall keep their existing exclusive server-operation
  lifecycle. These operations can wait for their requested server. Ordinary saved-device startup and editing release their
  mutation slot before network startup completes.

Self-review: independent device startup cannot write credentials or loosen authorization; all mutations still enter the
existing queue. Both direct probes must pass before the route becomes usable. Older responses without membership fields
retain their existing behavior. Existing rotated-token, wrong-membership, incompatible-protocol, relay fallback and stream
preservation tests passed.
