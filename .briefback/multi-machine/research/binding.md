# Where the app is bound to one daemon

## Summary

The main process picks one daemon for every window. The preload receives one address at page load. The renderer builds one HTTP client, one store and one event feed from it. Switching the active environment reloads every window. A second simultaneous connection has to split that chain. The local daemon already keeps running while a remote one is active, so the process model is closer than the window model: two daemons can be alive, and the app still shows one.

## How one daemon is chosen

`createRemoteService` is created before the window (`apps/desktop/src/main/index.ts`). It owns one `#connection`, either an SSH `RemoteConnection` or a `DirectConnection` when `environment.transport === 'direct'` (`apps/desktop/src/main/remote/service.ts`, `#create`). `environments.json` stores many environments and one `activeId` (`apps/desktop/src/shared/remote.ts`, `RemoteState`). Direct access is a second way to reach one daemon, not a second connection beside SSH.

`daemonSource` maps that pair to what a window may see (`apps/desktop/src/main/remote/source.ts`):

- `activeId === null` → `local` (this Mac's daemon)
- active, and the connection has an address → `tunnel`
- active, and no address yet → `none`

`getDaemon` follows that. On `local` it attaches to this Mac's daemon. On `tunnel` it returns the tunnel address. On `none` it returns nothing, so the window cannot fall through to this Mac's data while a server is the active environment (`apps/desktop/src/main/index.ts`, `getDaemon`).

`windowsMustReload` is true when the source changes, or when a tunnel's url or token changes (`source.ts`). The service then calls `reloadWindows`, which is `webContents.reload()` on every window (`index.ts`). A tunnel that drops keeps its address, so the window stays on it while the connection retries (`apps/desktop/AGENTS.md`, Remote environments; `service.ts` only reloads when `windowsMustReload` says so).

The keeper (`apps/desktop/src/main/daemonKeeper.ts`, described in `apps/desktop/AGENTS.md`, Daemon) only replaces the local daemon. Its `daemonChanged` is not sent to windows that are on a remote daemon. The same guide says the local daemon is left running while a remote one is in use.

## Preload

`apps/desktop/src/preload/index.ts` calls `ipcRenderer.sendSync(IPC_CHANNELS.getDaemon)` once, before the page's scripts, and stores `{ url, token }` on `window.desktop.daemon`. `onDaemonChange` listens for `desktop:daemon-changed` and forwards one address. The remote bridge (`state`, `connect`, `disconnect`, `trust`, `install`, `update`) also assumes one active environment: `connect(id)` makes that id active, `disconnect()` clears it (`apps/desktop/src/shared/remote.ts`).

IPC registration is one `getDaemon` handler (`apps/desktop/src/main/ipc.ts`). The token reaches the window only through `getDaemon` and `daemonChanged`. It is not stored in `environments.json` (`apps/desktop/AGENTS.md`, Remote environments). A direct environment's token is in the system keychain (`service.ts`, `#create`).

## Renderer

`apps/desktop/src/renderer/root.ts` resolves one config from `window.desktop.daemon`, waits for the remote-environment snapshot, and constructs one transport. `onDaemonChange` calls `HttpTransport.setAddress`, which replaces the single base url and token (`apps/desktop/src/renderer/daemon/httpTransport.ts`). If the page loaded with no daemon, the same handler reloads the page.

`RootStore` is "the app's one store" (`root.ts`). `load` fetches one `RootSnapshot`, stores one project list, and follows one cursor (`apps/desktop/src/renderer/stores/RootStore.ts`, `#follow`). `home` on that snapshot is the home directory of the account the daemon runs as (`packages/protocol/src/events.ts`, `RootSnapshot`). Project state, agents, the branch prefix and activity all hang off that one transport.

`remoteEnvironments` is one module-level set, started before the first paint so `activeId !== null` is known immediately (`apps/desktop/src/renderer/features/remote/remoteStore.ts`, `apps/desktop/AGENTS.md`).

## Event stream, notifications, links

The feed is one SSE subscription from one cursor (`RootStore.#follow`). Events carry no machine id (`packages/protocol/src/events.ts`). A cursor from daemon A is meaningless on daemon B.

Notifications are raised from that feed (`apps/desktop/src/renderer/features/notifications/notifyActivity.ts`). A click comes back as `{ projectId, chatId }` and `root.selectProject` opens it in the current store (`root.ts`, `onNotificationClick`). There is no `clowdy://` handler. `apps/desktop/src/main/remote/ipc.test.ts` asserts that navigating to `clowdy://remote/connect?...` is denied. A second instance of the app only focuses the existing window (`apps/desktop/src/main/index.ts`, `second-instance`).

The CSP allows `http://127.0.0.1:*` only (`apps/desktop/AGENTS.md`, Security invariants). Extra daemons stay on loopback tunnels or loopback splices. They do not need a wider `connect-src`.

## What N connections change

| Place | Today | With N |
| --- | --- | --- |
| `RemoteService` | one `#connection`, one `#status`, one `activeId` | a connection per environment, each with its own status, address and token |
| `getDaemon` | one address or nothing for the whole window | the window needs the local address and each tunnel address, not a single answer |
| `daemonChanged` | one address, applied to the only transport | the address has to name which connection moved; `setAddress` must not retarget the other feeds |
| `windowsMustReload` | source or token change reloads every window | a token change on one tunnel reloads nothing if that transport can swap its address; a reload still drops drafts |
| Preload | one `daemon` object at load | one record per connection, still synchronous before page scripts if the first paint depends on them |
| `HttpTransport` / `RootStore` | one client, one snapshot, one cursor | one client and one cursor per daemon; project ids are only unique inside one snapshot |
| `remoteEnvironments` | `active` means "the window's daemon" | connected vs selected-for-this-chat; `useRemoteMode` is no longer a single boolean |
| Keeper | local daemon only | unchanged for the local daemon; a remote daemon is upgraded by its own installer (`apps/daemon/server/README.md`), not by the keeper |
| Notifications | click assumes the current snapshot contains the ids | the click has to name the machine, or it opens the wrong project or none |
| Unreachable | the whole window has no daemon | one machine can be down while the others still answer |

`holdLoopbackPort` (`apps/desktop/src/main/remote/probe.ts`, described in the desktop guide) holds the tunnel's local port while ssh is down so a retry that still carries the token is not answered by another process. Two tunnels need two ports, and a port held for one environment must not be handed to another.

## One brain, for the record

If the Mac's daemon were the only brain and reached the server over ssh, these local-disk pieces would need a remote layer. Each path below is the daemon's own machine today:

- git reads and writes (`apps/daemon/src/git/`, including `clone.ts`, `state.ts`, `remote.ts`)
- file listing, search and the per-folder watcher (`apps/daemon/src/fs/watcher.ts`, `apps/daemon/src/files/`)
- worktree paths under `CLOWDY_WORKSPACES_DIR` (`apps/daemon/AGENTS.md`, Environment; `apps/daemon/src/domain/workspaces.ts`)
- terminals, an in-memory PTY map (`apps/daemon/src/terminals/service.ts`)
- attachments (`apps/daemon/src/attachments/`)
- the `clowdy` shim and `CLOWDY_CLI_URL`, pointed at the daemon that started the agent (`apps/daemon/src/engine/acp/env.ts`, `withCli`)
- provider sign-in and usage, which ask the programs on that machine (`packages/protocol/src/agents.ts`, `AgentSignIn`)

The server's chats would live in the Mac's `clowdy.db`. Sleep, quit or a keeper restart of the Mac daemon interrupts runs and drops terminals the same way a daemon restart does (`apps/daemon/AGENTS.md`, recovery: runs with a process become `interrupted`). That gives up the property `apps/daemon/server/README.md` states in its first paragraph.

## Assumptions and limits

`daemonKeeper.ts` and the SSE client were not re-read line by line. Their behavior is taken from `apps/desktop/AGENTS.md` and from `RootStore.#follow` plus `HttpTransport.setAddress`. `directConnection.ts` was not read past the type used in `service.ts`. No second connection was opened.
