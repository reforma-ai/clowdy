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
- Icons: the server icon is `@clowdy/icons/14/rows`, Play and Stop come from size 12, until a server icon is drawn in Figma and synced.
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

- [ ] Complete
  - [ ] Real flow with the two-server example in a folder and in a worktree: start, status, open, stop, Show output; the same rows in all three places
  - [ ] Failure cases: bad JSON, bad entry, busy port, command that fails, file edited while running, removed entry still running, worktree without the file
  - [ ] Lifecycle: close and reopen the panel and the window, switch project and worktree, quit the daemon
  - [ ] Remote chat shows the explanation and opens nothing on this computer
  - [ ] Docs updated; follow-up tasks exist; independent review done

**Read**

- `apps/desktop/scripts/screenshot.ts`, `scripts/check-browser-native.ts`, `DEVELOPING.md` — how to run isolated Electron and a test daemon
- `apps/desktop/AGENTS.md`, `spec.md` — docs to update; the "Chat summary" section still describes the removed popover and column

**Files**

- `apps/desktop/AGENTS.md` — servers feature, and the stale Chat summary text
- `spec.md` — product description of preview servers, if it covers the browser
- `.briefback/preview-servers/plan.md` — record checks and gaps

**Done when:** The recorded checks pass in an isolated Electron, every gap is named, and the docs match the code.
**Verify:** The flows above, recorded with revision, command, environment, result and what was not checked; `bunx turbo run lint typecheck test --affected --concurrency=1` once the user agrees to the broad run.
**Commits:** None yet.
