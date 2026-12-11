# Stage 2 terminal backend review

2026-12-11, macOS, Bun 1.4.4. Reviewed uncommitted backend and protocol changes on HEAD `59decc72d2cddcfc302635bc44f75336b3e6cdcb`; fingerprints match the eight paths in the final section of `stage2-terminal-evidence.md`. The desktop implementation is concurrent and was not reviewed here.

## Assessment

The finite terminal policy and worker dispatch use the existing authenticated workspace session, negotiated operations, credit and cancellation lifecycle. The worker's terminal connector constructs a fixed native loopback target with the daemon's private credential. The reviewed changes expose no destination or general proxy parameter. No confirmed in-scope defect was found and no production files were changed. This review does not establish sustained terminal congestion behavior or all timing races; the stage remains incomplete.

## Client contract

Check each negotiated operation independently: GET `terminals?projectId=...`, POST `terminals`, DELETE `terminals/:id`, and WebSocket GET `terminals/:id/stream`, relative to the authenticated workspace session. Stream requests need the backend bearer and protocol headers, so desktop main owns the connection and credential. The socket carries native text JSON screen/exit and binary output; send binary input (at most 64 KiB per message) or text JSON resize with native bounds. Disconnect ends the attachment, not the shell; reconnect obtains the current native screen and must not replay input. No query, destination, command or credential belongs in this route. Full details and queue limits are in `stage2-terminal-evidence.md`.

## Checks

- `clowdy with-lock tests -- bun test test/backend-workspace-terminals.test.ts test/backend-terminal-wire.test.ts test/backend-workspace-sessions.test.ts test/backend-workspace-operations.test.ts --timeout 30000` from `apps/daemon`: exit 0, 27 passed, 346 assertions. Includes disposable native owner/member shells, output, input, resize, reconnect, revoke and session regressions.
- `bun run test -- src/backendWorkspace.test.ts` from `packages/protocol`: exit 0, 140 passed.
- `bun run typecheck` from `packages/protocol`: exit 0.
- Scoped `bunx biome check` on the five changed daemon source files, two daemon tests and two protocol files: exit 0.

Not checked: sustained terminal backpressure, extreme screen sizes, terminal-specific lease-expiry timing, packaged/Windows behavior, desktop integration, live hosts, full suite or app restart. Prior evidence records the existing daemon typecheck failures; daemon typecheck was not rerun here. No commit or PR was made.
