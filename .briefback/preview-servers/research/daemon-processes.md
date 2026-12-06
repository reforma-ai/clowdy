# Daemon processes, places, transport, remote, security (CLO-547, questions 2-7)

Snapshot 2026-12-05, branch `kachurun/embedded-browser`. Read from the code; nothing was run. "Inferred" is marked.

## Summary

- There is no managed background command today. Two process owners exist: `runProgram` (run to completion, capped output, tree kill) and `TerminalService`/`TerminalSession` (long-lived PTY shells owned by the daemon, survive window close, die with the daemon). A preview server is closest to a terminal session running one command, or a new service on the same primitives.
- A place is `resolvePlace(store, project, folderId, workspaceId?)` giving `{folder, workspace?, path}`; the stable key is `folderId` plus optional `workspaceId`.
- A new feature follows the terminals pattern end to end: a protocol file with doc-comment routes, a daemon service in `Services`, routes in `http/`, a transport method in the renderer, and live state by polling or a new SSE event.
- Remote: the desktop reaches the daemon over one `ssh -L` forward of the daemon's own port only. There is no forwarding for app ports and no tunnel code for the browser. Remote loopback URLs are explicitly treated as the host's, not the desktop's.
- Port detection code: none (no lsof, netstat, get-port in the daemon). Only the desktop's `freePort` for the tunnel.
- Project-file commands are not trusted today; the only repo-adjacent command (workspace `setup.command`) is stored in the daemon database by the user, not read from the repo. `launch.json` would be the first command source inside repo files.

## How it works

### 2. Process ownership [observed]

- `apps/daemon/src/process/run.ts` `runProgram(command, args, {env, cwd, timeoutMs, signal, stopSignal, onStdout, onStderr, ...})`: spawns `detached` (own process group) except on Windows, stdin closed, output capped at 4 MiB per stream, deadline and abort signal kill the group. It resolves when the process ends, so it models a job, not a server; a server would use it only with a huge timeout, no stop/status API.
- `process/kill.ts` `killTree(pid, signal)`: POSIX `process.kill(-pid)` on the group; Windows `taskkill /PID n /T /F` (fire and forget, ignores the signal). `processGroupAlive` is always false on Windows.
- `process/env.ts` `inheritedEnv()`: strips `CLOWDY_*`, `ELECTRON_*`, `NODE_OPTIONS`, `CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_AGENT_SDK_*` from what children inherit. Every non-daemon spawn starts from it.
- `terminals/service.ts` `TerminalService`: in-memory `Map<id, TerminalSession>`, `MAX_TERMINALS` 16 running, exited sessions stay listed 30 minutes then swept, `stop()` disposes all (called in `daemon.ts` stop sequence). `create(project, request, place, typed?)` resolves cwd through `directoryIn` (real path, must stay below the folder or worktree). Log file per terminal under `<dataDir>/terminals/<project>/<id>.log`, rewritten at most once a second, deleted at next start (`clearLeftoverLogs`): output capture exists, but it is a plain-text rendering for agents, not durable.
- `terminals/session.ts` `TerminalSession`: PTY plus a headless xterm mirror (`@xterm/headless`, `addon-serialize`) so a late client gets the exact screen then live bytes; `info()` gives `TerminalInfo` (`state` running/exited, `exitCode`, `cwd`, `workspaceId`). `typeWhenReady(line)` types a command after the prompt.
- `terminals/pty.ts` `spawnPty`: `Bun.spawn` with built-in `terminal` option (openpty, ConPTY on Windows); `kill()` sends SIGHUP, closes master, SIGKILL after 2 s. Note: it kills only the direct process by `proc.kill`, not the group; a shell's foreground jobs get the hang-up through the PTY. For a dev server that forks children (vite, next) on Windows, tree kill would need `killTree(pid)` (as `terminals/operation.ts` does after exit, `runTerminalOperation`).
- `terminals/shell.ts` `resolveShell()`: `$SHELL` (macOS adds `-l` so `.zprofile` PATH loads; Linux plain interactive `$SHELL`), Windows pwsh/powershell/ComSpec. `terminalEnvironment()` = `inheritedEnv` + TERM vars. `terminals/commandLine.ts` `typedCommand(shell, program, args)` quotes a line for posix/powershell/cmd (cmd refuses `"` and `%`, control characters refused): the existing safe way to run `executable + args` through a user shell. `typed` plus `exec` on posix replaces the shell with the program so the terminal ends when the command ends (used by `terminals/signIn.ts`).
- `terminals/operation.ts` `runTerminalOperation`: runs a trusted program directly on a PTY (`TerminalService.createOperation`, shell replaced by the command, `onExit`, `onOutput`, abort kills tree). Used for installs, so a "program shown in a terminal the person watches" already exists. Not restricted to a place: it takes `project.folders[0]` and an explicit cwd.
- PATH: the desktop main process merges the login-shell PATH into the daemon's environment at launch (`apps/desktop/src/main/loginShell.ts` `resolveLoginShellPath` runs `$SHELL -ilc 'printf PATH'`, 3 s timeout, cached once; wired in `daemonHost.ts` `loginPath`). The daemon also reads it itself for agents (`apps/daemon/src/engine/acp/discovery.ts` `readLoginPath`, `engine/acp/env.ts` `buildAgentEnv` sets `PATH`). Terminals get the daemon's env plus a login shell on macOS, so `bun`/`npm` resolve there. Plain `runProgram` would inherit only the daemon env. On a Linux server the daemon runs from a systemd user unit (`apps/daemon/server/unit.ts`, `EnvironmentFile=`), so its PATH is the unit's; agents rely on the daemon's own login-shell read.
- Lifetime [observed in code and `.briefback/clo-280-remote-linux/research/runtime.md`]: terminals live in daemon memory; a window reload or SSE loss keeps them; a daemon stop (`daemon.ts` stop, SIGINT/SIGTERM in `main.ts`) disposes them; a killed daemon loses them (the log is cleaned at next start and the PTY child gets hang-up when the master closes, inferred). Daemon restart does not recover terminals; runs are recovered (`runs.recover()` marks interrupted). Whether the desktop quitting stops a local daemon was not verified (`apps/desktop/src/main/daemonKeeper.ts`, `daemon.ts` `stopDaemon` exist).
- Background work in `.briefback/background-work/plan.md` is agent-side (`waiting_background` runs), not a daemon command registry. No existing "managed command with status, output capture and stop" abstraction.
- Engine processes: `apps/daemon/src/engine/process.ts` `spawnInOwnGroup` and `AgentProcess.stop` (SIGTERM, then SIGKILL via `killTree`); `providers/maintenance.ts` installs with `detached: true`.
- Reuse options (inferred): (a) PTY session per server, command typed through `typedCommand`: free log/screen/stream UI, a terminal tab can show output, but it counts toward `MAX_TERMINALS` and shows as a terminal in lists unless filtered; (b) `createOperation`-style PTY running the program directly: no shell, exit tied to program; (c) a new `ServerService` with `Bun.spawn` plus ring buffer, using `killTree` and `inheritedEnv`. The first two need an extra kind or flag so server terminals do not clutter terminal tabs.

### 3. Places [observed]

- `apps/daemon/src/domain/places.ts`: `Place = {folder, workspace?, path}`; `resolvePlace` checks the workspace belongs to project and folder, is `ready`, and its directory exists (`unavailable` otherwise); `resolveWorkspacePlace(workspaceId)`; `ownsPlace(project, place)` for services that take a place from callers; `workingFolder(project, chat, own)` gives a chat's cwd (own, else `chat.workspace.path`, else `chat.folderId` folder, else main folder).
- Keys: project `projectId`, folder `folderId` (`ProjectFolder`, path in the project), worktree `WorkspaceId` (`ChatWorkspace` in `packages/protocol/src/domain.ts`: `id`, `folderId`, `path`, `branch`, `managed`, `ready`). Terminals are told apart by `folderId` plus `workspaceId`. A chat has `workspace?` and `folderId?`. DB: `apps/daemon/src/db/workspaces.ts`, `domain/workspaces.ts`, `domain/worktrees.ts`.
- Several chats can share one worktree ("shared with" in the `Chat.workspace` doc), so a server keyed to (folderId, workspaceId) is shared across them; a key per chat would double-start the same port.
- A worktree is a git checkout: committed `.claude/launch.json` is present, untracked or ignored ones are not. The daemon has a setup step for this, `domain/workspaceSetup.ts` (`WorkspaceSetup.files` copied from the main checkout, e.g. `.env*`, plus `command`). `.claude/launch.json` could be added there by the user, or the service could fall back to the folder's checkout copy (a product decision).
- File reading and change detection: `fs/service.ts` `FsService` (read/list/write below a place, symlink-safe), `fs/watcher.ts` `FolderWatch` (debounce 100 ms, created/changed/deleted with versions, `.git` and `node_modules` not reported), `http/fs-watch-socket.ts` (`/v1/projects/:id/fs/watch-socket?folderId&workspaceId`, subprotocol `clowdy.fs-watch.v1`), renderer `httpFileSystem.ts`. All of it is daemon-side, so it works remotely. A `.claude/` dot folder: the watcher reports hidden folders other than `.git`/`node_modules` (inferred from the cutoff names list `fs/paths.ts`, not checked).

### 4. Protocol and transport [observed]

- Two styles coexist. Commands (`packages/protocol/src/commands.ts`, zod schemas with `requestId` for idempotency; handlers in `apps/daemon/src/commands/*.ts`, `Services` in `commands/context.ts`) mutate domain state and emit events. Plain routes (`packages/protocol/src/api.ts` `ROUTES`, handlers in `apps/daemon/src/http/*.ts` and `routes.ts` `createRoutes(context)`) serve everything else. Terminals are plain routes only, documented in the file header of `packages/protocol/src/terminals.ts`.
- Events: `GET /v1/events` SSE with cursor, `ClowdyEvent = EventBase & {data: EventData}` (`packages/protocol/src/events.ts`; whole-entity upserts such as `chat.upserted`, plus `agents.changed`, `github.changed`, `skills.changed`, `notice`). Renderer: `apps/desktop/src/renderer/daemon/sse.ts` parser, `httpTransport.ts` `subscribe` with `resync` on 410, fixture counterpart `fixtureTransport.ts`. Terminals are not events: the renderer lists them with `GET /v1/terminals` and streams one over a WebSocket (`/v1/terminals/:id/stream`, subprotocol token) via `terminalStream.ts` `TerminalSocket`.
- Closest feature end to end (terminals): protocol `packages/protocol/src/terminals.ts` (types, limits, route docs) and `ROUTES.terminals` in `api.ts`; daemon `terminals/service.ts` registered in `daemon.ts` (`new TerminalService`, `stop()` in the stop sequence), routes `http/terminals.ts` `terminalRoutes` using `requireProject` and `resolvePlace`; renderer `transport.ts` `DaemonTransport` interface (`listTerminals`, `createTerminal`, `closeTerminal`, `openTerminal`), `httpTransport.ts` implementation, `fixtureTransport.ts`/`fixtureTerminals.ts` for the fixtures. For live server status either add an event type to `EventData` (preferred to avoid polling; carries a `ServerInfo` upsert, `projectId` already in `EventBase`) or poll a list route. A new route list needs `ROUTES` entries and tests in `packages/protocol/src/api.test.ts`.
- Guards: Host and Origin checks plus a bearer token on every route (`http/guard.ts`); WebSockets carry the token as a subprotocol.

### 5. Remote hosts [observed]

- The desktop connects with `apps/desktop/src/main/remote/connection.ts` `RemoteConnection`: verify host key (`trust.ts`), read the host's `daemon.json` over SSH, start `ssh -N -T -L 127.0.0.1:<local>:127.0.0.1:<daemonPort>` (`ssh.ts` `tunnelArguments`), probe health through it, reconnect with the same local port. User ssh config forwards are refused (`connection.ts`: "Clowdy runs its own tunnel"). There is also a direct, non-SSH proxy (`remote/directProxy.ts` `openDirectProxy`, resolves the host once, loopback listener that forwards to the daemon and refuses redirects). Docs: `apps/daemon/server/README.md` (daemon listens on 127.0.0.1 of the host; systemd user unit).
- Port forwarding for apps: none. Only one forward of one remote port (the daemon). A remote preview needs a second `-L` (or `-L` added on the live ssh via control master, or a new forward process) from a local free port (there is `freePort` in `ConnectionDeps`) to the remote server's port, with lifecycle tied to the server's status. The direct (non-SSH) connection would need an HTTP reverse proxy through the daemon, since there is no ssh. Either way is new work.
- Remote loopback URLs: `apps/desktop/src/main/browser/browserControlPolicy.ts` `isRemoteLoopback` documents "Remote agents address the daemon host, not the desktop's loopback interface" and detects `localhost`, `*.localhost`, `127.*`, `::1`, `0.*`. `browserControl.ts` refuses browser actions for a remote environment (`BROWSER_ERROR.remoteUnavailable`; "remote pages are not contained yet"). So a remote chat's `http://localhost:3000` opened in the embedded browser today would load the desktop's own localhost (wrong host), and agent browser control is not available remotely at all. Whether the user-driven address bar in a remote environment warns about it was not checked.
- Embedded browser cannot load a remote server URL without a tunnel or proxy unless the host's port is reachable on a routable address (the daemon deliberately listens on loopback only).
- Also remote-relevant: Claude Desktop itself disables preview servers in SSH sessions.

### 6. Port detection [observed]

- No lsof, netstat, ss, `net.createServer`, or get-port code in the daemon or desktop for ports, apart from the desktop's tunnel port allocation (`remote/connection.ts` `freePort`, `hold`, `PortHolder`; `remote/probe.ts`) and an EADDRINUSE mention in `git/clone.ts`/tests (unrelated). Dependencies (daemon): `@agentclientprotocol/sdk`, `@xterm/*`, `quickjs`, `zod` only. Bun has `Bun.listen`/`fetch`/`Bun.connect` built in, enough to probe "is port listening" (inferred), and no process-by-port lookup exists.

### 7. Security [observed]

- No project trust prompt or trusted-folder concept exists. Command policy today: ACP permission requests are answered by `pickPermission` in the daemon (default `CLOWDY_AGENT_PERMISSIONS=allow`, first allow option; `.briefback/permission-modes/research/index.md`, a plan for modes). The `permission-modes` plan covers agent tool approvals only, not user-started project commands.
- Commands the daemon runs from stored settings: `WorkspaceSetup.command` (`domain/workspaceSetup.ts`, `sh -c`/`cmd /c`, in the worktree) is set by the person in folder settings and kept in the daemon DB, then run by "Prepare workspace" as part of the first turn that makes a worktree: explicit user configuration, not read from repo files. Its `files` copy is guarded (`isBelow`, `isGitName`, symlink checks, `realpath`), a good model for reading a repo file safely.
- Files in the repo are untrusted input (any cloned repo or agent can write `.claude/launch.json`). Rules a feature must follow [inferred from AGENTS.md and the code]: never run a command on read, on project open, on worktree creation or on file change; start only through an explicit user action naming the entry; show the exact command line, cwd and env before the first start of a changed file (re-confirm when the file's content hash changes); build argv without a shell where possible (executable plus args), otherwise go through `typedCommand`'s quoting; keep cwd under the place (`directoryIn` realpath check; reject `..` and links out); apply `inheritedEnv` and refuse overriding `PATH`-like or `CLOWDY_*` variables from `env`; treat `url` as untrusted (http/https only, no credentials, localhost origin only, matching port, others need the browser's address policy `browserUrl`).

## Relevant files and modules

- `apps/daemon/src/process/run.ts`, `kill.ts`, `env.ts`: run-to-end spawn, tree kill, inherited environment.
- `apps/daemon/src/terminals/service.ts`, `session.ts`, `pty.ts`, `shell.ts`, `commandLine.ts`, `operation.ts`, `signIn.ts`: long-lived PTY sessions, shell choice, quoting, direct-program PTY.
- `apps/daemon/src/engine/process.ts`, `engine/acp/discovery.ts`, `engine/acp/env.ts`: agent process group handling, login PATH.
- `apps/daemon/src/domain/places.ts`, `domain/workspaceSetup.ts`, `db/workspaces.ts`: place resolution, worktree setup.
- `apps/daemon/src/fs/service.ts`, `fs/watcher.ts`, `http/fs-watch-socket.ts`, `http/fs-routes.ts`: file reads and change watching.
- `apps/daemon/src/daemon.ts`, `main.ts`, `http/routes.ts`, `http/terminals.ts`, `commands/context.ts`: wiring, stop sequence, routes, services.
- `packages/protocol/src/terminals.ts`, `api.ts`, `events.ts`, `commands.ts`, `domain.ts`: contract.
- `apps/desktop/src/renderer/daemon/transport.ts`, `httpTransport.ts`, `terminalStream.ts`, `sse.ts`, `fixtureTransport.ts`: renderer side.
- `apps/desktop/src/main/loginShell.ts`, `daemonHost.ts`, `daemonKeeper.ts`: login PATH and daemon lifecycle.
- `apps/desktop/src/main/remote/connection.ts`, `ssh.ts`, `directProxy.ts`: tunnel and proxy.
- `apps/desktop/src/main/browser/browserControlPolicy.ts`, `browserControl.ts`, `browserAddressPolicy.ts`: loopback policy, URL allow rules.
- `apps/daemon/server/README.md`, `unit.ts`: Linux server deployment.
- `.briefback/clo-280-remote-linux/research/{index,runtime,transport}.md`, `.briefback/permission-modes/research/index.md`, `.briefback/background-work/plan.md`: earlier research.

## Constraints

- Daemon must not import `@clowdy/lib` root and must stay free of Electron; tests use `bun test`.
- A PTY session counts toward `MAX_TERMINALS` (16).
- Windows tree kill is `taskkill /T /F` and is not awaited; `spawnPty.kill` does not kill the tree.
- Daemon restart loses all terminal sessions and their logs, so server state is volatile unless the new service persists intent (inferred).
- A worktree may be shared by several chats; a worktree can disappear (`resolvePlace` throws `unavailable`).
- Remote: the browser cannot reach host ports without a new forward; the loopback guard in the desktop already assumes that.
- UI strings follow the AGENTS.md copy rules (no trailing period for one sentence).

## Open questions

- Should servers outlive the daemon or the app, and what happens to them on quit (needs a look at `daemonKeeper.ts`, whether the app stops a local daemon)?
- PTY-backed (output viewable in a terminal tab) or plain pipes with a ring buffer?
- Where status lives: new SSE event versus a polled list; is persistence of "last started" needed.
- When the worktree lacks the file: fall back to the main checkout copy, or copy through `WorkspaceSetup.files`?
- Remote forwarding design: extra `ssh -L` per running server, or an HTTP reverse proxy through the daemon (also needed for the direct connection).
- Trust model: confirm per file hash, or per entry, or once per folder.
- Port ownership check (free port, "already running outside Clowdy") with no existing detector.

## Assumptions and limits

- Static code reading only; no daemon or app run, no tests run, no Windows or remote host exercised.
- The fixtures/mocks and unit tests were not read in depth.
- `fs/paths.ts` handling of dot folders and the exact `ssh` multiplexing (`baseArguments`) were not inspected.
- The `ui-surfaces.md` file is another researcher's and was not read.
