# Preview servers

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Let a project list its dev servers in `.clowdy/launch.json` or `.claude/launch.json`, and let the user start, watch, stop and open each one from the browser's empty tab, a browser toolbar popover and the Info tab. Tracked by `CLO-547`; stages are `CLO-595` (1), `CLO-596` (2), `CLO-597` (3), `CLO-598` (4) and `CLO-599` (5); follow-ups are `CLO-600` (remote hosts) and `CLO-601` (announced addresses).
**Approach:** The daemon reads and merges the two files for a place (folder or worktree), runs each server as a named terminal session, and reports status by probing the port. The renderer polls one list while a surface is visible and draws the same rows in three places. Nothing runs until the user presses Play.

**Decisions**

- Read both files. The list is the merge of `.clowdy/launch.json` and `.claude/launch.json`; an entry in `.clowdy` replaces a same-named entry from `.claude`. A worktree uses its own copy of each file and falls back, per file, to the folder's checkout copy; the server always runs in the worktree.
- Add server opens a launch file in the Files editor. It opens the first existing file (`.clowdy`, then `.claude`); with neither, it creates `.clowdy/launch.json` with one `dev` example entry and opens it. No form, and no program writes to an existing file, so comments survive.
- Play starts a server at once, with no confirmation, as in Claude Desktop. The exact command and folder are shown in the row's tooltip. A command from a file never runs on opening a project, creating a worktree, reading the file or changing it.
- Servers run on this computer only. For a chat on a remote host (`remoteEnvironments.remote`) every surface shows one explanation instead of rows and buttons; nothing opens the desktop's `localhost` for a remote server.
- A server is keyed by place plus name, not by chat: every chat of a worktree sees the same server. A server is a terminal session of the daemon titled with the server name: its output is in the Terminal tab ("Show output" opens it), it survives closing the window and ends when the daemon stops.
- Status is `stopped`, `starting` (process alive, port not answering yet), `running` (process alive and port answers; no port means alive only), `external` (the port answers but the server is not ours: Open without Stop), `failed` (it exited, with the exit reason and Show output) and `invalid` (the entry cannot be run, with the reason). A start into a busy port is refused with an `external` state and a message; the port is never moved on its own.
- Supported fields: `name`, `runtimeExecutable` with `runtimeArgs`, or `program` with `args`, `port`, `cwd` (relative to the place, `${workspaceFolder}` allowed, must stay inside it), `env`, and `url` (http or https, no credentials, localhost only, port equal to `port`). The server gets `PORT` from `port`. Other fields (`autoPort`, `autoVerify`, `version`, unknown ones) are ignored. Files may contain comments.
- Live state comes from polling `GET /v1/servers` every 2 seconds while a surface that shows servers is mounted and visible; there is no new event type. Port probing is needed anyway to see `external`, so one mechanism serves both.
- `ServerInfo` carries the resolved `url` to open; the renderer never builds `localhost:port` itself. Why: a later way for a worktree init script to announce a port or address (the user's idea) can reuse the same rows. Revisit with the follow-up task.
- Icons: the server icon is `@clowdy/icons/14/server` (drawn in Figma, synced); Play and Stop come from size 12 and are drawn at 14, as the other controls of a row.
- With no servers, the empty browser tab shows the hint and an Add server action, and Info shows no Servers group.

**Reuse:** `TerminalService.create` and `typedCommand` (`apps/daemon/src/terminals/`), `killTree` and `inheritedEnv` (`apps/daemon/src/process/`), `resolvePlace` (`apps/daemon/src/domain/places.ts`), `BrowserWelcome` and `data-browser-page-overlay` (`apps/desktop/src/renderer/features/browser/`), `Menu`/`MenuTrigger`/`Popover`/`GridList` (`packages/components`), `SummaryGroup`/`SummaryRow` (`apps/desktop/src/renderer/features/chats/SummaryRow.tsx`), `gitFactsOf` pattern for an observed per-transport store.

## Out of scope

- Servers on remote Linux hosts, SSH port forwarding and proxying through the daemon. Follow-up task.
- Scripts that announce ports or addresses for a worktree. Follow-up task.
- Entries without a command (url only), `autoPort`, rewriting `--port` arguments, a form for adding servers, a confirmation before the first start.
- The pointer button and the "..." menu seen in the reference toolbar.
- Persisting running servers across a daemon restart.

## Stage 1 — Servers in the daemon

**Depends on:** None.

**This stage:** Add everything the daemon needs: read and merge the launch files for a place, validate entries with a reason, start and stop a server as a terminal session, report status by probing the port, and serve it over three routes. It is one stage because a list without start and stop would be an unusable half of the contract the renderer stages build on. Settled decisions above fix the file rules, the status set, the place key and the "never run on read" rule.

- [x] Complete
  - [x] Config reader: JSON with comments, both files merged, worktree fallback per file, invalid entries and unreadable files reported with a reason
  - [x] Protocol: `ServerInfo` (name, command line for display, folder, port, resolved `url`, file, status, problem, terminal id, a flag for an entry edited or removed since start) and the list, start and stop routes
  - [x] Service: start through `typedCommand` in a terminal titled with the server name, `PORT` and `env` applied, folder kept inside the place, stop that ends the process tree, probe with a short timeout and a one-second cache
  - [x] Restart, double start, busy port, early exit, removed entry still running, worktree removed, daemon stop
  - [x] Real tests with real processes and ports

**Read**

- `apps/daemon/src/terminals/service.ts`, `session.ts`, `commandLine.ts`, `operation.ts` — the session to reuse and how a command is typed safely
- `apps/daemon/src/http/terminals.ts`, `packages/protocol/src/terminals.ts`, `packages/protocol/src/api.ts` — route and contract pattern to copy
- `apps/daemon/src/domain/places.ts`, `apps/daemon/src/fs/service.ts`, `apps/daemon/src/fs/paths.ts` — place resolution and safe file reads; check whether dot folders such as `.claude` and `.clowdy` are readable
- `apps/daemon/src/process/kill.ts`, `process/env.ts` — tree kill and the environment children get
- `.briefback/preview-servers/research/launch-json-format.md`, `daemon-processes.md` — field rules and the process findings

**Files**

- `packages/protocol/src/servers.ts` — create: the server contract and route docs; it cannot join `terminals.ts` because it is a separate feature with its own routes; export from the protocol index and add the routes to `api.ts` and `api.test.ts`
- `packages/protocol/src/terminals.ts` — `TerminalInfo`: optional server name so the Terminal tab can title and group a server's terminal
- `apps/daemon/src/servers/config.ts` — create: read, parse, merge and validate; separate from the service so it can be tested without processes
- `apps/daemon/src/servers/service.ts` — create: `ServerService` with `list`, `start`, `stop`, `stopAll`; wired in `daemon.ts` and its stop sequence
- `apps/daemon/src/http/servers.ts` — create: `serverRoutes`, registered in `http/routes.ts`
- `apps/daemon/src/terminals/service.ts` — `TerminalService`: accept the title and keep server terminals out of the sweep of exited sessions until stopped
- `apps/daemon/test/servers-config.test.ts`, `apps/daemon/test/servers-service.test.ts` — create: real files, real processes and real ports, no mocks of the terminal

**Done when:** A test daemon given the two-server example (`buzz-api` on 3000 and `buzz-web` on 5280) lists both, starts and stops each through the routes with correct status transitions, and reports a busy port, a failing command, a bad entry and an unreadable file with a reason.
**Verify:** `cd apps/daemon && bun test test/servers-config.test.ts test/servers-service.test.ts --timeout 20000`, then `bun run typecheck` and `bun run lint` in `apps/daemon` and `packages/protocol`, and `bunx vitest run src/api.test.ts` in `packages/protocol`.
**Commits:** `b290a67ed` protocol contract; `9c349e7fc` launch-file reader; `ba20e71ea` service, routes, wiring; `a2be54527` review fixes (stop waits for the whole group and for a pending start, four tests); `2dacbf1c2` quote a typed word that starts with `=`. Checked: servers config and service tests 61 pass, terminals-signin 8 pass, daemon typecheck and lint exit 0, protocol typecheck, lint and api test pass. Not checked: Windows, login zsh or fish, remote host, renderer.

## Stage 2 — Renderer foundation and Add server

**Depends on:** Stage 1.

**This stage:** Give the three surfaces one shared base so they stay consistent: transport methods, an observed per-place store that polls while mounted and visible, actions (start, stop, open, Show output, Add server) and the remote explanation. It encodes the Add server, remote and polling decisions. Fixtures carry the two buzz servers so the surfaces can be checked without a daemon.

- [x] Complete
  - [x] Transport methods in the HTTP and fixture transports, fixtures with the two example servers in the states stopped, starting, running, external and failed
  - [x] A store keyed by place that polls only while observed and visible and keeps the last good list on a failed poll
  - [x] Actions: Play, Stop, Open (navigate the empty tab, or open a tab and show the Browser panel), Show output (open the server's terminal), Add server
  - [x] A remote rule used by every surface: one explanation, no rows and no calls

**Read**

- `apps/desktop/src/renderer/daemon/transport.ts`, `httpTransport.ts`, `fixtureTransport.ts`, `fixtureTerminals.ts`, `fixtureData.ts` — transport pattern and fixtures
- `apps/desktop/src/renderer/features/changes/gitFacts.ts`, `useGitFacts.ts` — observed per-transport store pattern
- `apps/desktop/src/renderer/features/sidePanel/currentPlace.ts` — place of a chat
- `apps/desktop/src/renderer/features/browser/BrowserLinks.tsx`, `useOpenFileInBrowser.ts`, `apps/desktop/src/renderer/stream/BrowserSitePreview.tsx` — how a URL is opened and how remote loopback is refused
- `apps/desktop/src/renderer/features/terminal/TerminalsStore.ts`, `openInTerminal.ts` — opening a terminal from elsewhere
- `apps/desktop/src/renderer/features/files/` — how the Files tab opens a file
- `apps/desktop/AGENTS.md`, `packages/components/AGENTS.md` — renderer rules

**Files**

- `apps/desktop/src/renderer/daemon/transport.ts`, `httpTransport.ts`, `fixtureTransport.ts`, `fixtureData.ts` — `Transport`: list, start and stop servers; fixtures
- `apps/desktop/src/renderer/features/servers/serversStore.ts`, `useServers.ts`, `serverActions.ts` — create: a feature folder so browser and Info share it without importing each other
- `apps/desktop/src/renderer/features/servers/addServer.ts` — create: finds or creates the launch file and opens it in Files
- `apps/desktop/src/renderer/features/servers/*.test.ts` — create: store, polling lifetime, actions, remote rule

**Done when:** With fixtures, the store lists the example servers for the right place, polls only while observed, and each action calls the right transport or bridge method; for a remote environment it returns the explanation and makes no call.
**Verify:** `cd apps/desktop && bunx vitest run src/renderer/features/servers`, then `bun run typecheck` and `bun run lint`.
**Commits:** `3bd451699` transport methods and fixtures; `28ca4800e` store, actions, Add server; `7dfc57606` Terminal tab titled with the server name; `6b3b7b5e7` start waits for the runnable entry. Checked: servers, transport and terminal tests 130 pass, biome exit 0; typecheck has only the older BrowserTab.test.tsx error, fixed by Stage 3. Not checked: real daemon over HTTP, real Electron, the Terminal tab drawn.

## Stage 3 — Browser: empty tab card and toolbar popover

**Depends on:** Stage 2.

**This stage:** Fill the empty tab and add the quick list above it. The empty tab is a native view, so the card is an overlay in the `.page` host marked `data-browser-page-overlay`, like `BrowserWelcome`. The toolbar gets a Servers button that opens a Menu popover with Play per server, a separator and Add server. Rows use the shared list components.

- [x] Complete
  - [x] Empty `about:blank` tab shows the card with icon, name, `:port`, status control and Open, plus the two-line hint naming the actual file; with no servers, the hint and Add server
  - [x] Toolbar button and popover with the same rows, Show output and Add server
  - [x] Starting from the card navigates the empty tab once the server answers; failures show a message with Show output
  - [x] Remote chats show the explanation; no project or no bridge disables the controls
  - [x] Tests mirror `BrowserTab.test.tsx`; a real Electron check of the overlay and popover over the native view

**Read**

- `apps/desktop/src/renderer/features/browser/BrowserTab.tsx`, `BrowserTab.module.css`, `BrowserTab.test.tsx`, `BrowserWelcome.tsx`, `BrowserWelcome.module.css`, `browserBounds.ts` — where the card and button go and how the native view hides
- `apps/desktop/src/renderer/features/servers/` — Stage 2 store and actions
- `packages/components/src/List/Menu.tsx`, `GridList.tsx`, `RowControls.tsx`, `packages/components/src/Popover/Popover.tsx` — shared list and popover
- `.briefback/preview-servers/research/ui-surfaces.md` — constraints of native views

**Files**

- `apps/desktop/src/renderer/features/browser/BrowserTab.tsx`, `BrowserTab.module.css` — toolbar button, popover, empty-tab overlay
- `apps/desktop/src/renderer/features/browser/BrowserServers.tsx`, `BrowserServers.module.css`, `BrowserServers.test.tsx` — create: the card and the menu content shared by both, separate because `BrowserTab` is already large
- `apps/desktop/scripts/check-browser-native.ts` — extend only if an assertion for the overlay and popover fits there

**Done when:** In a real Electron window, the example servers appear on a new tab and in the popover, Play starts a server and the tab opens its address, and the card disappears once a page loads.
**Verify:** `cd apps/desktop && bunx vitest run src/renderer/features/browser src/renderer/features/servers`, `bun run typecheck`, `bun run lint`, plus an isolated Electron flow recorded in Stage 5.
**Commits:** `f3e334f38` `stacked` row on the shared grid list; `3455c70b7` card, popover and BrowserTab wiring; `3c4fca1e8` tooltip test; `ea888e320` review fix (popover Play never loads into an agent-controlled tab). Checked: browser and servers tests 107 pass, components List 11 pass, desktop and components typecheck exit 0, biome exit 0, screenshots of every state in a hidden harness with a stubbed bridge. Not checked: a real native view under the overlay and popover (the old check-browser-native script exits 1 with No space is open), keyboard use, Windows. A stale refusal note on the card can reappear (minor).

## Stage 4 — Info: Servers group

**Depends on:** Stage 2.

**This stage:** Add the Servers group at the end of Info, in the file-disjoint area of `features/chats`, so it can run beside Stage 3. A row shows the server icon, name, address and one status control (Play, or a Stop square while starting or running, or Open for an external server), and Show output in its menu. The group follows the shared-list rule: extend `SummaryRow` or build on `GridList`, whichever keeps the sliding highlight.

- [x] Complete
  - [x] Group shown only when there is at least one entry or a launch-file problem; hidden otherwise and while remote (explanation instead)
  - [x] Rows, statuses, failure reason and invalid entries read clearly at the narrow side-panel width
  - [x] Nothing is read or polled while Info is not drawn; the observer-count tests still pass
  - [x] Tests and a fixture screenshot

**Read**

- `apps/desktop/src/renderer/features/chats/SummaryContent.tsx`, `SummaryRow.tsx`, `RunningAgents.tsx`, `useSummaryGit.ts`, `SummaryBlocks.test.tsx`, `ChatSummaryColumn.test.tsx` — group composition, row format, the observer-count rule
- `apps/desktop/src/renderer/features/servers/` — Stage 2 store and actions
- `apps/desktop/scripts/screenshot.ts` — fixture screenshots (`?fixtures=static&chat=...&panel=open&panelTab=info`)

**Files**

- `apps/desktop/src/renderer/features/chats/SummaryServers.tsx` — create: the group; `SummaryContent.tsx` imports it
- `apps/desktop/src/renderer/features/chats/SummaryRow.tsx` — an always-visible icon action, only if the group needs it
- `apps/desktop/src/renderer/features/chats/SummaryServers.test.tsx` — create

**Done when:** The Info tab shows the example servers for the chat's place with working Play, Stop and Open, and shows nothing for a project without launch files.
**Verify:** `cd apps/desktop && bunx vitest run src/renderer/features/chats`, `bun run typecheck`, `bun run lint`, plus a fixture screenshot of the Info tab.
**Commits:** `8385cb03f` the Servers group in Info; `fd26ca046` test that Stop does not also open the row. Checked: Info, browser and servers tests 223 pass, biome exit 0, typecheck exit 0, fixture screenshots of every state in light, dark and 360 px. Not checked: real hover, keyboard use, real daemon, real Electron bridge, Windows. Eight failures in ConversationHeader, ComposerModel and ChatView come from other work on the branch.

## Stage 5 — Proof in the real app and docs

**Depends on:** Stage 1, Stage 3, Stage 4.

**This stage:** Check the whole thing the way the user will meet it, in an isolated Electron with a real daemon and a temporary data folder, never the running app. Then update the docs that describe these areas and open the follow-up tasks.

- [ ] Complete (open: the defects under Commits go to a fix stage, then the checks below are repeated)
  - [x] Real flow with the two-server example in a folder and in a worktree: start, status, open, stop, Show output; the same rows in all three places (real daemon over HTTP, renderer in the hidden harness, browser surfaces with a stubbed bridge; not a real Electron window)
  - [x] Failure cases: bad JSON, bad entry, busy port, command that fails, file edited while running, removed entry still running, worktree without the file
  - [x] Lifecycle: close and reopen the panel and the window, switch project and worktree, quit the daemon (SIGTERM and SIGKILL: orphans found, see D4)
  - [x] Remote chat shows the explanation and opens nothing on this computer
  - [ ] Docs updated; follow-up tasks exist; independent review done (docs updated, `CLO-600` and `CLO-601` exist, this check was run by an agent that did not write the code; the real renderer card over a real `WebContentsView` still needs a person)

**Read**

- `apps/desktop/scripts/screenshot.ts`, `scripts/check-browser-native.ts`, `DEVELOPING.md` — how to run isolated Electron and a test daemon
- `apps/desktop/AGENTS.md`, `spec.md` — docs to update; the "Chat summary" section still describes the removed popover and column

**Files**

- `apps/desktop/AGENTS.md` — servers feature, and the stale Chat summary text
- `spec.md` — product description of preview servers, if it covers the browser
- `.briefback/preview-servers/plan.md` — record checks and gaps

**Done when:** The recorded checks pass in an isolated Electron, every gap is named, and the docs match the code.
**Verify:** The flows above, recorded with revision, command, environment, result and what was not checked; `bunx turbo run lint typecheck test --affected --concurrency=1` once the user agrees to the broad run.
**Commits:** `c1555db7b` the native browser check runs again and covers the empty tab; `e48ea766e` docs: Info tab, Preview servers section, daemon layout. `spec.md` is not tracked any more (`9c9d74306`), so nothing was changed there; no `package.json` or lockfile changed since `b290a67ed~1` (checked with `git diff --name-only`).

**Proof (CLO-599).** Tested revision `e04663ab7`, plus the two commits above (docs and scripts only; no product file was touched). 2026-12-06, macOS 27.2.1 (Darwin 27.2.0), Bun 1.4.4, Electron 45.2.1, zsh. Every run used a temporary data folder, its own ports (38001 to 38700, 5391 for Vite) and the hidden screenshot harness; the user's running Clowdy, its data folder and its ports were not touched, and no visible window was opened. Scripts and shots are kept outside the repo in `/tmp/preview-check/` (`lib.ts`, `a1.ts` to `a6.ts` for the daemon, `ui-daemon.ts` and `shoot.sh` for the renderer, `shots/*.png`), and are not part of the repo.

Criteria, as the user's completion criteria read:

1. *The two-server example appears consistently in all three places.* Passed. A real daemon with a git repo and a real worktree (`workspace.create`, `workspace.open`) listed `buzz-api` and `buzz-web` (`bun run --cwd apps/api|web dev`, ports of my own) in the Info tab, on the empty browser tab and in the Servers popover, with the same names, ports and states, for the folder chat and for the worktree chat (both worktree chats of one worktree showed one state). The worktree copy of a committed `.clowdy/launch.json` is used; an untracked one falls back to the folder's, file by file; the server runs in the worktree (`@<worktree>/apps/api`).
2. *Start, observe, stop, open.* Passed. Play in Info went `starting` then `running` in about 1.5 s, the port answered, Stop closed the port and left no process, Open from the card sent `navigate http://localhost:38501` (the card went away) and a press on an Info row sent `new` with the address and showed the Browser tab (the popover's own Open was not pressed; its rows and Add server were listed), Show output chose the server's terminal and the Terminal tab was labelled `nope`, `boom` and `buzz-web`. Not run: a real click inside a real Electron window.
3. *Feedback for invalid configuration, failed startup and a busy port.* Passed. A missing program reads `The command was not found (exit code 127)`, `exit 3` reads `Exited with code 3`, a kill reads `Ended by a signal (exit code 137)`, each with a toast and `Show output`; a busy port is `external`, `Running outside Clowdy`, with a start refused (409) and no Stop; bad entries read `env sets CLOWDY_TOKEN, which a server cannot set`, `url must be on this machine, at localhost`, `port must be a whole number from 1 to 65535`, `The name is used twice in .clowdy/launch.json` and so on (about 30 entries tried); bad JSON is a row `Couldn’t read .claude/launch.json` with `Open file` and the other file is still listed. See D2, D3 and D7 for the gaps in what is said.
4. *Changes are reflected, with no stale or confusing entries.* Passed. A file rewritten through the app showed new, removed and invalid entries within the 4.5 s waited (two polls); a running server whose entry was edited or removed stays, `Edited since it started`, and stopping it removes the row; `.clowdy` replaces `.claude` for a same name, including when the replacement is invalid.
5. *Lifecycle.* Passed with D1, D4, D5 and D6. A new window (the page reloaded) while two servers ran showed both `running` with Stop; closing and reopening the Info tab and switching chats between folder and worktree kept every server; the page polls only while a surface is drawn and the window is visible (0 reads on the Files tab, 3 in 4.5 s on Info, 0 while `document.hidden`, 1 on coming back, 0 with the panel shut). A daemon stopped by SIGTERM ended every server in the same process group (4 servers, 3.0 s when two ignored SIGTERM, 28 ms for 16 plain ones); a SIGKILL of the daemon ended those that honour the hang-up and left the others running on their ports.
6. *Remote chats do not open this computer's localhost.* Passed. With `remoteEnvironments` set to a connected remote, Info, the empty tab and the popover each said `Preview servers aren’t available on remote hosts yet`, with no row and no button, and a spy on `fetch` saw 0 calls to `/v1/servers` in 12 s (the same spy saw 4 calls in 7 s without the remote flag). Not run: a real remote host.

Break attempts and what happened (probes are in `/tmp/preview-check/a2.ts` to `a6.ts`):

- A launch file symlinked out of the project, the `.clowdy` folder symlinked out, a folder in the place of the file, a 5 MB file, 300 entries: refused with a reason, listed `servers` from the other file, 0 to 15 ms, 200 entries kept.
- Name with spaces, quotes, emoji and `$(touch ...)`; arguments with `$(...)`, backticks, `;`, `&&`, `*`, `=x`; an executable `bun; touch ...`: all typed as one quoted word each, no file made, the arguments reached the program as written.
- Ports `"3000"`, `0`, `70000`, `3000.5` and a `url` with credentials, another host or another port: invalid. A foreign workspace or folder id of another project: 404. No token 401, a wrong Host 403.
- 20 starts at once: 16 started and 4 refused with `This machine already runs 16 terminals` (409); 16 servers also lock the person's own Terminal tab out. Output of about 160 MB from one server: list latency 0 to 3 ms, daemon RSS flat at 147 MB.
- Two daemons starting the same server at once: both started, the second lost the port, read `external` and kept its own failed terminal; sequentially the second is refused.
- A daemon killed and started again while the page polled: the rows stayed `running` for the 5 s it was down, and `stopped` once it was back (D6).
- A command that backgrounds the real server and exits 0: `failed`, `Exited with code 0`.

Defects (all open; none stops a criterion, each has a repro in `/tmp/preview-check`):

- **D1, medium** A server of another place that holds the port reads `external`, `Running outside Clowdy`, with no Stop. With the committed example in a folder and in a worktree, starting `buzz-api` in the folder makes `buzz-api` and `buzz-web` read `external` in the worktree chat (and the reverse): they are this daemon's own servers. Suspect `apps/daemon/src/servers/service.ts` `#row` (the port answers, and `#runs` of the other place is not asked).
- **D2, medium** A server that listens on another port than `port`, or whose `env` sets `PORT`, stays `starting` for ever (11 s tried, 60 s is when the toast gives up), with no `failed`. Suspect `service.ts` `#alive`; there is no deadline.
- **D3, low** `cwd: ../outside` that does not exist reads `The folder ../outside does not exist`, not `cwd leads out of the project folder` (`config.ts` `readCwd` looks for the folder before it checks containment). An empty launch file reads `Not valid JSON: Unexpected end of input`.
- **D4, low** A child that starts its own session survives Stop and the daemon's SIGTERM (`sleep 3001`, ppid 1); a server that ignores SIGHUP survives a SIGKILL of the daemon and holds its port, so the next daemon lists it `external`, with no Stop (`killTree` signals the group only, `pty.ts`). Plain `bun run` servers end in all four cases.
- **D5, low** A backward jump of the clock freezes the cached look at a port: `service.ts` `#answers` (`now - last.at < probeCacheMs`, no lower bound). Measured with `setSystemTime` in a test: clock back 1 hour, port freed, still `external` 4.5 s later and until the clock catches up.
- **D6, low** Only the empty tab card says the list is `stale`; Info and the popover keep `running` and Stop when the daemon is gone (`BrowserServers.tsx:357` is the only use of `servers.stale`).
- **D7, low** (reported earlier, confirmed) Any 404 reads `This server is no longer in the launch files`: a start in a removed worktree answers `Workspace wks_gone does not exist` and the toast says the first (`serverActions.ts` `serverFailure`).
- **D8, low** (reported earlier, confirmed by reading `BrowserServers.tsx` `ServerCardRow`, not drawn) the refusal note stays in `refusal` and shows again whenever that server reads `stopped`. The PowerShell `|| exit 127` gap was confirmed by reading `service.ts` (no `|| exit 127` for a non-posix shell); it cannot run here.

**Fixes of the defects (CLO-599, 2026-12-06).** Commits `6a374562e` (daemon and protocol docs) and `09bd5605a` (renderer); the Known limits lines are in `apps/desktop/AGENTS.md`. Each fix has a test that failed on the code before it, and each daemon repro was run again against a real daemon (own temp folder, ports 388xx; script `/tmp/preview-check/fix-repro.ts`, output `fix-repro.out`).

- **D1 fixed.** The daemon looks at the servers it runs in every place when a port answers and the row has no process of its own: `problem` reads `Port 3000 is in use by buzz-api in another folder`, `... in the worktree <branch>` (`... in another worktree` for a detached one), or `... is in use by <name>` for another entry of the same place; `null` when it knows no holder, and the surfaces then say `Running outside Clowdy`. Status stays `external`, Stop stays off, a start is refused (409). Both surfaces now show `problem` for `external`. Re-run: folder started, worktree row `buzz-api:external (Port 38811 is in use by buzz-api in another folder)`, start 409, stop 409; worktree started, folder row `external ... in the worktree chk/fix-wt`.
- **D2 fixed.** `ServerTuning.answerWaitMs` (30 s, `DEFAULT_ANSWER_WAIT_MS`) from the start: a server still not answering keeps `starting` and gets `problem` `Not answering on port N yet`; it is cleared when the port answers. Surfaces show it under the name. Re-run with `env.PORT` elsewhere: `starting` with no problem at 5 s and 25 s, `Not answering on port 38816 yet` at 32 s, Stop answered `stopped` and the other port freed.
- **D3 fixed.** `readCwd` checks containment before existence: `../outside`, `..` and an absolute path that is not there read `cwd leads out of the project folder`; a missing folder inside the project still reads `The folder apps/nothing does not exist`.
- **D5 fixed.** The probe cache, the wait after a process ended and the stop wait use `performance.now()`. Test: `setSystemTime` an hour back, port freed, row `stopped` after the cache (it stayed `external` before).
- **D6 fixed.** `SERVERS_STALE_NOTE` (`Couldn’t refresh the list`) is drawn in the card, in the Info group (under the rows) and in the popover (a disabled item after the rows); rows stay.
- **D7 fixed.** The daemon marks the 404 of a name no file lists with `details.reason: 'unlisted'`; the renderer says `This server is no longer in the launch files` only for that. Other 404s (worktree, folder, project: the daemon names an id in its sentence) say `The place of this server is gone`. Checked on the real HTTP transport against the daemon: the entry carries `{ reason: 'unlisted' }`, the three place cases carry no details. A worktree whose directory is gone but whose record stays answers 503 `The worktree <path> is missing`, which is shown as the daemon words it (not changed).
- **D8 fixed.** The card clears the refusal as soon as that server reads anything but `stopped`, as well as on a new Play.
- **Known and left:** D4, the PowerShell `|| exit 127` gap and the empty launch file are lines under Known limits in `apps/desktop/AGENTS.md`.

Checked: `cd apps/daemon && bun test test/servers-config.test.ts test/servers-service.test.ts --timeout 20000` 71 pass; desktop `bunx vitest run` of servers, browser, SummaryServers, SummaryBlocks and ChatSummaryColumn 237 pass; daemon, protocol and desktop typecheck and lint or biome exit 0; hidden screenshots of Info (held and silent rows, stale note), the card and the popover (fixture `?servers=external,starting,silent`). Not checked: a real Electron window, the held and silent rows from a real daemon in the renderer (only the daemon rows and the fixtures), Windows, the independent re-check that makes the stage complete.

Native browser: `bun scripts/check-browser-native.ts` exits 0 twice (`Browser native check passed`), hidden window, own profile. Gaps: the card and the popover over a real `WebContentsView`, a real click, keyboard use, hover and the visual overlap of a DOM element above a native view were not seen: the smallest visible check is to open Browser on a new tab in a project that lists a server, see the card on a blank page, press Play and watch the page replace it. Not run at all: Windows, Linux, a remote host, the packaged app, the full repo suite (the user has not agreed to it).

Checks at the end (focused): `cd apps/daemon && bun test test/servers-config.test.ts test/servers-service.test.ts --timeout 20000`; `cd apps/desktop && bunx vitest run src/renderer/features/servers src/renderer/features/browser src/renderer/features/chats/SummaryServers.test.tsx src/renderer/features/chats/SummaryBlocks.test.tsx`; `bun run typecheck` in `apps/desktop`, `apps/daemon`, `packages/protocol`, `packages/components`; `bunx biome check` on the changed scripts.

## Polish of the rows (CLO-602)

The user's feedback on the working feature, applied to the card, the popover and Info together. Every row has two lines in every state (the name and a caption: `Not running`, `Starting`, `Running`, `Running outside Clowdy`, the daemon's phrase for `failed`, `invalid` and a silent start), so a row keeps its height after Play; the captions live in `features/servers/serverRows.ts`, which all three surfaces use. The Server icon replaces Rows and is centered on the two lines. The card's frame is a box around the list, not a border on it: the list's sliding hover plate is placed from the padding box, so a border on the list pushed the plate 1px right and down (6px on two sides, 4px on the others). Play and Stop are drawn at 14 like Open and Show output.

Second round (the user): the card says nothing about files any more. The hint `Run a server to preview your app, or enter a URL` is the first line of the group in the middle of the page, with the servers under it, and nothing is drawn below the group; a settings button at the end of the hint's line opens the launch file the way Add server does (`actions.addServer`, with its own toast title) and is there only while the card lists servers. `ServersView`'s `launchFile` is gone with the sentence that used it.

Third round (the user, from anthropics/claude-code issues 104102, 106944 and 105374): the three surfaces draw a server through one row (`features/servers/ServerRow.tsx`), with 30px controls and the address after a status dot, and Info has no overflow menu. An entry with a `url` and no command is a link (`ServerInfo.kind: 'link'`): listed with a Link icon, its address under the name and Open alone, never run (`CLO-604`). `${env:NAME}` in `port` and `url` and an `envFile` (a worktree reads only its own) let each worktree keep its port (`CLO-605`). A system skill `clowdy:servers` teaches agents the format, and `apps/daemon/test/servers-skill.test.ts` reads each of its examples with the daemon's reader (`CLO-606`). Left out on purpose: reading the url from the server's output (`urlPattern`), trusting `*.test` and similar domains in the browser, the idle stop of Claude's preview.

Fourth round (the user): the Servers button of the browser's toolbar is gone with its popover (`BrowserServersMenu.tsx`, `ServerMenuItem`): the card on a new tab already draws the servers in the middle, and Info has its group. So `ServerGridItem` is the one row and always draws the address, and the `withAddress` option went with the popover that was too narrow for it. A row's text is 30px (a 16px name, a 14px caption in 11px type, no gap between), the height of the 30px controls, so the row's 8px padding gives the same 8px above, below and to the right of a button; the shared list takes the right inset and the gap of its copy from two CSS variables a row can set (`--clowdy-listbox-item-end-inset`, `--clowdy-listbox-item-copy-gap`). A row is 46px; the card of a project with no server is as tall as a card with one row, 56px. Measured in the hidden harness at 1280 and 1050 (light and dark; the card, Info, links): row 46, button 30, insets 8/8/8, name 16, caption 14, text 30.

Fifth round (the user, from the Info panel at its narrowest): the caption `Not running` under every name overlapped the address, and two lines in a 256px list were too much. The cause was in the shared list: a row's end (address and buttons) was capped to 60% of the row and, wider than that, spilled left over the name; a row can now lift the cap (`--clowdy-listbox-item-end-max-width`). Info draws its rows `compact`: one line unless the row has something to say (`serverNote`: why it ended or cannot run, who holds its port, that nothing answers yet, that its entry was edited), 38px with 4px around the 30px buttons. A link's address is at the end, without a dot, and whole in the hover of its name. Below 300px of list width the address text goes and the dot stays, and the room kept for two buttons goes too. The card on a new tab keeps its caption and 46px rows. Measured at 1280 and 900: no overlap, names 76 to 168px wide where they were 15 to 64.

Sixth round (the user, on the copy): a launch entry is a command (`dev`, `test`) or a link, and a server is only one kind of command, so the surfaces name the two things and not their sum. The empty card says `Add a command to run or a link to open` (the two verbs of the Play and Open buttons the rows will have), the settings button `Add a command or link` and then `Edit commands and links`, the Info group and the card's list `Commands and links`, a failed add `Couldn’t add a command or link`. Left as it was: the hint above the card (`Run a server to preview your app, or enter a URL`, where a server is the main case), the remote-host note (`Preview servers aren’t available on remote hosts yet`), the names of files, identifiers and the `servers` skill.

Seventh round (the user, on the Info rows and their hovers): Info is compact, so its buttons are the 24px of the rest of the panel and a one-line row is the list's 30px (3px around each button); the card on the empty tab keeps the 30px buttons. The black tooltip on a name (command and folder) and the native `title` on the address and the caption are gone: a row opens a card beside it when hovered (`ServerPreview`, built on a new `shared/HoverCard.tsx` that opens for the closest ancestor its selector names, in the look of a task's card): the name, the address with its status dot or, for a link, the URL, the command in a mark of its own, the folder it runs in with the home folder as `~`, and the state in words. What a type has none of is left out (a link has no command, a command with no port no address). Links keep the Link icon; a favicon is a later step (it would need the address's own icon, which the window knows only for a page it has opened).


Eighth round (the user, on commands that are not servers): the address decides what an entry is. A command with a `port` or a `url` is a server and Play waits for the address and opens the browser; one with neither (`bun install`) is a command and Play shows its terminal, with no toast and no wait. The daemon gains the status `finished` (exit code 0, or 130 for Ctrl+C), drawn with a grey dot and `Finished` for servers and commands alike, with Output and Play on its row; any other end stays `failed`. A server that ends before its address answers shows its output and says so. The Terminal tab has a Commands button before the close button: a popover with the compact rows of every entry that runs (links left out), Play showing the terminal, and a last row that opens the launch file. The `clowdy:servers` skill states the rule so agents give a `port` only to what serves a page. Open, from the user's `./reforma start` question: a launcher that exits and leaves docker running behind a domain (`app.localtest.me`) has no port to look at; readiness by the entry's `url`, an optional `stop` command and an explicit `open` field are proposed, not built.

Ninth round (the user, from a real window): the three kinds of entry look different. A server keeps the Server icon, a command with no address gets Terminal and a link keeps Link with an up-right arrow for Open instead of the globe (`serverType`, `data-server-type`). The rows that showed every link and command as a stopped server with Play came from the running daemon, which was started before the link and `${env:NAME}` support reached the checkout it runs from (a daemon does not reload its code), not from the window: restarting it fixes that. The fixture gets a `commands` word.

Tenth round (the user): the indeterminate bar in a row that is starting repeated the toast's, so it is gone. The caption `Starting` shimmers with the shared `Shimmer` instead, or the name when the row has no caption (a compact row), and the row keeps its height.

Eleventh round (the user): the card on the empty browser tab lists servers and links only, since Play on a command with no address shows a terminal and not a page. Info keeps all three kinds and the Terminal tab's button lists commands and servers. A project that lists only commands gets the empty card there, which now says `Add a server to run or a link to open`.

Twelfth round (the user, after trying it): Show output is on every row that has a terminal, in every state, first of its buttons; the globe Open button is gone from servers, since a press on the row does the same. A link keeps its one Open button with the up-right arrow, where there is no other mark that it leaves for an address. Open was never offered to a window that cannot open addresses: such a row is not pressable.

Thirteenth round (the user): the address text is gone from every compact row (Info, the Terminal tab's list) for good, as it was at the narrowest panel: the dot stays, a link's row has nothing at its end but its arrow, and the card of the row has the address. The empty browser tab's card keeps it. The width query and the container on Info's rows are removed.

Fourteenth round (the user): a link wears the icon of its site. The browser already fetches each tab's icon; the window now remembers it per site (`siteIcons`, on this device, small images only, the last 60 sites, cleared with the browser's cache) and draws it in the row and the card of a link, with the link mark until the site was opened once. No request is made to fill it from a launch file's addresses, so an unopened link keeps its mark. Not done: an opt-in to fetch the icons of the listed links at once.

Fifteenth round (the user, from a wireframe): the card of a row is laid out in three parts. The header holds the icon of the entry (a link's favicon moved here from the address line), the name and, at its end, the state in a smaller, muted word with the dot (`serverStateLabel`; green for Running); a separator follows. The details come after it, each with an icon: Globe for the address or where a link leads (the dot is gone from the address, it is only an address), TerminalSquare for the command, Folder for the directory. A phrase that says more than the state word (a problem, an edit after the start, a refused start) is the last line. The command's icon is `TerminalSquare`, synced from Figma into the 14 pack, on the rows, on Show output and in the card; `serverTypeIcon` is shared by the row and the card.

Sixteenth round (the user): the heading of the group in Info gets a `Configure` link, in the quiet look of "Show all commits", that opens the launch file in the Files tab (the same action as the browser card's settings button).
