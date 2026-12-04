# Shared control in the embedded browser

Snapshot: 2026-12-04. Electron 45.2.1 (repo binary), macOS (Darwin 25.4, Retina display, 120 Hz), source at branch `kachurun/embedded-browser` (HEAD `74a32d724`). Goal: user and agent act in one page at once, nothing is torn down, the agent has a visible cursor, and handoff is an explicit agent request (login, captcha), as the owner saw in Codex (`codex-reference.md`).

## Summary

- User input does not need to revoke control. Today's teardown exists only because a CDP acknowledgement does not prove the page handled input. With shared control the dispatch is made atomic and idempotent instead, and a user click becomes a signal ("user is active"), not a lease loss. Probes show CDP and real input coexist: both are trusted events in the page, interleaved events are delivered in order, and the only corruption is that an agent click can lose its `click` event when a user press lands between the agent's press and release. Sending press and release back to back closes that window to well under 1 ms.
- Keep `debugger` attached for the whole lease. It cost nothing measurable, DevTools can be opened and attached beside it, and per-dispatch attach/detach would drop any viewport override. The existing `before-mouse-event` guard cannot tell synthetic from real input (the hook fires for both), so it stays only as the `#sendingInput` flag that marks the agent's own events.
- Cursor: recommend an in-page overlay injected through `Page.addScriptToEvaluateOnNewDocument` with `worldName` (isolated world), a closed shadow root and `popover="manual"`. It survives navigation, animates on the compositor, is hidden from screenshots with one visibility toggle, and must be re-promoted after the page opens a modal dialog. Fallback if page detectability matters more: a transparent child `BrowserWindow` like the Ask overlay (not a `WebContentsView`, which has no click-through API).
- Handoff is a lease state, not a teardown: `handed_off` and `paused` keep the page alive and only stop agent actions.
- Events worth surfacing to the agent: JS dialogs and beforeunload (they block the page main thread, so they must be answered), popups (denied today, silently), downloads, file chooser, console errors and uncaught exceptions, failed requests. All probed and working. Viewport emulation works but dies on detach and interacts with zoom and pane resize.

## Probe method (what was run)

All Electron probes ran the repo's Electron binary with a temporary `--user-data-dir`, scripts in `/tmp/probe-scripts-sc`, no fixture files (two in-memory HTTP servers on `localhost:18731` and `127.0.0.1:18732`, which gives a cross-site iframe), `app.setActivationPolicy('accessory')`, and the temp dirs were removed afterwards. Important deviation from "hidden window": a `show: false` window reports `visibilityState: hidden`, and in that state `Input.dispatchMouseEvent` was acknowledged but the page received no pointer or mouse event and `requestAnimationFrame` did not run (0 frames). So the probes use a window with `showInactive()`, `setOpacity(0)`, `setIgnoreMouseEvents(true)`, `focusable: false` at `x: -3000`, which reports `visible`, ticks at 120 Hz and is invisible and non-interactive for the user. The user's running app was not touched. Windows was not tested. Real OS-level user input was not produced (no cursor movement or screen clicks); `webContents.sendInputEvent` stands in for the user.

## Findings

### 1. Today's guard, what disappears and what stays

Read: `apps/desktop/src/main/browser.ts` (`#takeoverContents` L479, `#dispatchInput` L490, `revokeControl` L544, `releaseControl` L559, `controlAction` L576, `execute` L785, the `before-input-event` and `before-mouse-event` handlers L308 and L364, `contents.once('destroyed')` L186), `apps/daemon/src/browser/broker.ts` (`#revoke`, `takeover`, `reply`), `BrowserTab.tsx` L124 to L140 ("Taking over closes the page").

How it works today: any real key, mouse down, mouse up or wheel on a leased tab (`#sendingInput` false) calls `revokeControl`, which closes the `WebContents` and makes the pane create an `interrupted` replacement tab. A failed or interrupted dispatch does the same. Toolbar navigation, close and `takeover` on a leased tab all revoke first. The broker side: `takeover(connection, leaseId)` revokes the whole lease and `#revoke` rejects the pending action and sends `revoke`; `reply` ignores a reply whose `actionId` is not the pending one.

Hazards under "user input never revokes":

| Hazard | Today | Shared control |
| --- | --- | --- |
| User click mid-dispatch corrupts the agent action | Page destroyed | Remains, small. Probed: agent press at A, user click at B, agent release at A gave page events `down A, down B, up B, click B, up A` (the agent click at A is lost, the user click is intact). With press and release pipelined and a user click in flight, both clicks completed (`click A`, `click B`). Press/release ack gap was 0 to 1 ms. Fix: send press and release in one tick, verify by effect, not by ack |
| Late mouseup after Stop | Page destroyed, so cannot reach the user's page | Remains for the agent's own release. Probed: an orphan CDP press followed by a user click gives `down A, down B, up B, click B`, and the late CDP release afterwards produces a stray `up A` with no `click` (a drag-like leftover). Fix: always send the release in a `finally` (the pair is already ~0.4 ms), never leave a press open, and drop queued actions after Stop |
| Stale result after handoff | The broker already rejects a reply with a wrong or missing pending `actionId`, and `#revoke` clears `pending`. The relay-delivery gap in `direct-control.md` is separate and unchanged | Remains. A paused or handed-off lease must not complete the pending action as success: the main process finishes the atomic step, then reports `interrupted` with the observed URL and the broker returns an explicit "paused by user" error, never a stale snapshot |
| In-flight dispatch while the user navigates away | Page destroyed | Remains but harmless: probed, a press during a navigation returned ok and a late release into the new document produced no error and no event. The result must carry the URL after the action and the agent must re-read the page, which `inspect` and AX snapshots already do |
| Renderer crash, daemon disconnect, run end | Revoke | Unchanged. Still revoke and close (nothing is shared when the agent is gone), but without `interrupted` loss when the user merely touched the page |
| Toolbar navigation by the user | Revoke then destroy | Becomes allowed. The agent learns through a navigation event |

Minimal fences:

- Stop (soft pause): main process sets `lease.paused = true` synchronously, which `check()` in `controlAction` already reads between steps; the in-flight press/release pair runs to completion (about 1 ms); the action returns an `interrupted` result; the broker keeps the lease (state `paused`) but refuses new actions. The pane shows "Paused" and a Resume control. This needs no page teardown.
- "Agent hands off then ends its turn": `request_handoff(reason)` is an action in the action queue, so it is serialised after the last dispatch. After it, the lease moves to `handed_off`. Ending the turn must not close the page (unlike unmarked Codex tabs); the broker keeps the tab associated with the chat but not the run. Any later `reply` carries an `actionId` that no longer matches a pending action and is dropped, which the existing code already does.

Both fences use a per-lease epoch so a result written before the pause is discarded. Probing was done on atomic input only; the epoch itself is design, not run.

### 2. Coexistence of CDP and user input

Ran (p1, visible-invisible window, `Page`/`Input` domains):

- Debugger attach cost: `requestAnimationFrame` frames in 1.5 s were 180 detached, 180 attached, 181 attached with `Page`, `Runtime`, `Log`, `Network`, `DOM` enabled, on a trivial page. This says nothing about heavy pages or large network traffic (not measured); `Network.enable` on real sites is the likely cost and should be enabled only when failed requests are wanted, or replaced by `session.webRequest.onErrorOccurred`, which needs no debugger (see item 5).
- DevTools: `debugger.attach('1.3')` succeeded with DevTools open, and `openDevTools` succeeded while the debugger was attached; `Runtime.evaluate` still worked. The check `debug.isAttached()` in `#dispatchInput` only sees Electron's own debugger object, so "Browser input is unavailable while DevTools is attached" never fires for DevTools; it fires only if some other in-process code attached.
- Per dispatch versus permanent: per dispatch re-attaches each time (fast, but the viewport override is lost on detach, probed in item 5), and Electron's `debugger` has one attached state per `WebContents`, so overlapping actions would race attach/detach. Permanent attach for the lease is simpler. Detach at lease end (`revoke`/`closeRun`) and on `destroyed`.
- OS focus and the real mouse: with the accessory-policy probe app, the frontmost app (`lsappinfo front`) was unchanged after CDP input, `screen.getCursorScreenPoint()` was unchanged, and no window became focused. The page did get `focus` events and `document.hasFocus()` became true after a CDP click, so page-level focus is set while OS focus is not. Not tested on Windows, and not tested with a visible, focused Clowdy window (where the page focus may move away from the address field or the chat composer: this should be probed in the live app).
- Interleaving: CDP and `sendInputEvent` events are both `isTrusted: true`. Page-visible order was preserved in every combination tried (item 1 table). Keyboard: agent `keyDown x`, user `u` typed, agent `keyUp x`, `insertText('Z')` produced the value `xuZ`: no event was lost, but text from both lands at the same caret, so the agent should not type while the user is active in the same field (see the "user is active" signal below).
- Synthetic versus real: `before-mouse-event` and `before-input-event` fired for CDP `Input.dispatch*` (mouseDown/mouseUp) and for `sendInputEvent` alike, with identical fields. There is no field marking origin, and the page sees both as trusted. The only discriminator is the `#sendingInput` flag that brackets `sendCommand`. That works because Electron emits the hook synchronously inside the call. The existing guard is still needed, but as a classifier: input while the flag is false is the user's. Use it for the "user active" signal, not for revoking. This also means a user event that arrives between two awaited commands would not be mis-attributed, but one that lands inside the synchronous `sendCommand` window would be (not seen, not probed under load).

User-active signal (design): record `lastUserInputAt` in the guards, expose it to the broker, let the agent tool result include `userActiveMs` and make the cursor fade while the user acts. Agent actions may wait up to a few hundred ms for the user to be idle before a click, never longer.

### 3. Agent cursor

Prototype run: p2 and p2b. In-page overlay: custom element appended to `documentElement` (added when it exists, otherwise via a `MutationObserver`; appending to `document` at document start made the overlay itself the root element and broke the page), `popover="manual"` + `showPopover()` for the top layer, closed shadow root with a 20 px square, `pointer-events: none`, moved with the Web Animations API (`transform`).

| Check | Result |
| --- | --- |
| Injection | `Page.addScriptToEvaluateOnNewDocument` with `worldName: 'clowdy-agent'` created an isolated context (`Runtime.executionContextCreated` name `clowdy-agent`); the script ran in the top frame |
| Page can see it | Page saw one `clowdy-cursor` element and `:popover-open` count 1; page could not see `window` globals from the isolated world and got `null` for `shadowRoot` (closed). So the node count and one custom element are detectable. A random tag name per session reduces fingerprinting, but cannot hide the node |
| Survives navigation | Yes: same-origin and cross-origin navigations created a new host each time (script runs on every new document). Cursor position must be re-sent after navigation (`Page.frameNavigated`) |
| Iframes | The script did not run in a cross-origin iframe (different `osProcessId`, out-of-process); only with `Target.setAutoAttach` would it attach a child target. Not needed: the cursor lives in the top frame, uses top-frame viewport coordinates (the same ones CDP input uses), and visually covers iframes |
| In `capturePage` | Yes, the cursor pixel was in `contents.capturePage()` and in `Page.captureScreenshot` (green pixel at the cursor point) |
| Hiding for screenshots | Toggling `visibility` on the host removed it from `capturePage` (pixel went white after 100 ms wait; an immediate read still showed it, so wait one frame). Round trip is negligible (`executeJavaScript` about 0.14 ms). `capturePage` took about 4 ms, `Page.captureScreenshot` about 28 ms |
| Smooth movement | A 160 ms animation finished in 165 to 175 ms; the page ran at 120 Hz (36 frames in 300 ms). Animation runs on the compositor with `will-change: transform`. Choose 120 to 250 ms scaled by distance, and move the cursor before dispatching the press |
| Top-layer issues | A page `dialog.showModal()` opened after the popover covered the cursor (pixel was the dialog's colour). `hidePopover()` plus `showPopover()` restored it above. So the cursor must re-promote after each agent action and on a `dialog` open (a `MutationObserver` or `beforetoggle` listener in the isolated world). Fullscreen elements: not run (a hidden window going fullscreen is risky); by the top-layer rule, fullscreen after our popover also covers it, and a page `requestFullscreen` is allowed to handle. Needs a live-app probe |
| CDP `Overlay` domain | `Overlay.highlightRect` with a magenta rect produced no pixels in either `capturePage` or `Page.captureScreenshot`. It draws a rect, not a cursor, and whether it paints on screen could not be verified in an invisible window. Not recommended |
| Sibling transparent `WebContentsView` | `page.capturePage()` did not include a sibling view above it (no leak), which is good for screenshots. But `View` and `WebContentsView` have no `setIgnoreMouseEvents` in `electron.d.ts` (checked: it exists on `BrowserWindow` only), so a full-size transparent view would swallow the user's clicks on macOS and Windows. A small view that follows the cursor would need `setBounds` at animation rate and would still catch a click where it is. Real click-through was not probed (it needs real OS input) |
| Transparent child `BrowserWindow` | Precedent: `0ac81990b` ("layer Ask over the embedded browser") added `apps/desktop/src/main/askOverlay.ts`: a fixed same-origin child window (`transparent`, `frame: false`, `hasShadow: false`, `focusable` by default, `showInactive`), bounds mirrored from the renderer (`zoomBounds`, sheet and minimise handling), because a native `WebContentsView` always paints above renderer DOM. Reusing it for a cursor needs `setIgnoreMouseEvents(true)` (a different config from Ask), position sync on window move, minimise, space change and zoom, and it is not in `capturePage` by construction. Cost: another native window per app window and the same sync code |

Recommendation: the in-page isolated-world overlay as the default. Reasons: pixel-exact in the page's coordinate system (zoom, DPR, scroll and emulation need no extra mapping), compositor-smooth, no OS window management, cleanup is one `removeHost()` call plus `Page.removeScriptToEvaluateOnNewDocument` at lease end, and the screenshot toggle is trivial. Accept: it is detectable by the page (a custom element and a popover in the top layer) and can be covered by a modal dialog until re-promoted. If detectability becomes a hard requirement, switch to the child-window overlay, with the cost above. Cleanup on lease end: remove the host (also on `handed_off` and `paused` states, or dim it), remove the injected script, and clear the stored position. Also hide it in the screenshot the model receives (it hides nothing the model needs), but leave it in the user-visible thumbnail. Decision for owner: should screenshots to the model show the cursor? Recommend hidden for the model and shown in the UI thumbnail, since the model gets coordinates from the AX snapshot.

### 4. States tied to the broker lease

Lease today (`apps/daemon/src/browser/broker.ts`): created by `open`, one `pending` action at a time, ended by `#revoke` (takeover, cancel, timeout, disconnect, run end). Proposed states (new `state` on `Lease`; the main process mirrors it on the tab):

| State | Trigger | Pane shows | Agent receives |
| --- | --- | --- | --- |
| `active` | `open`, or `resume` | Agent cursor, outline in the agent colour, Stop button. User input is allowed and marks "user active" | Normal results, plus `userActiveMs` when the user acted recently |
| `paused` | User presses Stop (soft) or the run is paused | Cursor dimmed, "Paused" and Resume or End control, page stays interactive | The pending action ends with "paused by the user"; new actions rejected until `resume`, which the user (not the agent) triggers. The agent is told to ask in chat |
| `handed_off` | Agent calls `request_handoff(reason: authentication or captcha or other)` | Cursor hidden, banner "Sign in to continue" with a Done button; page untouched | The tool returns "handed off" and the turn should end. On next turn the tool result says the user finished (or not), and the agent must re-read the page |
| `ended` | Run ends, cancel, timeout, daemon or window gone, user closes the tab, renderer crash | Cursor removed, tab remains a normal tab unless the page is dead (no teardown for a plain end; a crashed page uses today's `interrupted` placeholder) | Rejected actions with the reason; a late `reply` is dropped (existing `actionId` check) |

Current code ends `ended` with page destruction in every case. The change is to destroy only when the page cannot be left safely (crash, remote isolation breach, an interrupted dispatch whose release could not be sent).

### 5. Page events the agent should hear about

All probed with `webContents.debugger` attached and `Page`, `Runtime`, `Log`, `Network`, `DOM` enabled, page served over HTTP.

| Event | Smallest API | Verdict |
| --- | --- | --- |
| JS `alert` / `confirm` | `Page.javascriptDialogOpening` (type, message, url, `hasBrowserHandler`) then `Page.handleJavaScriptDialog({accept})`; `Page.javascriptDialogClosed` follows | Works: alert and confirm both raised the event and returned the chosen value to the page (`confirm` false). While an alert is open the page main thread is blocked: `executeJavaScript` and `Runtime.evaluate` hang (1 s timeout reached), `capturePage` still worked. So `inspect` and the AX snapshot will hang unless the dialog is answered first; the broker must race every action against a dialog event |
| `prompt()` | Same | Does not work in Electron: `prompt() is not supported` thrown to the page. Nothing to surface |
| `beforeunload` | Same event with `type: 'beforeunload'` | Works but conflicting: Electron's own `will-prevent-unload` fired and, with no `preventDefault`, cancelled the navigation immediately (`ERR_ABORTED`, `javascriptDialogClosed result:false`), so the agent saw open and close within one tick and `handleJavaScriptDialog` failed with "No dialog is showing". Today's handler in `browser.ts` (L360) opens a synchronous `showMessageBoxSync` Stay/Leave dialog on the main process; for a leased tab this would freeze the app. For controlled pages answer through the same code path as JS dialogs (Leave only when the agent's action asked for navigation) and report "navigation blocked by the page" to the agent. It also needs sticky user activation, which a CDP click provides |
| Popups and new windows | `contents.setWindowOpenHandler(details)` gives `url`, `disposition` (`foreground-tab`, `new-window`), `features`, `frameName` | Works for `target=_blank` clicks, `window.open` with and without a gesture. Today a leased tab returns `deny` with no notice (L437). Return `deny` and queue `{popup: url}` for the agent, or allow the new tab and give the agent its tab id; the second needs lease scoping for the new tab |
| Downloads | Session `will-download` (filename, mime, url, `setSavePath`, `done` with state) or `Page.downloadWillBegin` plus `Page.downloadProgress` | Both work (`completed`, 5 bytes). Today the `will-download` handler in `browser.ts` (L1116) shows a synchronous save dialog, which blocks for a leased tab; for agent-driven downloads save to a managed folder and report name, size and path. A user-confirmation policy is a product decision |
| File chooser | `Page.setInterceptFileChooserDialog({enabled:true})`, event `Page.fileChooserOpened` (`mode`, `backendNodeId`), then `DOM.setFileInputFiles({files, backendNodeId})` | Works: the page received `change` with `1:up.txt`. Without interception Electron shows a native file panel (not run here, invisible window), which cannot be driven by the agent |
| Console and errors | `Runtime.consoleAPICalled`, `Runtime.exceptionThrown` (also unhandled rejections), `Log.entryAdded` (network and security warnings) or Electron's `console-message` event (no debugger needed, delivers level and message text) | Works: `console.error`, `console.warn`, uncaught error and unhandled rejection were all delivered. Electron's `console-message` carries `level` and `message` for the same events and is enough for an agent summary; the CDP events add stack and argument previews. Avoid `Runtime.enable` only if page-detectability matters: the known `Error.stack` getter trick gave 0 hits before and after enabling in this Electron, so this was not detectable here |
| Failed requests | `session.webRequest.onErrorOccurred`, or `Network.loadingFailed`, or `Log.entryAdded` (`source: network`), plus `did-fail-load` for the main frame | Works: `ERR_EMPTY_RESPONSE` was reported by all three; a `404` is not a failure (only a `Log` entry and `Network.responseReceived`). CORS failures show in `Log` and `console-message`. Prefer `onErrorOccurred` (no debugger, keyed by `webContentsId`) and filter by the leased tab |
| Viewport override | `Emulation.setDeviceMetricsOverride({width,height,deviceScaleFactor,mobile})`, `Emulation.clearDeviceMetricsOverride` | Works with caveats. Override applies and persists across navigation, but it is lost on `debugger.detach()` (innerWidth returned to the pane size). The override ignores later pane resize (stays 390x844). `mobile: true` gave a 980 px layout width on a page with no viewport meta tag, so use `mobile: false` for exact widths. `capturePage` under the override returned 780x1688 (2x of the override's visible rect), so screenshot size and coordinate mapping change; use `Page.captureScreenshot` or recompute the scale. Electron's own `enableDeviceEmulation` worked without the debugger and also ended with `disableDeviceEmulation` |
| Device scale factor | Read `devicePixelRatio`; capture size is `view size x DPR` | DPR was 2 (Retina) and `capturePage` returned 1200x800 for a 600x400 view; with `setZoomFactor(1.5)` DPR became 3, so a page zoom changes both the screenshot size and the CSS-to-pixel mapping. Agents must use CSS pixels and the same viewport size in every action; screenshot coordinates must be divided by the DPR reported with the capture |

Which events the agent must hear (ordered): dialog opening (blocks everything), beforeunload blocked, file chooser opening, popup blocked or opened, download started, navigation started or finished (URL, title, load failure), page error, console error, failed request, and `userActive`. Console and request noise should be buffered and delivered only on the next action or `inspect`, like Codex `tab.dev.logs`, not pushed.

## Relevant files

- `apps/desktop/src/main/browser.ts`: `controlAction`, `#dispatchInput`, `#takeoverContents`, `revokeControl`, `releaseControl`, input guards (L308 to L380), `setWindowOpenHandler` (L437), `will-prevent-unload` (L380), `will-download` (L1116).
- `apps/desktop/src/main/browserControl.ts`: desktop-initiated connection to the daemon, forwards `action`, `revoke`, `released`.
- `apps/daemon/src/browser/broker.ts`: lease map, `takeover`, `#revoke`, `reply` with `actionId` fence.
- `apps/desktop/src/renderer/features/browser/BrowserTab.tsx`: the control banner and "Take over".
- `apps/desktop/src/main/askOverlay.ts` (commit `0ac81990b`): precedent for a transparent child `BrowserWindow` above the native browser view.
- Probes (temporary, removed): `/tmp/probe-scripts-sc/p1.js` to `p5.js`.

## Constraints

- A `show: false` window drops input and rendering; shared-control tests need a visible (even invisible-by-opacity) window.
- The viewport override is tied to the debugger attachment; per-dispatch attach would reset it.
- A JS dialog or a blocking `showMessageBoxSync` freezes both page and agent actions; it must be handled by the same code on every path.
- Cross-origin iframes are out-of-process; page-level injection reaches only the top frame without `Target.setAutoAttach`.
- The page can detect a DOM overlay (element and popover); it cannot detect the debugger through the `Error.stack` trick (tested).
- AGENTS rules apply: toast progress, shared list components, no periods in single-sentence UI text (relevant to the Paused and handoff banners).

## Sources

- Electron 45.2.1 type definitions in the repo (`node_modules/electron/electron.d.ts`, read 2026-12-04): `View` has no `setIgnoreMouseEvents`; `enableDeviceEmulation`; `debugger`.
- Chrome DevTools Protocol docs for `Page`, `Input`, `Emulation`, `Overlay`, `Log`, `Runtime`: names and params taken from memory and confirmed by the probes above; no web page was fetched in this run (not re-verified online).
- Repository files listed above and commit `0ac81990b` (read 2026-12-04).
- `codex-reference.md` (2026-12-04): Codex handoff reasons `authentication | captcha | user_requested | other`.

## Open questions

- Should a user click inside an agent-controlled tab ever pause the agent (for example when the click lands on the agent's target element), or only mark "user active"? The probes support both.
- Screenshots for the model: hide the cursor (recommended) or show it?
- Popups: allow as a new controlled tab, or deny and tell the agent?
- Downloads from agent actions: auto-save to a managed folder, or ask the user per download?
- Is page detectability of the cursor a hard constraint (then use the child-window overlay)?
- Real-user input with a visible, focused Clowdy window, Windows, fullscreen and top-layer ordering with fullscreen elements, and focus effects on the address field or composer were not run.
- Per-lease heavy domains (`Network.enable`) cost on large sites was not measured.

## Assumptions and limits

- The window was a 800x500 `showInactive()`, opacity 0, off-screen, mouse-ignoring window on macOS; behaviour in a normally visible, focused window may differ (focus, occlusion).
- `sendInputEvent` stands in for real user input; it fires the same `before-*` hooks and is trusted in the page, but real OS events may differ in timing and in IME and drag paths.
- The page was a synthetic local fixture; no real site, bot protection or CSP/Trusted Types page was tested for the cursor injection (a page CSP does not apply to isolated-world DOM creation in general, but this was not probed).
- Epoch fencing, the state table and the user-active signal are design proposals, not implemented or run.
- Inferred, not run: fullscreen top-layer behaviour, `Overlay` painting on a visible window, click-through of a transparent `WebContentsView`, behaviour of an unintercepted file chooser and unhandled `will-prevent-unload` dialogs in a visible window.
