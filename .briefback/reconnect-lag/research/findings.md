# Reconnect lag: findings

The user's report: on flaky Wi-Fi (after sleep and a network change, or plain bad Wi-Fi where the cloud keeps dropping and the
"syncing devices" card keeps showing), the desktop app lags badly; archive and send hang; switching space can freeze the
window. A web client is open in a browser and several remote devices (no chats) are paired. Today's fixes 15f041552 and
0b9c4780e (sleep and network recovery) did not help.

## Evidence

- Daemon log (`~/Library/Application Support/Clowdy Dev/daemon/daemon.log`), 18:10:15–18:11:45Z (the freeze when switching
  space, app restarted 18:13Z): a session with `running:0, permits:4`, 11 background requests queued 30 s and timed out,
  `bufferedBytes` 892 → 3544 and growing by one error frame each. Nothing was dispatched because the session was
  backpressured (`apps/daemon/src/http/interactive-session.ts:241-255`): the peer read nothing for over 30 s. Bun's local
  socket returns -1 as soon as bytes stay buffered, the tunnel only above 1 MiB, so this was most likely the desktop
  renderer's own loopback socket, its main thread not reading. Timeouts fired on time: the daemon event loop was not blocked.
- Around it, background routes ran 5–17 s: `worktrees`, `git/pull-request(s)`, `git/github-access`, `git/fetch`, PR triage
  "GitHub didn't answer". DB is 2 GB, mostly `stream_items` and `tool_images`; the event feed is 66k rows and indexed.
- Renderer process at 10–25 % CPU at rest right after the restart.

## Renderer causes (ranked)

1. `packages/app/src/shell/Shell.tsx:47-51` polls `root.refreshSharedSpaces()` every 3 s (3 cloud requests per remote
   connection, `features/backends/sharedSpaceDirectory.ts:25-42`). `RootStore.#applySharedSpaces` (`stores/RootStore.ts`
   ~554-640) always replaces `allSharedSpaces`, `organizations`, clears and refills `allBackendSpaces`, rehydrates peer read
   states; `navigationProjects` rebuilds Project objects; sidebar, rail and screen re-render every 3 s. A failed
   `/v1/spaces` read (no catch, `allSettled` drops it) or a connection that stops mid-read applies `[]`: organization reset,
   backend-only Space states and their UI forgotten, selection jumps to the first project; the next good poll rebuilds it.
2. Each device tunnel flap: `connecting` on every retry shows the card without debounce (`applyWorkspaceStatus`), and on
   reconnect `openEnrolledDaemon` and `#resyncPeer` both run a full resync (snapshot, every peer Space state, `reloadAll`,
   agents, models, GitHub/GitLab), uncoordinated. `applySnapshot` swaps whole maps. After 30 s offline all the device's Space
   states are dropped and rebuilt later. Device health check every 10 s in main
   (`apps/desktop/src/main/backends/workspaceConnection.ts:48, 308-366`).
3. `wake()` fires on resume, every `online` and every `visibilitychange` to visible (`packages/app/src/root.ts`), and calls
   `retryOfflineEnrolledDaemons(true)`, which skips cooldowns. `HttpTransport` adds its own online/visibility listeners per
   transport. Since 0b9c4780e a wake probes idle sockets too.
4. `SOCKET_IDLE_MS` went from 30 s to 10 s (`daemon/interactiveSocket.ts:80`) with a 10 s probe: slow links drop more, every
   drop resyncs. A renderer stall of 10–20 s can drop even loopback sockets before their queued frames are read.
5. Resync snapshot reads share the interactive lane and the 64 `maxPending` slots with commands on remote targets.
6. `watchLinks` reaction re-runs on each device online flip and calls `refreshSharedSpaces(true)`, bypassing single-flight.

## Daemon causes (ranked)

1. A stalled reader freezes its whole socket, all lanes (`backpressured` set by `send` -1, cleared only by `drain`), while the
   daemon keeps writing queued/timeout frames into it. Logs carry no session id or transport.
2. GitHub access is serialized through one global queue (`apps/daemon/src/.../appAuth.ts:72-76` `exclusive`),
   `withRepositoryToken` repeats the grant check (paging installations and repositories) on every call without a cache,
   30 s timeouts (`appAuth.ts:83`, `github/api.ts:14`).
3. Expensive git routes (`worktrees`, `pull-request` local part, `git`, `git/head`, `projects/info`) are repeated per client
   on every reconnect, not shared across sessions, and ignore the request's abort signal (`routes.ts:1047-1082`), so timed-out
   or orphaned requests keep their git processes running.
4. A dead tunnel takes up to ~40 s to detect (`backend/worker/heartbeat.ts`), and its routes keep running for nobody.

Archive and send are cheap synchronous SQLite commands: when they hang, the socket is the cause, not the work.
