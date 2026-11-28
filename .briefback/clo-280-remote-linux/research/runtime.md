# Runtime, ownership and recovery

Snapshot: 2026-11-28 at `cf5c9466837683199efe4debc862dfe2e98d6f4d`. These are source observations, not Linux runtime test results.

## Startup and desktop coupling

`apps/daemon/src/main.ts` calls `loadConfig()` and `startDaemon()` directly under Bun; it requires no Electron window in this entry point. SIGINT and SIGTERM call `daemon.stop()`. `apps/daemon/src/daemon.ts` opens services, recovers runs before listening, and stops the server, terminals, driver and store on shutdown. `apps/daemon/package.json` exposes source start and a bundle script, but this is not evidence of a supported standalone Linux release or service.

`apps/daemon/src/config.ts` defaults to a random port and 32-byte random token per start, with `CLOWDY_PORT`, `CLOWDY_TOKEN`, data and directory overrides. The default engine is `fake`; real agent availability and credentials must be configured on the server. `packages/protocol/src/paths.ts` chooses `~/.local/share/clowdy/daemon` on Linux by default. `apps/daemon/src/instance.ts` takes a data-directory PID lock, writes port, token, protocol and PID to `daemon.json` with mode 0600 and removes its own record on stop. Lock recovery is based on PID liveness; PID reuse and filesystem permissions deserve deployment testing. The database, workspace files, agent credentials and daemon metadata all need a backup and permissions policy; backing up a live SQLite database requires a consistent method, not an arbitrary file copy.

`apps/desktop/src/main/daemon.ts` constructs a local `http://127.0.0.1:<port>` address and prepares the bundled Bun, entry, system skills and optional ripgrep; `daemonHost.ts` spawns a detached local child. `daemonProbe.ts` reads local metadata and probes local loopback. `daemonKeeper.ts` handles local bundle staleness and guards against replacing a newer daemon whose database may have migrated. This lifecycle must not be applied blindly to a separately managed remote service. `apps/desktop/src/main/protocol.ts` limits renderer connections to loopback HTTP and WebSocket, which a local SSH forward can retain.

## Events, terminals and agents

`apps/daemon/src/http/routes.ts` serves snapshots and event streams. `http/sse.ts` replays committed rows after a cursor and sends heartbeats. `apps/desktop/src/renderer/daemon/httpTransport.ts` retries the feed with 500 ms–10 s backoff, detects 30 s silence, tracks its cursor and requests resync on HTTP 410 when the cursor is ahead of the log. `setAddress` changes the destination for later retries. This is a useful reconnect foundation, not proof that switching to a different server or restoring all UI state is safe; cursors and identifiers need server identity isolation.

`apps/daemon/src/terminals/service.ts` owns terminal sessions in memory, not per WebSocket. A client disconnect leaves a running shell alive; an exited shell is listed for 30 minutes. `http/terminals.ts` authenticates WebSocket upgrade using a bearer encoded as subprotocol, and `apps/desktop/src/renderer/daemon/terminalStream.ts` retries and replaces the display with a fresh screen after reconnect. On daemon stop the service disposes shells; startup clears leftover terminal logs. No terminal reattachment across daemon restart is provided by these paths.

`apps/daemon/src/runs/driver.ts` starts engine work in the daemon's selected project or worktree directory. `engine/acp/discovery.ts` searches the server environment and login-shell PATH; `engine/acp/env.ts` constructs the agent environment. Tools, provider sign-in and credentials therefore need to exist on the Linux host and be usable by its service account. `runs/service.ts` `recover()` kills recorded surviving engine processes when identity matches, marks mid-turn and background-waiting runs interrupted, retains queued/blocked work for the driver and handles durable questions separately. `runs/notices.ts` tells parents about interrupted threads. A service restart cannot be advertised as preserving live turns.

## Files and local integrations

`apps/desktop/src/renderer/daemon/httpFileSystem.ts` provides HTTP list/read/write/delete and watch reconnect, including expected-version writes; `apps/daemon/src/http/fs-routes.ts` resolves project folder/workspace locations and operates on daemon-side paths. `apps/daemon/src/terminals/service.ts` `directoryIn()` resolves real paths and rejects escapes from the selected root. These facilities are a starting point for remote editing; watch gaps, conflicts, symlink and permissions behavior across reconnect still require tests.

`apps/desktop/src/main/ipc.ts` uses local Electron file dialogs and clipboard; `openWith.ts` uses the local machine's shell and filesystem. A remote path cannot safely be passed to these as if it were local. Define remote folder browsing, file transfers and remote-editor integration separately, including attachment import/export. Inspect every call site before claiming those flows work.
