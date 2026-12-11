# Stage 2 terminal management evidence

2026-12-11, macOS, Bun 1.4.4, base and current HEAD `ab051d6a57aac9a1c0690de68fdef7b78d3ffcc3`. Uncommitted work; no PR, app restart, live host or full suite. `CLO-759` remains In progress. Parent plan and concurrent renderer grant changes were left alone.

## Result and boundary

Native terminal **management** is implemented and exercised through the enrolled workspace session: project-filtered list, create in an existing project/folder (optional existing worktree), and close by native terminal ID. This is a partial result. The interactive vertical slice and the fallback's full native backend terminal lifecycle are **not complete**: duplex stream, user input, resize, reconnect screen and desktop TerminalSocket integration remain outstanding. Do not mark Stage 2 complete or activate renderer selection.

Management reuses the existing HTTP workspace service and its negotiated capabilities, credential checks, grants, epochs, leases, cancellation, capacity and bounded body transport. Both peers validate creation with the same strict schema and native `isTerminalSize`; native `resolvePlace` and TerminalService resolve the folder/worktree and enforce existence and terminal limits. No command field, destination, credential or relay was added. `terminal-stream` is still excluded from live operations. The desktop main adapter needs no management implementation change: the existing classifier/body/method forwarding handles these requests, keeping its private backend credential and loopback listener unchanged.

## Exact client contract

Use the existing authenticated workspace session endpoints and bearer/protocol headers. Consult `session.operations` independently for `terminal-list`, `terminal-create`, `terminal-close` before using each operation. Old peers negotiate their existing subset; the base seven remain unchanged.

| Operation | Session-relative request | Body / response |
| --- | --- | --- |
| terminal-list | GET `terminals?projectId=:projectId` | Required single projectId; native TerminalInfo[] |
| terminal-create | POST `terminals` | Native TerminalCreate, strict keys: projectId, folderId, workspaceId?, path?, cols, rows; native TerminalInfo |
| terminal-close | DELETE `terminals/:nativeTerminalId` | No query; native `{ok:true}` |

IDs use the existing `[A-Za-z0-9_-]{1,200}` policy. Creation path is folder-relative, may be empty, and refuses absolute paths, backslashes, dot segments and controls. Size uses native integer bounds (2–500 columns, 2–200 rows). The existing JSON 1 MiB cap applies on both peers; the backend listener's 256 KiB JSON precheck also applies to this small create request. Native statuses and response bytes pass through. A request without projectId cannot enumerate all machine terminals. Arbitrary DELETE routes still fail the finite policy.

There is no enrolled terminal stream client contract yet. Native reference remains `packages/protocol/src/terminals.ts`: text JSON screen/exit and resize, binary output/input with 64 KiB input frame limit, initial authoritative screen and shell lifetime independent of socket lifetime. A subsequent implementation must preserve that distinction, carry frames through a bounded typed terminal transport, bind it to the existing session revocation/cancellation lifecycle, and connect the desktop loopback upgrade handler to renderer TerminalSocket without input replay. Do not send a websocket route through WorkspaceLocalFetch's HTTP fetch path.

## Changed files

- `packages/protocol/src/backendWorkspace.ts`: three negotiated management operations, DELETE method, finite routes and strict creation schema
- `packages/protocol/src/backendWorkspace.test.ts`: route/body and mixed-version management policy checks
- `apps/daemon/src/backend/server.ts`: session DELETE dispatch (the policy still admits only terminal-close)
- `apps/daemon/test/backend-workspace-terminals.test.ts`: disposable enrolled backend/native terminal lifecycle
- `apps/desktop/src/main/backends/workspaceConnection.test.ts`: management through the unchanged main adapter

## Checks and observations

| Command | Result |
| --- | --- |
| protocol `bun run test -- src/backendWorkspace.test.ts` | exit 0, 140 passed |
| protocol `bun run typecheck` | exit 0 |
| daemon `clowdy with-lock tests -- bun test test/backend-workspace-terminals.test.ts test/backend-workspace-sessions.test.ts test/backend-workspace-operations.test.ts --timeout 30000` | exit 1: 23 passed, new terminal case expected 404 but native session authority returns 403 for another ungranted credential |
| daemon same lock, `bun test test/backend-workspace-terminals.test.ts --timeout 30000`, after correcting that expectation | exit 0, 1 passed, 21 assertions |
| daemon `bun run typecheck` | exit 1, same 18 errors recorded in workspace-reads evidence: browser-electron, interactive-execution-diagnostics and imported desktop renderer types; none in changed paths |
| desktop `bunx vitest run src/main/backends/workspaceConnection.test.ts src/main/backends/workspaceService.test.ts` | exit 0, 30 passed before adding terminal adapter case |
| desktop `bunx vitest run src/main/backends/workspaceConnection.test.ts -t 'native terminal management'` | exit 0, 1 passed, 20 skipped |
| desktop `bun run typecheck` | exit 0 before final test-only addition |
| `bunx biome check` on changed protocol, daemon and desktop test files | exit 0 |
| `git diff --check` | exit 0 |

The disposable fixture enrolled a native daemon in a temporary backend, created actual native shells, observed native list parity and running TerminalInfo, then closed them. Owner and explicitly granted member create/close passed. Scoped member opening was denied (403), another credential could not use the owner's session (403), revocation denied close (404), regrant did not revive the member's old session (404). Invalid size, traversal and command fields were rejected (400). Existing workspace health/files/SSE/watch and mixed worker/backend tests passed in the combined run.

Self-reviewed the finite policy and dispatch diff. Parent independent review is outstanding. No interactive shell input, printf fixture, screen, resize, output backpressure, terminal reconnect, websocket revocation or shell survival on client disconnect was tested. No Windows or packaged check. These are required remaining work, not passing claims.

## Continuation: typed native backend stream

This section supersedes the earlier management-only implementation boundary. Base was `ab051d6a5`; HEAD advanced concurrently to `88b0fbaf630158e5177b519763eccfe5a9897cfa`. The terminal changes remain uncommitted. The parent owns unrelated desktop service and plan changes.

Implemented paths added to the preceding list:

- `apps/daemon/src/backend/workspace/terminal.ts`: typed frame codec, input validation, bounded native loopback WebSocket attachment and backend client attachment
- `apps/daemon/src/backend/workspace/sessions.ts`: explicitly selected websocket terminal transport inside the same session request/cancel/credit lifecycle
- `apps/daemon/src/backend/worker/workspace.ts`: terminal upload is a lifetime stream rather than a file with a cumulative byte cap; existing credit window and concurrent-request limits still apply
- `apps/daemon/src/daemon.ts`: fixed private loopback native terminal connector; HTTP fetch remains unchanged for all other operations
- `apps/daemon/test/backend-terminal-wire.test.ts`: fragmented framing, binary fidelity and malformed input checks

### Stream interface

GET `/v1/workspace-sessions/:sessionId/terminals/:nativeTerminalId/stream` with a WebSocket upgrade, backend bearer authorization and the existing backend protocol header. Consult negotiated `terminal-stream` independently. Both current peers advertise it; old peers retain their negotiated subset. This endpoint accepts only the finite existing terminal ID route without query parameters. Backend authentication remains the existing header contract; browser token subprotocol support is not added here. Desktop main must own this connection and keep the backend token private.

The external socket uses the native contract directly: text JSON screen/exit from the daemon, binary output bytes, binary input bytes (at most 64 KiB per message), and text JSON `{type:'resize',cols,rows}` validated against native integer bounds. No command envelope exists. The worker connects only to its own loopback terminal stream with its own private daemon credential. It never receives a destination, port, credential or arbitrary URL from the client.

Internally the existing workspace request byte streams carry records: 1 byte (0 text, 1 binary), 4-byte big-endian payload length, then payload bytes. Maximum record payload 2 MiB accommodates the native serialized screen; incomplete, unknown-kind and oversized records fail closed. Existing credit windows are 256 KiB each way and active request capacity remains 64 global / 8 session / 16 machine. Input queues and socket send buffers have 256 KiB bounds; native output queue has a 2 MiB byte budget. Congestion disconnects the attachment, allowing reconnect to obtain a fresh native screen; no input is retained or replayed. Terminal streams have no cumulative lifetime byte cap, as distinct from a bounded in-memory queue.

Revocation, lease expiry and worker loss reuse the session pending-request cancellation path, aborting the native WebSocket and closing the client attachment. Client disconnect cancels the workspace request and native attachment. None of those attachment closures removes the TerminalService shell. The backend removes its HTTP response deadline once the stream starts, as for SSE. The stream shares session renewal and epoch checks; it never restores a canceled session.

### Observed continuation checks

- Protocol `bun run test -- src/backendWorkspace.test.ts`: exit 0, 140 passed (including updated live-stream negotiation expectation)
- Protocol `bun run typecheck`: exit 0
- Daemon `bun run typecheck`: exit 1, baseline 18 errors only after fixing two new queue-size callback typing errors; no remaining error in terminal paths
- Scoped Biome on eight changed source/test paths: exit 0; `git diff --check`: exit 0
- Disposable owner stream test: native authoritative text screen first, binary output, user-typed printf creates a fixture file exactly once, resize 93×31 appears in reconnect screen, same shell remains running after client disconnect, session deletion closes the attachment and shell remains running. Final focused run before adding member parameter: exit 0, 2 passed / 33 assertions
- Initial stream run exposed double-close of an already canceled upload controller; cleanup was made idempotent and the same test passed

Desktop TerminalSocket integration is still outstanding. The existing desktop local listener rejects all upgrades, so do not activate renderer selection. No Windows/package/live-host/app-restart/full-suite check was performed. Independent parent review remains required. Additional final combined check results follow below.

During the final combined run HEAD advanced again to `59decc72d2cddcfc302635bc44f75336b3e6cdcb` through concurrent work. Terminal files under test remained uncommitted. SHA-256 fingerprints at check time:

```text
b8c181a2bf4dd06410f117015a69729831d7053e4dda0b221415699f4f9bfc18  apps/daemon/src/backend/workspace/terminal.ts
965c80506c246d86ea96e09f439fdd3d48783c35c403d2119388e8d9b7db8833  apps/daemon/src/backend/workspace/sessions.ts
016f53e95ce90f410fad0251915045d4b3f76e29987fc35000aa809e6a506099  apps/daemon/src/backend/worker/workspace.ts
c7593f669f266b5921c1abb7c82bb7d9e1d66942e6ee94e0803b1b014cc37be7  apps/daemon/src/backend/server.ts
993918fe5fdf690556c1818a08cf6c0eb61f43aa95a7ca939d2a60ed171ece5c  apps/daemon/src/daemon.ts
770e2d4ebf3a7925e4f00b55ec0125f240913f5bfedf1705467fb2fb2d835a35  packages/protocol/src/backendWorkspace.ts
d6cf84e0d31bbb90a438c2d5e1aef9ffab278549b59f7af75cff99865c4eeda0  apps/daemon/test/backend-workspace-terminals.test.ts
02e281ea1ab7856cd238df9db2aa93c921a58247f06817153a0efbd52f0b64b6  apps/daemon/test/backend-terminal-wire.test.ts
```

The focused test command was initially refused by the shared test lock while the desktop agent ran checks. No lock was bypassed; the combined run started once it was available. Congestion behavior is bounded by code and existing generic workspace credit tests; terminal-specific sustained congestion, screen cap extremes and independent terminal lease-expiry timing remain untested.

Final combined command: `clowdy with-lock tests -- bun test test/backend-workspace-terminals.test.ts test/backend-terminal-wire.test.ts test/backend-workspace-sessions.test.ts test/backend-workspace-operations.test.ts --timeout 30000` in `apps/daemon`: **exit 0, 27 passed, 346 assertions, 53.04 s**. Both owner and explicitly granted member passed the interactive native stream fixture; member grant revocation closed its socket while leaving the shell running. Existing file/SSE/watch, renewal/expiry, credential rotation, cancellation and mixed-version workspace checks passed in the same execution.

## Desktop main terminal adapter completion

2026-12-11, HEAD `59decc72d2cddcfc302635bc44f75336b3e6cdcb` plus uncommitted terminal changes. Only `apps/desktop/src/main/backends/workspaceConnection.ts` and new `workspaceTerminal.test.ts` changed for this continuation. No renderer transport, main service, remote lifecycle, commit, PR or app restart.

The existing loopback listener now accepts classified native terminal upgrades only. It validates exact Host, existing optional `app://clowdy` Origin policy, and its independent local secret through bearer authentication or the native token subprotocol. A browser offering the native protocols receives only `clowdy.terminal.v1`. Neither token nor other local headers are forwarded to the backend. Main creates the upstream socket from the saved backend target and current selected session, with private backend bearer/protocol headers and saved CA; URL construction handles trailing slashes without accepting a caller destination.

The current session must be unexpired and explicitly advertise `terminal-stream`. The eight-request adapter capacity includes pending and active terminal attachments. Attachments join the existing stream AbortController set, so stop, lease expiry and identity/session loss terminate both sockets. A backend socket close also closes the local socket. Reconnection is a new attachment, never an automatic resend: no input queue or replay exists in main. A new native screen comes from the backend.

Frames retain ws's text/binary flag. Text input accepts only bounded native resize JSON with integer native size limits; binary input is capped at 64 KiB. Upstream payloads are capped at 2 MiB and text output must be native screen/exit JSON. Per-message compression is disabled. Both outgoing buffers are checked at 256 KiB before admitting another bounded frame (so the bound includes one in-flight frame, up to the 2 MiB screen cap). Congestion terminates the attachment and a reconnect obtains the native screen.

Fixture adapter tests observe the exact backend route and private bearer, the absence of forwarded local token subprotocol, first native screen, binary byte fidelity including non-UTF-8 bytes, text resize forwarding, no input replay on reconnect, bearer/subprotocol clients, stop cleanup, denial before upstream for wrong local credentials/origin/nonterminal route/extra query/old capability set, invalid resize and oversized input rejection, and lease expiry during a hanging renewal. The fixture does not create a real shell; the separate disposable backend/worker tests above create and interact with the real native shell. A single process test spanning Electron-main adapter → disposable backend → enrolled native daemon was not run. Renderer selection and an actual Electron TerminalView were not activated or exercised.

Final desktop file fingerprints:

```text
c19e6455632d64b255d7e55d11e4e714f05a11b94de88a6abcb6caa74feef7ea  apps/desktop/src/main/backends/workspaceConnection.ts
37c1ff5b4437fdef2647d7a8142bfbba6cba642ef68ca0f5077047a5c9f3d87d  apps/desktop/src/main/backends/workspaceTerminal.test.ts
```

- Desktop `bun run typecheck`: exit 0 (including scripts), after final URL construction change
- Scoped Biome on both desktop files: exit 0; `git diff --check`: exit 0
- Protocol `bun run test -- src/backendWorkspace.test.ts`: exit 0, 140 passed again
- First desktop terminal + workspaceConnection focused run: exit 0, 24 passed; final rerun after URL construction change recorded below
- Backend's prior combined 27-test regression remains the evidence for unchanged backend files; terminal lifecycle regression is repeated below

Self-reviewed credential separation, upgrade admission and abort/socket cleanup. Independent parent review remains outstanding. Terminal-specific sustained congestion and Windows/package behavior remain untested.

Final results: desktop `clowdy with-lock tests -- bunx vitest run src/main/backends/workspaceTerminal.test.ts src/main/backends/workspaceConnection.test.ts`: **exit 0, 24 passed** after the final URL construction edit. Backend `clowdy with-lock tests -- bun test test/backend-workspace-terminals.test.ts test/backend-terminal-wire.test.ts --timeout 30000`: **exit 0, 4 passed, 53 assertions**. HEAD advanced concurrently to `5de08170b07a74b3c73b06056cb356063213c23a`; backend terminal implementation fingerprints still match those recorded above. Desktop adapter source/test remain uncommitted. This thread created no commit or PR.
