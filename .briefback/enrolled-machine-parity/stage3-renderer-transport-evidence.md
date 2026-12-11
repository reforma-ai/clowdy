# Renderer enrolled transport compatibility

Implemented for CLO-760 on 2026-12-11. CLO-760 remains incomplete. No commit, PR, UI activation, live host, app restart or full suite.

## Revision and scope

Final focused run: HEAD `59decc72d2cddcfc302635bc44f75336b3e6cdcb` plus these uncommitted renderer changes:

- `apps/desktop/src/renderer/daemon/config.ts`
- `apps/desktop/src/renderer/daemon/httpTransport.ts`
- `apps/desktop/src/renderer/daemon/httpFileSystem.ts`
- `apps/desktop/src/renderer/daemon/sse.ts`
- `apps/desktop/src/renderer/daemon/sseFeed.ts` (new)
- `apps/desktop/src/renderer/daemon/enrolledTransport.test.ts` (new)

Concurrent backend, protocol, main, plan and security edits were present and left alone. Main's local-backend composition commit landed during this work. Parent owns independent review and integration.

## Integration seam

`HttpTransportOptions.mode?: RendererTransportMode` accepts `'interactive' | 'enrolled-http-sse'`. Default is interactive. `DaemonConfig` and the trusted bridge argument of `resolveDaemonConfig` carry the same optional field. Later main/root integration can pass `{ url, token, mode: 'enrolled-http-sse' }` for an explicitly selected enrolled adapter. URL query parameters cannot select the mode. Mode is fixed for a transport instance; create a fresh instance/window when changing machine identity or mode. `setAddress` remains the existing same-environment daemon replacement seam.

Enrolled requests reuse existing route methods, HTTP scheduling bounds, response errors, file versions and communication tracking. The event feed uses authenticated native SSE, applies each increasing cursor once, resumes after disconnect, and ends with `resync` on HTTP 410 or a native resync frame so the existing caller can request a fresh snapshot. The direct file watch uses native SSE and the existing resync/reconnect/status loop, never the socket or legacy bridge fallback. Redirects remain refused. There is no local fallback.

`TerminalSocket` is unchanged and remains available for the separate terminal integration. No claims of terminal activation or complete operation parity are made here. InteractiveSocket instances remain lazy and unused in enrolled mode for requests/feed.

## Checks

All commands run from `apps/desktop` unless stated otherwise:

- `bun run test src/renderer/daemon/enrolledTransport.test.ts src/renderer/daemon/httpTransport.test.ts src/renderer/daemon/httpFileSystem.test.ts src/renderer/daemon/config.test.ts src/renderer/daemon/interactiveSocket.test.ts src/renderer/daemon/requestScheduler.test.ts src/renderer/daemon/terminalStream.test.ts src/renderer/daemon/sse.test.ts`: exit 0, 8 files / 177 tests passed
- `bun run typecheck`: exit 0 (desktop source and scripts)
- Root `bunx biome check` with the six renderer paths above: exit 0
- Root `git diff --check`: exit 0

New scripted fetch fixtures verify root snapshot over HTTP without interactive sockets, live event deduplication and cursor reconnect, HTTP 410 recovery, native resync frame termination, unsubscribe cancellation, and native file-watch resync/reconnect/cancellation. Existing HTTP/file system suites cover native errors and file versions; interactive, scheduler and terminal suites cover unchanged ordinary daemon behavior. The closest existing suites are `httpTransport.test.ts` and `httpFileSystem.test.ts`; this separate suite isolates explicitly negotiated enrolled mode from their ordinary interactive/socket fixtures.

An initial cancellation test exposed a pending SSE reader that depended on fetch abort propagation. `readSse` now optionally cancels its reader directly on abort, and the test passes. A later event fixture used the wrong event name; corrected to the protocol's native `clowdy` event before the final run.

## Limits

Fixtures use scripted fetch/ReadableStream, not an actual enrolled backend or Electron. No live SSH tunnel or physical local app was exercised; ordinary transport regression tests passed. No root/main/shared types or machine UI was changed. Negotiation, identity-safe activation, offline/revocation UI, terminal integration, real adapter round trip, independent review and packaged acceptance remain for the parent. A retry already sleeping can retain its bounded timer until it wakes, but unsubscribe prevents further requests/events.

## Superseding independent review

The independent reviewer fixed stale feed responses after address changes and buffered watch frames after unsubscribe. Final focused tests: 179 passed, desktop typecheck and scoped lint passed. See `stage3-renderer-transport-review.md`. The main/root integration must reload on machine or mode changes and deliver address changes only within the same machine. Actual adapter round trip and activation remain outstanding.
