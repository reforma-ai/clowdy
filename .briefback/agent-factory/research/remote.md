# Remote Linux daemon

## Desired boundary

The desktop controls a daemon running persistently on the user's Linux host. Project files, worktrees, task database, chats, terminals, providers and agents reside there; closing or disconnecting the laptop must not stop the work. This is a remote *server* model, not merely executing one remote command. Orca documents both [SSH worktrees and a remote server](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/ways-to-run.mdx); these are different models. Its [SSH worktrees guide](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/ssh.mdx) covers connecting to remote compute. Sources accessed 2026-11-28.

## Current Clowdy

`README.md` already names a Linux daemon connected over SSH as roadmap. `apps/daemon/src/http/server.ts` binds `127.0.0.1`, requires a loopback Host, checks origin and authenticates protected routes with a local bearer token. `apps/desktop/src/main/daemon.ts` finds or starts a local daemon and exposes its loopback URL; `src/main/protocol.ts` only permits loopback HTTP/WebSocket from the renderer. `apps/daemon/src/http/sse.ts` and `http/routes.ts` already supply cursor-based event streams and snapshots; terminal transport uses WebSocket in `http/terminals.ts`. The daemon package uses Bun (`apps/daemon/package.json`), and protocol paths define a Linux data directory. None of this establishes a supported remote installation, SSH connection manager or persistent Linux service.

## Work to define

Package and install compatible Bun/daemon/system skills on supported Linux architectures, start it independently with restart policy, persist and back up its data, and keep agents running during desktop disconnect. Establish authenticated transport, host-key verification, reconnect and version compatibility. An SSH tunnel that preserves loopback assumptions is a candidate, not a verified solution. Do not expose the current bearer-token API directly to the internet. Define trusted host enrollment, permissions and credential handling; SSH and provider credentials belong to the remote environment.

The desktop must choose and reconnect to a remote server, distinguish local and remote spaces, and preserve paths as server-side paths. Validate files, git, worktrees, upload/download attachments, provider sign-in, terminal WebSocket, event replay and snapshots across disconnect; desktop OS integrations such as open-in-editor and file dialogs require explicit remote semantics. Define safe upgrades when clients or the daemon are active and concurrent clients connect. Test Linux service restart and recovery separately from a transient desktop reconnect; no assumption that interrupted agent processes survive a daemon restart.

A first remote-server slice does not require public webhooks, mobile access, an orchestration cloud, multi-host worker scheduling or exposing the daemon port. Cross-host previews and browser sessions require their own design. No Linux installation, remote host, upgrade or recovery test was run in this investigation.
