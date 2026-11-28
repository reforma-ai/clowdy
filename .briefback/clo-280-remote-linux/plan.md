# CLO-280: Clowdy on a persistent remote Linux daemon

Research: `research/index.md` (and `runtime.md`, `transport.md`) of this folder, and `.briefback/agent-factory/research/remote.md`. Mode: autopilot; every decision below is the orchestrator's and is reported to the owner.

## Goal

The daemon, its chats, tasks, agents, terminals and workspaces run on a Linux host the person controls, as a service that outlives the laptop. The desktop connects through an authenticated, encrypted tunnel, shows that it is on a remote environment, and after a disconnect comes back to the same history and running work.

Checked on a real Linux host (the Docker + systemd + sshd host of `apps/daemon/server/test-host/host.sh`): install, service start, create a chat, run an agent and a terminal remotely, kill the tunnel (disconnect the desktop), reconnect and find the history, the terminal screen and the finished work; wrong key, changed host key, missing token, wrong Origin and another local account are refused.

## Settled decisions

1. **Transport: system OpenSSH, one local forward.** `ssh -N -T -L 127.0.0.1:<local>:127.0.0.1:<remote>`; the daemon stays on the host's loopback and is never exposed. Options: `BatchMode=yes` (key or agent auth only, no password prompts), `StrictHostKeyChecking=yes` against the app's own `known_hosts` (`<userData>/remote/known_hosts`), `ExitOnForwardFailure=yes`, `ServerAliveInterval=15`, `ServerAliveCountMax=3`, `ForwardAgent=no`, `ForwardX11=no`, `ClearAllForwardings=yes` before the one `-L`, `IdentitiesOnly` only with an explicit identity file. The arguments are an array, never a shell string; host, user and paths are validated (no leading dash) and passed after `--` where ssh allows.
2. **Host trust is explicit.** First contact: `ssh-keyscan` the host's key, show its SHA256 fingerprint, wait for the person (`trust`), then write the key to the app's `known_hosts`. Later connections use strict checking: a changed key is a `host-key-changed` failure, never accepted automatically, and the message says so.
3. **Discovery over the same SSH account.** The tunnel's remote port and the token come from the host's `daemon.json` (`$CLOWDY_DATA_DIR` or `~/.local/share/clowdy/daemon`, mode 0600), read by one `ssh host -- <fixed command>` whose stdout the main process parses. The token lives in the main process's memory and goes to the renderer only through the existing `getDaemon` bridge; it is never in a command line, a URL, a log or the stored environment.
4. **The daemon API is unchanged.** Bearer token, Host and Origin checks, protocol major check stay as they are. SSH is the identity of the person; the token protects the daemon from other accounts on the host. No new network listener.
5. **One active environment.** Local or one remote, and switching reloads the window against the new address (`getDaemon`), so cursors, caches and open streams of one server never meet another's. The local daemon keeps running untouched. The app never starts, stops, replaces or upgrades a remote daemon (the keeper is local only).
6. **Reconnect.** The main process supervises the tunnel: it keeps the local port stable across tunnel restarts so the renderer's existing retries (SSE backoff, terminal stream, file watch) recover by themselves; when the daemon was restarted on the host (new port or token) it reads `daemon.json` again, restarts the tunnel and tells the window with `daemonChanged`. A desktop disconnect never touches the host's work; a daemon restart interrupts runs and closes terminals, and the app says which of the two happened.
7. **Server package.** A per-user install without root, from a versioned tarball `clowdy-server-<version>-linux-<x64|arm64>.tar.gz`: pinned Bun (baseline x64), the daemon bundle, system skills, ripgrep, the `clowdy-server` control script and `install.sh`. Layout `~/.local/share/clowdy/server/releases/<version>/` and `current`. Service: a systemd **user** unit `clowdy-daemon.service` (`Restart=on-failure`), `loginctl enable-linger` (printing the exact command when it needs root); no systemd: `clowdy-server run` in the foreground under any supervisor. Supported: glibc Linux with systemd user sessions, Ubuntu 22.04+ and Debian 12+, x64 and arm64. Musl and non-systemd: documented, not tested.
8. **Upgrade and compatibility.** `clowdy-server upgrade <tarball>` stages the new release beside the old, backs up the SQLite database (`VACUUM INTO`), restarts only when `Health.activeRuns` is 0 (`--force` otherwise), and keeps the previous release for rollback with its backup. The desktop checks `Health.protocol` equals its own `PROTOCOL_VERSION` and refuses a server of another protocol with `protocol-mismatch` before any write.
9. **Remote means server-side paths.** In remote mode the native folder dialog, Open With, Reveal in Finder, Open in editor and file-clipboard paste do not act on the remote machine; they are hidden or disabled with a reason, and projects are made by typing a server path, creating a new project on the server or cloning (the daemon already does both). Attachments already go through the daemon's API.

## Out of scope (separate tasks when wanted)

Password and keyboard-interactive SSH, a public or TLS listener, independently revocable clients, mobile, remote previews and browser sessions, non-systemd service automation, publishing the server tarballs in the release workflow, installing the server from the app, Windows desktop verification, a signed update channel for the server.

## Stages

| Task | Stage | Owns | Depends on |
| --- | --- | --- | --- |
| A | Linux server package, installer, service lifecycle, upgrade | `apps/daemon/server/**`, `apps/daemon/scripts/server-*.ts`, `apps/desktop/scripts/bun-runtime.ts` Linux targets, the `./clowdy server` command | the test host |
| B | Desktop remote connection: environments store, SSH runner, host trust, discovery, tunnel supervisor, reconnect, `getDaemon` switch, IPC and preload | `apps/desktop/src/main/remote/**`, wiring in `index.ts`, `ipc.ts`, `preload`, `shared/bridge.ts` | `shared/remote.ts` |
| C | Environments page and remote-aware UI | `apps/desktop/src/renderer/**` for Settings > Environments, the remote indicator, disabled local-only actions | `shared/remote.ts` (mocks the bridge) |
| D | Verification on the Linux host, docs | `docs`, this plan's report | A, B, C |
