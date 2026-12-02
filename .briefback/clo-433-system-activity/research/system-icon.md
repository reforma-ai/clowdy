# System icon

## Summary

Electron's `Tray` is the API for both platforms. On macOS it is a menu-bar status item. On Windows it is a notification-area icon. The class lives in the main process. It can show an icon, a tooltip, a macOS title string, and a native menu. It cannot show the current React menu unchanged.

The workable split is: keep computing activity in `ActivityStore`, and decide separately whether the icon's menu is that popover in a small window or a lossy native menu. Decide the lifetime before choosing where the code runs. Showing the icon while the window exists does not require the app to stay running after Close on Windows.

No default is chosen. No claim is made that Windows users do or do not use the notification area.

## Platform facts

Fetched 2026-12-01. The app depends on Electron 45.2.1. The pages are `/docs/latest`. The tray tutorial's fiddle is marked 45.5.0. Release 45.2.1 (31 October 2026) does not list Tray API changes. `guid` on macOS has been in Electron since 39.

[Tray](https://www.electronjs.org/docs/latest/api/tray). Main process. `new Tray(image, guid?)`.

- macOS: pass a template image. A filename ending in `Template`, with a matching `@2x`, is what macOS uses to invert and to pick the retina asset. 16×16 at 72 dpi and 32×32 at 144 dpi. `setTitle` draws text beside the icon and supports `monospaced` or `monospacedDigit` on macOS 10.15+. `setPressedImage` is macOS-only. `mouse-up` and `mouse-down` are not emitted once `setContextMenu` is set.
- Windows: prefer an `.ico`. `displayBalloon` and `removeBalloon` exist. `focus()` returns focus to the notification area after a custom UI is cancelled, which the docs describe as the accessibility hand-back.
- Both: `setToolTip`, `setContextMenu`, `popUpContextMenu`, `getBounds`, click, right-click, double-click. `guid` is a UUID. On Windows, for a signed executable whose signature has an organization, the GUID keeps the icon's position across path changes. For an unsigned executable the GUID is tied to the path, and changing the path breaks creation until a new GUID is used. Electron says to use `guid` with a signed binary. `package:win` in `apps/desktop/AGENTS.md` produces unpacked unsigned apps. A stable Windows identity is a signing problem, not only a string.
- The tray tutorial says `enabled` and `visibility` do not work on top-level tray menu items on macOS. Grouping spaces means submenus. The same page says the tray object handles the click when a context menu is set, and that an empty `window-all-closed` listener is how an app stays alive with no windows. Clowdy's listener quits except on macOS.

[Tray menu guide](https://www.electronjs.org/docs/latest/tutorial/tray), including the macOS extras area and the Windows notification area as the two locations.

Menu-bar room, from Apple's help, fetched the same day:

- Status menus are icons at the right of the menu bar. The person turns them on in System Settings > Menu Bar, drags them with Command held, and drags one out to remove it. Some apps appear under "Allow in the Menu Bar" and can be switched off. [What's in the menu bar](https://support.apple.com/guide/mac-help/whats-in-the-menu-bar-mchlp1446/mac), [Change Menu Bar settings](https://support.apple.com/guide/mac-help/change-menu-bar-settings-mchlad96d366/mac), [Customize the menu bar](https://support.apple.com/guide/mac-help/customize-the-menu-bar-mchl4af84660/mac).
- The whole bar can auto-hide: Always, On Desktop Only, In Full Screen Only, or Never. Full screen hides it until the pointer hits the top unless that setting is Never. [Use apps in full screen](https://support.apple.com/guide/mac-help/use-apps-in-full-screen-mchl9c21d2be/mac).
- Keyboard: Control-F8, or Fn-Control-F8, moves focus to the status menus, after the shortcut is enabled under Keyboard Shortcuts. Control-F2 moves focus to the application menu bar, which is a different target. Published 14 September 2026. [Mac keyboard shortcuts](https://support.apple.com/en-us/102650).
- Those pages do not say that macOS moves extra status items into an overflow. Whether an item that does not fit is clipped or dropped was not established. The screenshot of this Mac's bar is the local evidence that a long title has to compete.

Windows notification area, from Microsoft Learn, fetched the same day:

- The area is the historical system tray. It is for status, not for something the person must handle immediately, and the Windows 7 guidelines say it is not the place for quick command access. [Notifications and the Notification Area](https://learn.microsoft.com/en-us/windows/win32/shell/notification-area).
- The same document: an icon added on Windows 7 goes to the overflow by default. Only the user promotes it to the visible area. The system may preview it for under a minute. The user should be asked before a permanent icon is installed, and the shortcut menu should be able to remove it. Left click should show the content that fits the icon (status, or the window). Right click should open a shortcut menu. Place a popup near the click (`CalculatePopupWindowPosition` / `Shell_NotifyIconGetRect`). Icons should ship 16×16 and 32×32.
- That page describes the Windows 7 model. It was not re-checked on Windows 11 in this pass. Electron's `guid` note is the current-API statement that Windows still remembers a position per icon identity.
- Keyboard: Windows logo key + B sets focus in the notification area. [Predefined key combinations](https://learn.microsoft.com/en-us/windows/configuration/keyboard-filter/predefined-key-combinations) and the Keyboard Filter service, which names `WindowsB` as that focus. A 2010 Q&A reply says Win+B can land on the overflow button. That reply is not used here as the specification. What Microsoft's own table says is "set focus in the notification area."

Clowdy has no tray asset. `assets/icon-light.svg` and `icon-dark.svg` are the app mark. A menu-bar template is a different picture: monochrome, small, named so macOS treats it as a template.

## What the current menu needs that a native menu does not have

From [activity-menu.md](activity-menu.md):

- Two actions on one unread row: open the chat, or mark it seen and keep the menu open.
- A dot that is not the row's label, and a project icon in the section header.
- Indent for threads and sub-agents, including context rows that open and do not count.
- An unavailable row that is not a stale count.
- Keyboard order already tested for the chip, arrow keys, and the broom.

A native `Menu` can approximate this with one item per row, the state in the label (`Working`, `Unread`), and a submenu per space. Mark-seen becomes another item, and choosing it closes the menu unless the app opens the menu again. Top-level `enabled` and `visibility` are documented as ineffective on macOS tray menus. Rebuilding via `setContextMenu` on each change is the safe update path. The Linux note on the Tray page requires that call after a mutation. The page does not say macOS and Windows update a mutated menu in place. Not tried.

A `BrowserWindow` positioned with `tray.getBounds()` can mount `ActivityPopover` and keep the tests' behavior. Costs that are visible from the current shell:

- It is a second window. It must be destroyed when dismissed, or Windows quit changes. See [process-lifetime.md](process-lifetime.md).
- Focus has to move into the page or the arrow-key behavior does not run. On dismiss, `tray.focus()` is the documented Windows hand-back.
- Click-outside and Escape are free on a native menu and have to be built for a window.
- `getBounds` while the icon sits in the Windows overflow was not tested. Microsoft's own guidance is to place the popup from the click rectangle. Electron gives `bounds` on the click event as well as `getBounds()`.
- `setContextMenu` on macOS suppresses `mouse-up`. A custom window and a native context menu on the same icon need an explicit choice of which click opens which.

Icon states worth mirroring, because the pill already distinguishes them: working (pulse, or a green mark), unread only (different mark, no pulse), unavailable (a third mark, tooltip `Activity unavailable`), hidden when ready and both counts are 0. `setTitle` on macOS can hold a short count. The full `3 agents, 1 unread` string is what the tooltip can say. Putting that string in the menu bar is what the 17:26 screenshot argues against on this machine.

Dark and light: a macOS template follows the menu bar, not Settings > Appearance. Windows does not get that inversion from the Tray page. An `.ico` that reads on both taskbar colors, or a swap from `nativeTheme.shouldUseDarkColors`, is unfinished work. `shouldUseDarkColors` follows `themeSource` after the page has applied Appearance, so it is the app theme, not necessarily the taskbar.

## Ranked next steps

These are the order to resolve the work. They are not a chosen design.

1. Keep one activity model. The icon reads `ActivityStore` (`total`, `unreadTotal`, `status`, `spaces`, `open`, `markSeen`). It does not scan spaces and it does not reimplement unread. Thread completions stay out of the global count. Reconnect shows unavailable. `CLO-400` is in Review in this tree. Build against this menu, not against the older active-only one.
2. Settle the lifetime with the user before writing the icon. Three different products are easy to mix up. While a window exists, the renderer can send updates over IPC and the Close button stays as it is. After the macOS window is closed, the page is gone and the process is not, so the icon needs a client that outlives the page. After the Windows window is closed, the process quits unless `window-all-closed` changes. Electron documents that change. It is optional.
3. If the icon must be right with no page loaded, persist the placement where main can read it, and persist seen marks and drafts there too, or keep a hidden page. Theme's `localStorage` is the wrong store for that lifetime. If the icon only runs while the window's page is alive, the page can own the setting and tell main on load, the way theme calls `setThemeSource`.
4. Prefer the existing popover when the broom and the keyboard behavior are part of "preserve". Use a native menu only if a shorter interaction is accepted: one label per row, mark-seen as its own item, menu closes. Do not expect `MenuItem` to grow an end button.
5. Draw a template image and a short macOS title, and put the sentence in the tooltip. Ship a Windows `.ico` at 16 and 32. Treat `guid` as safe once the Windows binary is signed. Unsigned `package:win` builds do not get a path-independent identity.
6. On Windows, expect a new icon to start in the overflow, from the Win32 document above. Offer removal from the icon's menu, because that document asks for it. Do not describe this as people ignoring the tray. Check a real Windows 11 machine for where the icon appears, whether left click and Win+B reach it, and whether `getBounds` is usable from the overflow.
7. On a Mac, check the template against a light and a dark menu bar, Command-drag, Menu Bar settings, full screen, and Command-H. Confirm Control-F8 lands on the item after the shortcut is enabled. Compare the title length with the crowded bar in the 17:26 screenshot.
8. Leave Dock badges and Windows taskbar overlay icons out of this task. They do not open the activity menu, and the taskbar button is gone when the window is gone.

## Relevant files and modules

- No tray code exists. The insertion points are `apps/desktop/src/main/index.ts` after `app.whenReady`, `apps/desktop/src/shared/bridge.ts` for a channel, and `ActivityStore` as the payload source.
- `apps/desktop/src/renderer/shell/ActivityStatus.tsx` — the menu to reuse or to accept losing.
- `assets/icon-light.svg`, `assets/icon-dark.svg` — app marks, not status-item templates.
- `apps/desktop/AGENTS.md` — unsigned Windows unpack.

## Constraints

- Main process only. A renderer cannot construct `Tray`.
- One icon per process. Dev and packaged profiles are different processes if both run.
- Native menu and custom window compete for the macOS click once `setContextMenu` is set.
- Balloon notifications (`displayBalloon`) are a different feature from an activity menu. The task asks for the notification area as a place for the indicator, not for toasts.

## Sources

- <https://www.electronjs.org/docs/latest/api/tray> — 2026-12-01
- <https://www.electronjs.org/docs/latest/tutorial/tray> — 2026-12-01, fiddle labeled 45.5.0
- <https://releases.electronjs.org/release/v45.2.1> — 31 October 2026
- <https://www.electronjs.org/docs/latest/api/browser-window> — `backgroundThrottling`, 2026-12-01
- Apple menu bar and keyboard pages linked above, fetched 2026-12-01
- <https://learn.microsoft.com/en-us/windows/win32/shell/notification-area> — overflow default, fetched 2026-12-01
- <https://learn.microsoft.com/en-us/windows/configuration/keyboard-filter/predefined-key-combinations> — Win+B, fetched 2026-12-01

## Open questions

- macOS overflow or clipping when the bar is full. Not in the Apple pages that were read.
- Windows 11 still placing a new icon in the overflow, and the exact Settings path on a current build. The Win32 page is the Windows 7 statement. Not run.
- `getBounds` for an icon that lives in the overflow.
- Whether `setTitle` with a two-digit count plus a template mark is short enough on the photographed bar. Not measured.
- Interaction of `nativeTheme.themeSource` with a template image.

## Assumptions and limits

- No Tray was constructed. No menu bar item was added. No Windows session was used.
- The 17:26 screenshot is one bar on one Mac. It supports "do not paste the pill text into the menu bar" for this machine. It does not rank macOS users' habits.
