# Browser settings like ChatGPT's

> Keep this plan current during implementation.
> Check a stage only after done-when, verification, review, and commit.
> Record landed commits under the stage they implement.

**Goal:** Settings → Browser and the browser panel give the person the controls ChatGPT's browser has and Clowdy lacks: turn the built-in browser off, choose where links open, choose where downloads go, clear what the browser stored, and a menu for the page (zoom, find, print).
**Approach:** Five stages. Stages 1 and 5 are separate threads in their own worktrees; stages 2 to 4 are one owner, who builds the shared pieces (bridge, preload, main handlers, settings sections) in order. Every settings section lives in a file of its own under `apps/desktop/src/renderer/features/browser/` and is mounted in `BrowserSettings.tsx` by one import and one element, so merges stay small.

**Decisions** (the person decided the first six, the rest follow from them)

- **Switch.** A card at the top of Settings → Browser: `Built-in browser`, `Show the Browser tab and let agents use it`, a switch. Default on. It is stored in the daemon, in `BrowserSettings` as `enabled` (the agent's tools depend on it). Off means: the Browser tab is gone from the side panel and from every way to it (tab order, commands, shortcuts, a remembered active tab falls back to Info); the daemon no longer offers the `browser` tool; `computer_js` stays for native apps, and its browser part (`cua.getTab`, `cua.createBrowserTab`, `listTabs`) refuses with `The built-in browser is turned off in Settings`; links open in the system browser; the other Browser settings sections are hidden (only the switch stays). `computer_js` gets its own settings later, not now.
- **Link destinations.** Two dropdowns replace the switch `Open links in Clowdy`: `Web links` and `Local development links`, each `Clowdy browser` or `System browser`. Defaults keep today's behaviour: web links go to the system browser, local ones to Clowdy. A local link is a loopback address (`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`). They apply to links clicked in the app window and to a server opened from outside the browser panel; the servers card inside the panel keeps loading into the panel. The preference stays in the window (as `browserPreference` is) and is pushed to the main process.
- **Downloads.** Two rows: `Location` (the folder, default the system Downloads folder, `Change` opens a folder picker) and a switch `Ask where to save downloads` (default off, as in ChatGPT and Chrome). Off: the file goes into the folder under its own name (a free name when taken) and a toast says `Downloaded <name>` with `Show in folder`. On: the save dialog, as now. The agent's downloads are unchanged.
- **Clear browsing data.** A row `Clear browsing data` with a button opens a dialog with `Cookies and site data` and `Cached images and files` (both on) and `Cancel` / `Delete data`. There is no time range, Electron cannot clear by period, and the dialog says it clears everything. No history, download list or autofill exist, so none are offered.
- **Page menu.** A `…` button after Servers in the address bar toolbar opens: `Zoom` (− 100% + and a reset), `Find in page`, `Print`, `Clear browsing data…`, `Browser settings` (opens Settings → Browser). Zoom is remembered per site (Chromium's host zoom). Cmd/Ctrl +, −, 0 over the browser panel zoom the page, not the window.
- **Device size.** A button in the address bar toolbar, left of Servers, shows the width the page has now (`Responsive` until one is chosen). It opens a list like Reforma's width picker: at the top two inputs, width and height (`W × H`), then `Responsive`, then devices in groups (phones, tablets, laptops and desktops) each with its size, and a rotate button that swaps width and height. A phone or tablet also gets touch, a mobile user agent and its pixel ratio; a custom size changes the viewport only. It belongs to the tab. The page is drawn at its size, centered in the panel and scaled down to fit when it is larger. The agent controls the same state: the `browser` tool gets a `viewport` action (`width`, `height`, optional `mobile`; or `reset`), its screenshots and clicks follow the emulated size, and the toolbar shows what it set.
- **Not building:** a site permissions list, WebMCP and site tools, passwords and autofill, extensions, device toolbar, history page, CAPTCHA, CDP developer mode, annotation screenshots (Clowdy has no page annotation; a feature of its own if wanted).
- UI text: a phrase or one sentence has no period; two sentences or more keep theirs. Menus and rows use the shared `@clowdy/components` (`List`, `SettingsLayout`, `Select`, `Switch`, `Dialog`), never hand-built rows.

## Stage 1 — Turn the built-in browser off

**Owns:** `packages/protocol/src/browserSettings.ts`, the daemon (`db/appSettings.ts`, `http/routes.ts`, `runs/tools.ts`, `runs/browser-tools.ts`, `browser/*`), `apps/desktop/src/renderer/daemon/*` (transport methods for the setting), a store for the setting in `renderer/stores/`, the side panel (`features/sidePanel/*`, `stores/UiStore.ts` tab list), every place that opens the browser, the top card of `BrowserSettings.tsx`.
**Contract:** `BrowserSettings { siteAccess, enabled, revision }`; `POST /v1/browser-settings` takes `{ siteAccess?, enabled?, revision }` with at least one of the two. `GET` rotates `revision`, so the renderer has one reader (a store), and the settings page uses it.

- [x] Complete — `655999d48` daemon and protocol, `8154a0739` renderer (merged in `bca24fd03`); review fixes `6c96cf067`, `07702e4be`, `f4585db6c`.

## Stage 2 — Link destinations

**Owns:** `BrowserLinks.tsx`, `browserPreference.ts`, a new `BrowserLinksSettings.tsx`, the main process link routing (`main/index.ts`: `internalLinks`, `lockNavigation` callback; `browserLinkPreference` IPC), `serverActions.ts` `openServer`, `SummaryServers.tsx` where it opens a server.
**Contract:** the bridge's `setOpenLinksInternally(enabled)` becomes `setLinkDestinations({ web: 'clowdy' | 'system', local: 'clowdy' | 'system' })`.

- [x] Complete — `bd5034d90` two dropdowns, routing by address in the main process, the old switch's answer carried over; a server opened from outside the panel follows the local choice (through the window's own `open`, which the main process routes).

## Stage 3 — Downloads

**Owns:** `main/browser/browserPermissions.ts` (`will-download`), a new `main/browser/browserDownloads.ts`, a new `BrowserDownloadsSettings.tsx`, the bridge, preload and IPC channel for `setDownloads({ askWhere, directory | null })` and a folder picker.

- [x] Complete — `bad8f973c` the Downloads section, saving without asking, the toast with Show in folder; the folder picker is the existing `chooseDirectories`.

## Stage 4 — Clear browsing data

**Owns:** a new `main/browser/browserData.ts` (`session.clearData` on the browser session; imported cookies live in that session, and `browserSessionStore` keeps only tabs, which stay), a new `ClearBrowsingDataDialog.tsx` and a row in settings, the bridge, preload and IPC channel `clearBrowsingData({ cookies, cache })`.

- [x] Complete — `c266a977e` the Clear browsing data row and dialog, `session.clearData` on the browser session.

## Stage 5 — Page menu

**Owns:** `BrowserTab.tsx` (toolbar), a new `BrowserMenu.tsx` and a find bar component, `src/shared/browser.ts` (`BrowserCommand`, `BrowserTabState`), `main/browser/browserCommands.ts`, `main/browser/browser.ts` (zoom, find, print). It does not touch the bridge or preload (commands and state carry everything). The `Clear browsing data…` item is wired by the integrator once Stage 4's dialog exists.

- [x] Complete — `9d8205151`, `5f9e9ca89`, `16f9bbd34`, `daa45396f` (merged with the dialog wired); the native check (`scripts/check-browser-native.ts`) passes on the merged tree.

## Stage 6 — Device size

**Needs:** Stage 5 and Stage 1 merged (same files: `BrowserTab.tsx`, `src/shared/browser.ts`, `main/browser/browser.ts`, `browserCommands.ts`, the daemon's browser tool).
**Owns:** a new `BrowserViewport.tsx` (button and list) and its device list (`src/shared/browserDevices.ts`), the toolbar slot left of Servers, `BrowserCommand` `viewport` and `BrowserTabState.viewport`, emulation and layout of the native view in `main/browser/browser.ts`, the agent's `viewport` action (`browserAgent.ts`, the daemon's `browser-tools.ts` schema and description).
**Contract:** `viewport: { width, height, mobile } | null` per tab (`null` is Responsive); one mechanism applies it for the person and the agent.

- [x] Complete — `83f151e17` the device list, the `viewport` command and the emulation of the tab's page (CDP `Emulation` on a debugger session the tab keeps, handed over to and back from the agent's lease), `faffaf8b9` the agent's `viewport` action and `tab.setViewport`/`resetViewport`/`getViewport`, `cbe326535` the toolbar button and picker, `7cba828d3` the agent's checks in the native check, `cca86dd98` docs, `a1cf1f562` the size is kept when the page refuses the agent's close. Device-size contract in `BrowserViewport` (`width`, `height`, `mobile`, `deviceScaleFactor`, `device?`); the plan's `{ width, height, mobile }` grew the ratio and the device id.

## Out of scope

Everything under "Not building".
