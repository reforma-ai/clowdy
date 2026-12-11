# Surface parity matrix for an enrolled whole-machine environment

## Summary

Assumes the recommended design: the window's daemon is the enrolled machine's daemon, reached through a backend relay that carries the daemon's own HTTP, SSE, and WebSocket routes (see the trust page). Under that assumption, almost every workspace surface works unchanged, because the renderer already calls the daemon for it. The exceptions are the desktop-side features that must stay on this computer, and two daemon features that the renderer refuses on any remote daemon today (servers and their previews). Parity is only real for a surface that has been run through the relay on a disposable machine; this page lists the checks needed, and marks what is unverified.

## Legend

- **Relay**: works through a relay that carries HTTP, SSE and WebSocket, with no code change beyond the transport.
- **Guard**: the renderer hides or refuses it on a remote daemon today; the enrolled environment inherits that guard unless a decision lifts it.
- **Local**: a desktop-side capability that uses this computer's disk, programs or screen; it stays local.
- **Owner**: a daemon route that should stay owner-only even with full trust.

## Chats and runs

| Surface | Daemon route or channel | Enrolled disposition | Notes |
| --- | --- | --- | --- |
| Chat list, transcript, live stream | `/v1/events` (SSE), `/v1/chats/:id/items`, `/v1/runs/:id/items`, `/v1/snapshot`, `/v1/projects/:id/snapshot` | Relay | Needs an SSE relay with `Last-Event-ID` resume, and no buffering in the relay. |
| Composer send, steer, cancel, edit, fork | `/v1/commands` (POST) | Relay | Most commands are synchronous; `chat.fork` and `chat.edit` (and some `chat.create` and `chat.delete` forms) wait for an agent and run through `executeCommandAsync`, which turns the connection's idle timeout off (`waitsForAgent`). The relay must keep that behavior and must not impose its own shorter timeout on those requests. |
| Answer a question, approve, deny | `/v1/commands` (`run.answer`, `run.decide`) | Relay | Full trust means any approval is decided by a member. See the trust page on `allow_once`. |
| Attachments (upload) | `uploadAttachment`, `/v1/attachments` | Relay | Relay body limit and chunking must match the daemon's `maxRequestBodySize` (largest route body). |
| Tool images, prompt suggestions | `toolImage` route, `/v1/runs/:id/prompt-suggestion` | Relay | Binary body; check content type handling. |
| Mode, model choice, mentions | commands and agent routes | Relay | Model choice depends on the machine's providers (see below). |
| Task links and task detail | `/v1/tasks/...`, `/v1/projects/:id/tasks/...` | Relay | Task sync to Linear or the backend is a separate question; the daemon's copy is what the window reads. |

## Files and editing

| Surface | Route | Enrolled disposition | Notes |
| --- | --- | --- | --- |
| Files tab: list, read, write, move, copy, delete | `fs-routes.ts`, `fileSystem` (HTTP) | Relay | Paths are the machine's, shown with the environment name, as on a remote daemon. |
| File change watch | `fs-watch-socket.ts` (WebSocket, token in subprotocol) | Relay | Needs a WebSocket relay that passes `Sec-WebSocket-Protocol` through. |
| Quick file search, project file match | `getProjectFiles`, search service | Relay | |
| Docs tree | `docsTree` | Relay | |
| Open with (external editor) | `openWith` menu | Local | Guarded by `useRemoteMode`; it would launch a program on this computer for a remote path. Keep off. |
| Open in browser (file) | `useOpenFileInBrowser` | Guard | Keep off; a remote path has no meaning on this computer. |
| Clipboard files (copy to Finder, paste from Finder) | `systemClipboard.ts`, `clipboardFiles` | Local | Keep off. |
| Pasted and dropped files from this computer | `pastedFiles.ts`, `attachmentDrag.ts` | Local for the source | The bytes come from this computer; uploading them through the relay as attachments is a possible later addition, not parity. |

## Terminals

| Surface | Route | Enrolled disposition | Notes |
| --- | --- | --- | --- |
| Terminal list, create, close, output | `/v1/terminals`, terminal WebSocket (`terminals.ts`, `terminalStream.ts`) | Relay | Needs a WebSocket relay carrying the terminal subprotocol token and binary frames; resize and input must pass without reordering. |
| Provider sign-in terminal | `createSignInTerminal` | Relay | Runs a login command on the machine. Owner or full trust only. |

## Git, worktrees and GitHub

| Surface | Route | Enrolled disposition | Notes |
| --- | --- | --- | --- |
| Changes tab: status, diff, file sides, viewed marks | `/v1/projects/:id/git/*` | Relay | These are reads on the machine's repository. |
| Commit, discard, init, branch create, switch, delete, stash, merge | `/v1/projects/:id/git/*` | Relay | Writes to the machine's repository under its OS account. Full trust only. |
| Push, pull, fetch, sync, publish, clone | `git/*` and clone routes | Relay | Uses the machine's Git credentials (see below). |
| Pull request create, read, archive | `git/pull-request*` | Relay | Uses the machine's GitHub or GitLab identity. |
| GitHub and GitLab setup, sign-in, app authorization, host add or remove | `getGitHubSetup`, `startGitHubSignIn`, `addGitLabHost`, etc. | Owner | Stores tokens on the machine. Keep owner-only. |
| Worktrees: list, create, remove | `/v1/projects/:id/worktrees` | Relay | Creates and deletes directories on the machine. |
| Worktree menu, clone repository, add folder typed path | `WorktreeMenu`, `CloneRepositoryForm`, `FolderList` | Guard for the native dialog; typed path via relay | `nativeFolderDialog()` is undefined on a remote daemon, so the path is typed, as on an SSH environment. |

GitHub identity: the daemon's GitHub App connection is the only holder of the user's GitHub token (`daemon.ts` ~line 193), and the worker keeps a team token for shared Git operations. Under full trust, a member's push or PR on the machine uses the owner's GitHub identity unless the machine has a separate one. The trust page makes this a confirmation item.

## Servers and previews

| Surface | Route | Enrolled disposition | Notes |
| --- | --- | --- | --- |
| Server list, start, stop | `/v1/servers`, `servers.ts` | Guard today (`serversAreRemote`, `SERVERS_REMOTE_NOTE`) | The guard is on any remote daemon. The relay could carry these routes; lifting the guard is a product decision with its own review. |
| Built-in browser preview of a dev server | `BrowserSitePreview`, the `browser` routes | Guard today | The server listens on the machine's `127.0.0.1`, and this computer cannot reach it. Reaching it needs a port relay. |
| Port relay for a dev server | none | Not built | Must be limited to ports of servers the daemon itself manages, on `127.0.0.1` of the machine, with the owner or full-trust check. A general port forwarder is out of scope (the user's constraint on network targets). |
| Links opened in the system browser | `BrowserLinks` | Local | Shared chat links already open in the system browser; a link to a machine-local address stays unreachable. |

## Providers, models and settings

| Surface | Route | Enrolled disposition | Notes |
| --- | --- | --- | --- |
| Agents list, install, update, models | `getAgents`, `getAgentModels`, `/v1/agents` | Relay | The machine's providers are shown, as on an SSH environment. |
| Provider sign-in (device code, pasted code, terminal) | agent sign-in routes and `createSignInTerminal` | Owner or full trust | Credentials are the machine's. A member signing in changes the machine's login. Confirmation item. |
| Browser settings and site access, tool permissions | `/v1/browser-settings`, `setBrowserSiteAccess`, `setBrowserEnabled` | Owner | The backend README classifies these as worker security, local to the machine. |
| Power and sleep | `/v1/power`, `setSleepMode` | Owner for changes; the health probe reads `/v1/power` | The desktop's connection check reads it, so the relay must allow the read. |
| Database info and compact | `/v1/database`, `compactDatabase` | Owner | |
| Archive retention, pull request attribution | `/v1/archive-retention`, `/v1/pull-request-attribution` | Owner | Machine settings; a Space's resolved policy overrides them for backend chats. |
| Backend worker: pair, leave, link projects | `/v1/backend-worker/*` | Never relayed | This changes which backend the machine belongs to. Only the machine's own local window or its owner's local process may do it. |
| Skills, Briefback status and install | `getSkills`, `installBriefback` | Relay, install owner | Installing writes to the machine. |

## Desktop-side features

| Surface | Enrolled disposition | Notes |
| --- | --- | --- |
| Dictation and speech | Local | Captured on this computer; the text goes into the composer, so it works the same. Not verified here. |
| Notifications and native activity badge | Local | Driven by events of the active environment; likely works, not verified. |
| Quit, updates, OTA | Local | The desktop updates itself, not the machine. |
| Settings > Environments (SSH) | Kept for SSH hosts | Enrolled machines are listed separately and use no SSH. |

## Not parity (remains unavailable on purpose)

- Any capability that depends on this computer's own disk or programs.
- Owner-only machine administration, even with full trust.
- Anything not in the daemon's route table, and any new arbitrary port or process access.

## Checks needed before any row counts as parity

For each Relay row: run the surface end to end on a disposable enrolled machine through the relay, with the path and the environment name shown, and record the result. The existing daemon HTTP tests (`apps/daemon/test`, `httpTransport.test.ts`, `daemonSocket.integration.test.ts`) exercise the routes directly; they do not prove the relay path. Each row needs its own relay-path check, not an inference from the direct-route tests.

## Sources

- `apps/desktop/src/renderer/features/servers/serversStore.ts` (`SERVERS_REMOTE_NOTE`, `serversAreRemote`), `serverActions.ts`.
- `apps/desktop/src/renderer/stream/BrowserSitePreview.tsx` (remote loopback guard), `features/browser/useOpenFileInBrowser.ts`, `features/openWith/*`, `features/remote/useRemoteMode.ts`.
- `apps/daemon/src/http/fs-routes.ts`, `interactive-socket.ts`, `fs-watch-socket.ts`, `terminals.ts`, `servers.ts`, `sse.ts`.
- `apps/desktop/AGENTS.md` (Preview servers, Providers, Security invariants), `apps/daemon/src/backend/README.md` (Scoped settings).

## Open questions

- Whether servers and previews are part of the first enrolled release (see the trust page).
- Whether a dictation or notification path depends on the active environment's identity (not read).

## Assumptions and limits

- Route names are from `packages/protocol/src/api.ts` and the desktop `Transport` methods; the list is complete for the methods named, not for every daemon route.
- Nothing was run. Every "Relay" entry is an inference from the transport seam, to be verified.
