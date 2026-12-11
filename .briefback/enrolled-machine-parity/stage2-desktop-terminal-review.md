# Desktop terminal adapter independent review

2026-12-11, macOS, HEAD `5de08170b07a74b3c73b06056cb356063213c23a` with uncommitted desktop and concurrent protocol/renderer changes. Reviewed `apps/desktop/src/main/backends/workspaceConnection.ts`, `workspaceConnection.test.ts`, `workspaceTerminal.test.ts`, the native terminal contract and Stage 2 evidence. No production edits were made.

The adapter admits the classified terminal route with its own local credential and Host/Origin checks, then uses the selected session and private backend credential for the upstream connection. The finite frame checks, bounded buffers, abort cleanup and fresh attachment on reconnect match the documented design. No confirmed in-scope defect was found. The review does not establish all timing races or sustained congestion behavior; no broader refactor was warranted.

Fingerprints at check time (SHA-256):

- `workspaceConnection.ts`: `c19e6455632d64b255d7e55d11e4e714f05a11b94de88a6abcb6caa74feef7ea`
- `workspaceConnection.test.ts`: `4b01899db5986c9ea0c4bfd1bbe85784b9789324d80f3ce931c5659b843be5eb`
- `workspaceTerminal.test.ts`: `37c1ff5b4437fdef2647d7a8142bfbba6cba642ef68ca0f5077047a5c9f3d87d`

Checks:

- Desktop `clowdy with-lock tests -- bunx vitest run src/main/backends/workspaceTerminal.test.ts src/main/backends/workspaceConnection.test.ts src/main/backends/workspaceService.test.ts`: exit 1, 40 passed and one preflight test failed (expected 403, got 204). The terminal and service test files passed. Concurrent protocol operation changes may affect this test; integration needs investigation.
- Desktop `bun run typecheck`: exit 1, concurrent `src/renderer/daemon/enrolledTransport.test.ts:171` has a `() => void` versus `() => undefined` mismatch, outside this review's ownership.
- Root `bunx biome check` on the three desktop paths above: exit 0.

Not checked: a single disposable backend/worker through the desktop adapter, real Electron terminal view, sustained congestion, live host, Windows, packaged app, full suite or app restart. The adapter tests use a fixture; separate backend evidence covers disposable native shells. No commit or PR; `CLO-759` remains open.

## Parent integration rerun

On HEAD ccf0eedbd with the uncommitted terminal adapter and concurrent workspace-action/protocol/main/renderer changes, the old refused-route preflight fixture now uses shutdown (still outside the workspace policy); the former tested path is being added as a typed workspace action by a separate thread. No production adapter change was needed. The concurrent renderer test annotation and protocol typing issues were resolved by their owners.

`clowdy with-lock tests -- bun run test -- src/main/backends/workspaceTerminal.test.ts src/main/backends/workspaceConnection.test.ts src/main/backends/workspaceService.test.ts` in apps/desktop: exit 0, 41 tests passed. Desktop `bun run typecheck`: exit 0. Scoped Biome on the three adapter files and git diff check: exit 0. This supersedes the failed concurrent-check entries above. Actual full desktop-to-worker acceptance remains outstanding.
