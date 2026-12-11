# Stage 2 streaming review

2026-12-11, macOS, Bun 1.4.4. Reviewed HEAD `1efebb7939d76a2d30887424795339f1cadb12cf` with the uncommitted Stage 2 paths listed in `stage2-streaming-evidence.md`, staged deletions/rename, and the review changes below. The parent plan and unrelated security review were left alone. `CLO-759` remains incomplete.

## Assessment and fixes

The slice uses the existing native daemon for its admitted operations, with a finite route policy and a separate authenticated worker channel. The existing scoped backend chat and auth paths remain in place. Native file reads, versions, conditional writes and errors were traced through the native route and exercised by the disposable fixture. No wider transport refactor was needed.

- The route policy rejects inherited object properties such as `constructor` as unknown query keys; a regression case extends the existing boundary table.
- Conditional headers longer than the wire limit are rejected with 400 instead of silently dropped. This prevents a guarded file write becoming an unconditional write. The file fixture checks the file stays unchanged.
- A worker `end` before response headers closes the invalid worker channel, settling the request instead of removing its deadline and leaving the response pending. A real authenticated worker socket exercises this case.
- Finite responses remain attached to their session until the backend response stream has drained. Revoking a session now errors an undelivered queued finite response even after the worker sent `end`; a focused session-boundary test controls that ordering. Bytes already handed to the network cannot be recalled.
- Closing a channel cancels a stalled source reader as well as its credit wait; finished requests remove their abort listeners. A focused test checks stalled source cancellation.
- Non-workspace requests with declared bodies above the previous 256 KiB listener limit are refused even for routes that ignore their body. JSON routes continue to enforce the limit while reading and browser auth retains its own lower limits. A fixture checks rejection does not revoke the credential. Workspace writes remain capped at 8 MiB.

## Checks

- `clowdy with-lock tests -- bun test test/backend-workspace-sessions.test.ts --timeout 30000` from `apps/daemon`: exit 0, 14 passed, 151 assertions, including disposable backend, enrolled worker and native daemon round trips, on the final production and test paths.
- `clowdy with-lock tests -- bun test test/backend-workspace-sessions.test.ts test/backend-worker-routes.test.ts test/backend-machine-workspace.test.ts test/backend-auth.test.ts test/backend-upgrade.test.ts --timeout 30000` from `apps/daemon`: exit 0, 61 passed, 498 assertions. Production paths were final; the subsequent change added only the queued-response regression test.
- `bun run test -- src/backendWorkspace.test.ts` from `packages/protocol`: exit 0, 50 passed.
- `bun run typecheck` from `packages/protocol`: exit 0.
- `bunx biome check` on server, store, worker, workspace, daemon adapter, workspace fixture and protocol source/test: exit 0, 10 files. `git diff --check`: exit 0.

## Limits and gaps

The native and remote APIs intentionally differ at the documented policy bounds: admitted routes and query shapes, 8 MiB writes, 1024-character conditional headers and a 30-second renewable session. Requests on routes that ignore a body and have no declared length were not separately tested against the former listener limit; JSON and browser-auth consumers enforce their own streamed limits. Network-buffered bytes already sent before revocation cannot be retracted. A stream may remain open during an external store mutation until the 250 ms sweep; ordinary grant mutations through dispatch sweep immediately. Native worker deadlines, abrupt network loss without close, all saturation limits, Linux packaging and desktop integration remain unverified as detailed in the evidence. No full suite, live host, app restart, commit or PR was run. The pre-existing daemon typecheck and backend fixture failures remain as recorded in the evidence.
