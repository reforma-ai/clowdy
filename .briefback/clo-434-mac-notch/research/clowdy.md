# Clowdy

## Summary

Clowdy's activity UI is a chip in the window's title band. It is not in the menu bar, and there is no notch window. A housing overlay is possible as an app-owned panel, and it does not replace the menu-bar extra `CLO-433` describes. What the surface should say is still undecided, so this pass does not pick a layout or a trigger.

## What the app does now

The desktop app is Electron 45.2.1 (`apps/desktop/package.json`). `windowChrome` in `apps/desktop/src/main/security.ts` builds a normal macOS window: hidden title bar, traffic lights, vibrancy `under-window`, clear background. `openWindow` in `apps/desktop/src/main/index.ts` uses those options. Nothing in `apps/desktop/src` constructs a `Tray`, posts an Electron `Notification`, or sets a window level.

The activity chip is `ActivityStatus` (`apps/desktop/src/renderer/shell/ActivityStatus.tsx`), rendered from `TitleBand` next to the back and forward buttons. The title band is the 44-point strip at the top of the window. The chip shows a count of working agents and unread completions, and it returns nothing when there is no activity and the popover is closed. Its popover is an in-window menu of that activity. It exists only while a Clowdy window exists, and only inside that window. It is not on another display's menu bar, and it is not visible when the window is hidden or fullscreen somewhere else.

`CLO-433` ("Show agent activity in the system menu bar") is still to do. It asks for a setting that chooses the title-band chip or a macOS menu-bar icon, plus a Windows notification-area equivalent, keeping the same active and unread meaning and opening the related chat. Its reference is Electron's `Tray`. That is the configurable menu-bar indicator. It overlaps a notch pill in purpose, if the purpose is "glance at agent activity", and it does not overlap in mechanism. The tray is system-placed, on every menu bar, and the system may hide it. The pill would be positioned by Clowdy, only on a display with a housing, and only in the gap measured in [Geometry](geometry.md).

The dev process holds `requestSingleInstanceLock` (`apps/desktop/src/main/index.ts`). A second launch of that same app focuses the existing window. The probe did not launch Clowdy's main. It did launch the shared Electron binary first; that process exited before `ready`. Later runs used another bundle id. Nobody recorded whether the early launches activated the running Clowdy window.

## What an overlay would be, if someone asked for one

It would be a second native window, not a region of `TitleBand`. The main window's vibrancy and hidden title bar do not extend into the menu bar.

The geometry read has to be AppKit, because Electron's `Display` has no safe area. The window has to be created at `status` or above before it is shown. A normal window will be moved under the menu bar, which is what the normal Electron case did (y 0 became y 33). The horizontal span has to stay inside the auxiliary gap, which was 185 points here, or it covers menus. Growth downward is a separate rectangle and covers the frontmost app, including Clowdy's own title band when Clowdy is at the top of the screen.

The panel should stay non-activating and click-through except on its own controls. That combination was not clicked in the probe. It should be created only for a screen whose `safeAreaInsets.top` is non-zero, and torn down when that screen goes away. External displays and Macs without a housing would keep the title-band chip and, if `CLO-433` is built, the menu-bar extra.

None of that chooses the words in the pill. Active agents, unread completions, a single chat, a button that opens the window: all of those are product decisions, and the task says they are open. The chip's current rule (hide when idle) is the closest behavior in the app. Copying it into the housing would still need a decision, because a menu-bar-band window that appears and disappears will fight the menu bar's own show and hide.

Notifications do not remove the need for that decision. They are a one-shot banner at the upper right. They fit "an agent finished" better than "three agents are working". `Notification.isSupported()` was true. A banner was not shown.

macOS 27.3 Live Activities, if they ship as Apple's support article describes, would be a third surface again: system-drawn, in the menu bar on a machine like this one, and in a Dynamic Island only on hardware this Mac does not have. Building an Electron pill now does not put Clowdy on that system surface later. The later path is a widget extension. It was not prototyped, because the SDK refuses the API.

## Ranked next checks

These are checks, not a build order. The product choice is still open.

1. Decide the surface before writing a window. The menu-bar extra in `CLO-433` is the one that works on this Mac, on a Mac without a housing, and on an external display. A notch pill is a second, optional view of the same activity, and only on a notched built-in screen.
2. If a pill is still wanted, read `safeAreaInsets` and the auxiliary rectangles from AppKit. Do not infer the gap from `workArea` or from `NSStatusBar.thickness`. Keep the window inside the gap. Use a public non-activating panel at `status` level. Do not import the SkyLight or `CGSSpace` code those notch apps use.
3. Before calling that pill done, look at it. This pass did not. Then try an external display, a fullscreen space, the auto-hidden menu bar, a click that hits a button and a click that misses it, and VoiceOver. Also try a window at the normal level and confirm it stays under the menu bar, which is the failure already measured once.
4. Leave ActivityKit alone until the SDK on the build machine marks it available and the deployment OS is one Apple says can start a Mac Live Activity. Then it is a native extension, reviewed on its own, not a change to `BrowserWindow`.

## Sources

- `apps/desktop/package.json`, Electron 45.2.1
- `apps/desktop/src/main/security.ts`, `windowChrome`
- `apps/desktop/src/main/index.ts`, `openWindow`, `requestSingleInstanceLock`
- `apps/desktop/src/renderer/shell/TitleBand.tsx`, `ActivityStatus`
- `apps/desktop/src/renderer/shell/ActivityStatus.tsx`
- `CLO-433`, `CLO-434`
- [Geometry](geometry.md), [System surfaces](system-surfaces.md), [App-owned overlay](overlay.md)

## Open questions

- Whether the idle chip should have a menu-bar or housing presence at all. `CLO-433` asks for a setting. This research does not choose the default
- Windows. Out of scope here, and `CLO-433` already says not to assume the notification area
- How a pill would share one activity model with the chip so the two cannot disagree. Not designed

## Assumptions and limits

- No Clowdy source was edited. The running app was not rebuilt or restarted
- "No tray" means no `Tray` constructor under `apps/desktop/src`. A packaged binary was not searched with a strings scan
- The title-band behavior is from the component, not from clicking it in this pass
