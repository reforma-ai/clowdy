# Process lifetime

## Summary

Clowdy's desktop shell keeps one real window. The activity view lives in that window's renderer. Hiding or covering the window leaves the page alive. Closing it destroys the page. macOS then keeps the process. Windows quits. The daemon and a remote tunnel do not follow the window: the daemon is a separate process, and the tunnel lasts until the app quits.

## How it works

`openWindow` in `apps/desktop/src/main/index.ts` is the only creator of the app window, besides the temporary boot window. It is called at startup, when macOS activates the app and no window exists, and when a second launch finds no window. `second-instance` focuses the existing window, restoring it if minimized. There is no New Window command. Settings is an overlay in the same page (`SettingsWindow.tsx`), not a `BrowserWindow`.

`window-all-closed`: on anything other than `darwin`, `app.quit()`. The comment states the exception: on macOS the app stays in the Dock. `activate` opens a window only after the first window has been allowed to open, so a launch `activate` does not create a second window while the first is still waiting for the daemon.

Closing a `BrowserWindow` destroys its `webContents`. The Windows theme listener is removed on `closed`. Nothing hides the window instead of closing it. A new window loads `app://clowdy/` from scratch, asks `getDaemon` again, and builds a new `RootStore`. `localStorage` for `app://clowdy` survives that, so seen marks and drafts come back. In-memory feed state does not. The new page takes a fresh snapshot.

The boot window (`bootWindow.ts`) is a frameless page with no script, shown while the first bundle downloads. It is closed from the main window's `ready-to-show`. The comment says that must not happen earlier, because on Windows closing the only window quits the app. A second long-lived window, including a hidden popover that is never destroyed, would keep `window-all-closed` from firing.

`before-quit` disposes the remote SSH service. An update relaunch skips `before-quit`, and the comment records that the remote service is still disposed there. `ensureDaemon` starts the daemon detached. `apps/desktop/src/main/daemon.ts` says it keeps running when the app quits. Quit does not call `stopDaemon`. The next launch attaches to `daemon.json` in the data directory.

`getDaemon` (`index.ts`): if the remote source is `tunnel`, the page gets the tunnel address. If a remote environment is selected and the tunnel is not up, the page gets no daemon, including not the local one. The local daemon keeps running either way. `daemonChanged` tells every window, and `reloadWindows` reloads them, which is how a switch of environment rebuilds activity against the other daemon. With no window, nothing is told. The tunnel itself stays up until quit, because dispose is on `before-quit`, not on `window-all-closed`.

Appearance is the existing pattern for a per-machine chrome choice. `apps/desktop/src/renderer/theme.ts` stores `clowdy:theme` in `localStorage` and calls `desktop.setThemeSource`, which sets `nativeTheme.themeSource` from the page. Until a page loads, main has only the default. Delegation and the branch prefix are daemon settings and travel with whichever daemon is connected. A placement choice is chrome for this install, in the same family as theme. It is not a property of a remote project. Theme's split is too late for an icon that must exist before the page, and it is useless while no page exists: main cannot read `localStorage`. Electron does not expose the page's `localStorage` to the main process. A file under `app.getPath('userData')`, written by the page and read by main, is the kind of store that works with no window. That file does not exist today.

`windowOptions` does not set `backgroundThrottling`. Electron's default is `true`. The BrowserWindow page (fetched 2026-12-01) says:

- Visibility tracks hidden and minimized windows on every platform.
- On macOS it also tracks occlusion: a window fully covered by another reports `hidden`.
- `show: false` still starts as `visible` until throttling rules apply.
- Disabling `backgroundThrottling` forces visibility to stay `visible` and keeps frames running.

`Screen.tsx` refuses to mark a completion seen unless `document.visibilityState === 'visible'` and `document.hasFocus()`. A minimized, hidden, or (on macOS) covered window therefore keeps the unread mark. That part is safe. What was not measured is whether Chromium still delivers the SSE stream on time once timers are throttled. `ActivityStore` itself does not pause on visibility.

The View menu role `togglefullscreen` is in `createAppMenu` (`menu.ts`). Apple's full-screen help (fetched 2026-12-01) says the menu bar is hidden until the pointer goes to the top, unless Menu Bar settings say Never. The in-window title band stays in the window. A status item lives on the system menu bar, so it hides with that bar. This was not tried in Clowdy. The app menu also has Hide (`role: 'hide'`), which hides the app and leaves the process and the window object.

Windows menu bar: `menu.ts` says the menu bar is hidden behind the custom title bar, so only shortcuts matter there. That is the application menu, not the notification area. There is no `Tray` import anywhere under `apps/desktop/src`.

Single-instance lock: a second process quits and the first comes forward. One tray per running app matches that. Two checkouts (`Clowdy` and `Clowdy Dev`) are two processes and would be two icons if both grew one.

## Relevant files and modules

- `apps/desktop/src/main/index.ts` — `openWindow`, `window-all-closed`, `activate`, `getDaemon`, `before-quit`
- `apps/desktop/src/main/security.ts` — `windowOptions`, `windowChrome`
- `apps/desktop/src/main/bootWindow.ts` — the only other window, and why it must not be the last one on Windows
- `apps/desktop/src/main/daemon.ts` — detached daemon
- `apps/desktop/src/main/remote/service.ts` — tunnel, `reloadWindows`, `daemonChanged`
- `apps/desktop/src/main/menu.ts` — fullscreen and Hide roles; Windows application menu hidden
- `apps/desktop/src/renderer/theme.ts` — `localStorage` plus IPC for native theme
- `apps/desktop/src/renderer/daemon/config.ts` — page data source: bridge, then `?daemon=`, then fixtures
- `apps/desktop/src/shared/bridge.ts` — IPC channel names

## Constraints

- An icon driven only by the renderer freezes or vanishes when the window closes, even on macOS where the process remains.
- Keeping the icon after close on Windows means not quitting on `window-all-closed`. Electron's tray guide documents an empty `window-all-closed` listener as the way to keep the process. That changes what the Close button does today.
- A popover `BrowserWindow` that is left allocated counts as a window. On Windows it can stop quit, or be destroyed with the app if it is the last window.
- Switching remote environments reloads every window. A main-process icon has to subscribe to the same source change or it will keep talking to the previous daemon.
- While the tunnel is down, `getDaemon` returns nothing. The indicator should be `unavailable`, matching a missing daemon, not the local daemon's activity.
- `nativeTheme.themeSource` follows the in-app Appearance setting once the page has set it. The macOS menu bar follows the system menu bar. Those can differ. A template image is the menu bar's mechanism. It is not the app theme.

## Sources

- Electron BrowserWindow, page visibility and `backgroundThrottling`, fetched 2026-12-01: <https://www.electronjs.org/docs/latest/api/browser-window>
- Electron tray guide, "Minimizing to tray", fetched 2026-12-01: <https://www.electronjs.org/docs/latest/tutorial/tray>
- Apple, full screen, fetched 2026-12-01: <https://support.apple.com/guide/mac-help/use-apps-in-full-screen-mchl9c21d2be/mac>
- Apple, menu bar auto-hide, fetched 2026-12-01: <https://support.apple.com/guide/mac-help/change-menu-bar-settings-mchlad96d366/mac>

## Open questions

- SSE delivery latency while the window is minimized, hidden with Command-H, or occluded on macOS. Not measured.
- Whether `nativeTheme.themeSource = 'dark'` changes a macOS template tray image. Not tested. The window material does follow it (`index.ts` updates the Windows caption symbols on `nativeTheme` `updated`).

## Assumptions and limits

- Lifetime is from the source and Electron's docs. No window was closed, hidden, or put full screen in the running app.
- Remote reconnect was read from `service.ts` and `getDaemon`. No tunnel was opened.
