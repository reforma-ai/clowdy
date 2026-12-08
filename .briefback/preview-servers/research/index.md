# Preview servers (CLO-547)

## Question and scope

Clowdy should read a project's dev-server list from `.claude/launch.json` (Claude Code Desktop format) and a Clowdy file `.clowdy/launch.json`, and show the servers in three places: the embedded browser's empty tab, a toolbar popover, and the Info tab. The user starts, stops and opens each server. Starting a command from a repo file is always an explicit user action. Research only: how each area works today and what constrains the work. Snapshot 2026-12-05, branch `kachurun/embedded-browser`.

## Summary

- **Format.** Claude's documented schema is wider than the community one: `name`, `runtimeExecutable`, `runtimeArgs`, `port`, `cwd`, `env`, `autoPort`, `program`, `args`, `url`, top-level `autoVerify`, and the variable `${workspaceFolder}`. Nothing in this repo reads `launch.json` yet. Codex "actions" are app-local settings, so there is no file to be compatible with. See [launch-json-format.md](launch-json-format.md).
- **Processes.** The daemon has no managed background command. Terminals are PTY sessions in daemon memory: they survive window close and die with the daemon. A server is closest to a terminal session running one command, or a new service on the same primitives. There is no port detection and no project trust model, so `launch.json` is the first command source inside repo files. See [daemon-processes.md](daemon-processes.md).
- **Places.** A place is `folderId` plus optional `workspaceId`. Several chats share one worktree, so a server keyed by place is shared by them. A new worktree has only the committed copy of the file.
- **UI.** The empty tab is a native Chromium view above the DOM. A renderer card shows only when the view is hidden, which `BrowserWelcome` already does through `data-browser-page-overlay`. The toolbar popover is a new button plus `MenuTrigger`/`Popover`/`Menu`. Info is now a side-panel tab (`InfoTab`); `apps/desktop/AGENTS.md` still describes the removed popover and column. `@clowdy/icons/14` has no server or play icon. See [ui-surfaces.md](ui-surfaces.md).
- **Remote.** The desktop reaches a remote daemon over one `ssh -L` of the daemon's own port. Nothing forwards app ports, and a remote `localhost` already counts as the host's. Claude Desktop disables preview servers over SSH altogether.

## Topic pages

- [launch-json-format.md](launch-json-format.md): schema, confirmed and community-reported fields, sources.
- [daemon-processes.md](daemon-processes.md): process ownership, places, protocol pattern, remote, port detection, security rules.
- [ui-surfaces.md](ui-surfaces.md): browser panel, toolbar, Info tab, fixtures and verification.

## Important files

- `apps/daemon/src/terminals/` (`service.ts`, `session.ts`, `commandLine.ts`, `operation.ts`): the closest feature to model.
- `apps/daemon/src/domain/places.ts`: `resolvePlace`, `ownsPlace`.
- `apps/daemon/src/fs/watcher.ts`, `http/fs-watch-socket.ts`: reading and watching project files, remote-safe.
- `packages/protocol/src/terminals.ts`, `api.ts`, `events.ts`: contract pattern.
- `apps/desktop/src/renderer/features/browser/` (`BrowserTab`, `BrowserWelcome`), `features/sidePanel/`, `features/chats/` (`InfoTab`, `SummaryContent`).
- `apps/desktop/src/main/remote/`, `main/browser/browserControlPolicy.ts`: tunnel and loopback policy.

## Open questions (research could not answer)

- Do servers outlive the daemon or the app; does quitting the app stop a local daemon.
- PTY-backed (output viewable) or plain pipes with a ring buffer; where live status lives (new SSE event versus polling).
- Worktree without the file: fall back to the main checkout copy or copy through `WorkspaceSetup.files`.
- Remote design: extra `ssh -L` per server, an HTTP proxy through the daemon, or no remote support.
- Trust model: confirm per file hash, per entry, or once per folder.
- How Claude Desktop treats duplicate names, a missing `port` with `url`, and unknown fields (not documented).

## Assumptions and limits

- Static reading only: no app, daemon or tests were run; Windows and remote hosts were not exercised.
- The Claude Desktop docs were read through a summarizing fetcher: verify field wording against the live page before writing a schema. Claude Code issue pages were not reachable.
- The UI researcher did not read the daemon side, and the daemon researcher did not read `ui-surfaces.md`.
