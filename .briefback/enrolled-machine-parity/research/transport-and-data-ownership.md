# Transport and data ownership

## Summary

The window talks to exactly one daemon at a time over plain HTTP, SSE and WebSocket with a bearer token. Three things can provide that daemon today:

1. **This computer's daemon** (the default): started and kept by the desktop main process, with `daemon.json` holding its port and token.
2. **An SSH environment** (Settings > Environments, still present after Stage 5): main runs `ssh -N -L` to the host's loopback daemon, checks `/v1/health` and `/v1/power` through the tunnel, and hands the window a `{ url: 127.0.0.1:<local>, token }` address. Switching reloads the window.
3. **The collaboration backend** (shared Spaces): not a daemon at all. The renderer calls backend routes through main's generic `checkBackendPath` proxy, and each chat is pinned to a machine. The worker inside each machine's daemon executes a short list of operations (`BACKEND_MACHINE_OPS`).

Enrolled machines are paired with a backend, so they have a worker, and the worker already runs inside the machine's own daemon. What is missing is a way for the window to reach that daemon's full HTTP surface through the backend, without SSH.

## Direct retired, environments kept (current state)

- Stage 5 (`89e4ea211`, plan `.briefback/unified-machine-connections/plan.md`) removed the Direct API-key mode: the incoming daemon listener, `directConnection.ts`, `directProxy.ts` and the Direct management routes. Saved Direct records stay on disk and fail closed.
- Kept (`stage5-evidence.md`): SSH install, update and host-key trust, the SSH daemon tunnel, the base bearer authentication and the loopback HTTP, SSE and WebSocket transport.
- `apps/desktop/src/main/remote/` is therefore live code, not dead code: `RemoteService` (`service.ts`), `RemoteConnection` (`connection.ts`), `daemonSource` (`source.ts`), `holdLoopbackPort` (`probe.ts`), `KnownHosts` and `confirmHostKey` (`trust.ts`), and the OpenSSH runner (`ssh.ts`). `main/index.ts` creates it (`createRemoteService`, ~line 583).
- `EnvironmentsPage` is rendered inside Settings > Machines (`features/backends/MachinesPage.tsx:106`). This computer is shown first, unless a local machine is already listed there.

**Stale wording to avoid:** `stage4-evidence.md` describes "Direct" as the whole-window remote environment. In the current code that role belongs to SSH environments; Direct no longer exists. The desktop `AGENTS.md` "Remote environments" section (line ~156) is accurate for SSH environments.

## Renderer seam

- `apps/desktop/src/renderer/daemon/transport.ts`: the `Transport` interface, about 200 methods covering every daemon call the UI makes (Git, files, tasks, servers, terminals, agents, settings, streams via `subscribe`, `openTerminal`, `getItems`).
- `httpTransport.ts` implements it with `HttpTransport({ url, token })`. Two `InteractiveSocket`s (foreground and background) carry interactive work over `/v1/interactive`, and `terminalStream.ts` and the fs-watch socket use WebSocket with the bearer in the subprotocol.
- `config.ts` `createTransport` builds the HTTP transport from `window.desktop.daemon` (or a test URL). Every other source is fixture or unconfigured.
- `root.ts` creates one `transport` for the window and calls `transport.setAddress` when main sends `daemonChanged`.
- This means a machine reached by any loopback address that speaks the same routes works with the renderer unchanged. That is the basis of the recommended design.

## Daemon side

- `apps/daemon/src/http/server.ts`: `Bun.serve` bound to `127.0.0.1` on the daemon's port. `fetch` runs `handle`; WebSocket routes are `terminals`, `interactive`, and fs-watch.
- `apps/daemon/src/http/guard.ts`: a loopback `Host` is required (DNS-rebinding guard); the app origin `app://clowdy` or a listed extra origin; `tokenMatches` compares the bearer in constant time.
- The token is the only identity. The daemon has no concept of which backend user is calling. Anyone with the token has every route.
- `packages/protocol/src/api.ts` `ROUTES` (line 215) is the route table: health, power, database, backend-worker routes, browser and archive settings, snapshot and projects, events, commands, runs, chats, tasks, Git, worktrees, servers, terminals, agents and more.
- `apps/daemon/src/daemon.ts` (~lines 480–520): the daemon writes `daemon.json` (pid, port, token, protocol), and when the machine has a platform it starts a `BackendWorker` with `ops: { ...defaultWorkerOps, ...chats.ops }`. The worker therefore runs in the daemon process and calls its services in-process; it does not call its own HTTP routes.

## Backend side (data path for shared chats)

- Renderer → main: `BackendService` (`apps/desktop/src/main/backends/service.ts`) forwards `/v1/...` paths. `checkBackendPath` refuses `..`, `//`, encoded dots and slashes, and the routes that are not a member's.
- Main → backend: `client.ts` uses `node:http`/`https` pooled lanes (`control`, `read`, `background`), a 15 s timeout and a buffered 8 MB response limit. This is the wrong shape for a live relay: it buffers, and it times out. A relay needs its own streaming path.
- Backend → worker: one outbound WebSocket per machine (`/v1/worker/connect`, see the permissions page). Messages are JSON; requests are durable and receipted.
- Credentials: the desktop keeps backend member credentials encrypted in `main/backends/secrets.ts` (through `main/remote/directSecrets.ts`); the renderer never holds them.

## Data ownership

| Data | Owner | Where it lives | Visible to |
| --- | --- | --- | --- |
| Files, projects, chats, runs, transcripts (local) | The daemon's OS account | That machine's daemon data folder | Whoever holds the daemon token (this computer, or an SSH environment) |
| Space, chat and folder records; grants; machine rows | Backend | Backend store | Per backend authorization (`access.ts`, `machines.ts`) |
| Shared chat transcript mirror | Backend (copied by the worker) | Backend store, `transcript_outbox` in the worker | Space members per chat visibility |
| Machine credentials, GitHub token, provider logins | The machine's OS account | Worker store (0600) and daemon data | Any process of that OS account, which includes agents |
| Backend member credentials | The desktop user | Desktop `backends/secrets.ts` (keychain) | Main process only |
| Window address and token for a daemon | Desktop main | In memory; the window gets it through `getDaemon` | The window only |

## What this means for parity

- Whatever a window can do against a daemon with a loopback address, it can do against an enrolled machine if a loopback relay carries the same routes. The data ownership does not change: the machine's files stay on the machine.
- The renderer's remote guards (`useRemoteMode`, `nativeFolderDialog`, `serversAreRemote`, `BrowserSitePreview`) key off "the daemon is remote". Those guards apply unchanged to an enrolled environment and are the right ones for it.

## Constraints

- Keep the desktop CSP `connect-src` on `127.0.0.1` (the existing rule); a relay that listens on loopback in main satisfies it.
- A window must never fall back to this computer's daemon while an enrolled environment is selected (the existing `daemonSource` rule).
- The daemon's `Host` guard means a relay must send `Host: 127.0.0.1` when it calls the daemon, and must strip the backend's headers.

## Sources

- Repository, `HEAD` `d7f3079a5` (worktree `clowdy/dev`), read on 2026-12-11.
- `.briefback/unified-machine-connections/stage5-evidence.md` (commit `89e4ea211`).

## Open questions

- Whether the SSH environment UI should stay visible once enrolled machines exist (product choice; not a technical blocker).

## Assumptions and limits

- Not read in full: `main/remote/connection.ts`, `main/remote/service.ts` lifecycle paths beyond the listed methods, the interactive and terminal socket handlers.
- Not run: no window, daemon, SSH host or backend was started.
