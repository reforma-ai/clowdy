# App-owned overlay

## Summary

A normal window cannot occupy the menu-bar band. A borderless, non-activating panel at `status` level or higher can, and Electron 45.2.1 reported the same split. The probes showed the window in the window list and in `getBounds`. They did not sample pixels, accept a click, open a fullscreen space, or attach a second display.

## AppKit

The probe created an `NSPanel` with `.borderless` and `.nonactivatingPanel`, mouse events ignored, no shadow, orange, 120 by 33 points at x=804. That x is the centered 120-point span from 804 to 924, which sits inside the 771–956 housing gap, so the windows did not cover menu titles. Collection behavior included `canJoinAllSpaces`, `fullScreenAuxiliary`, `stationary`, and `ignoresCycle`. Each window was on screen for a fraction of a second.

The first run also set `isFloatingPanel`. Every requested level came back as 3 (`NSFloatingWindowLevel`), and the frame was pushed down to y=1051, entirely under the menu bar. That run is the control: a floating panel does not stay in the band.

The second run set the level and did not set `isFloatingPanel`:

| Request | Level after | Frame | Window-server bounds (top-left) | Occlusion visible | Key or main | Frontmost app changed |
| --- | --- | --- | --- | --- | --- | --- |
| Status bar, in the band | 25 | y=1084, 120×33, as requested | layer 25, x=804 y=0, 120×33 | yes | no | no |
| Pop-up menu, in the band | 101 | unchanged | layer 101, y=0 | yes | no | no |
| Screen saver, in the band | 1000 | unchanged | layer 1000, y=0 | yes | no | no |
| Floating, just under the menu bar | 3 | y=1048, 120×36, as requested | layer 3, y=33, 120×36 | yes | no | no |

`CGWindowListCopyWindowInfo` with on-screen windows only listed each panel. AppKit's occlusion state included `.visible`. The frontmost application's bundle id was the same before and after. `AXIsProcessTrusted()` was true for the probe process. An accessibility title was set and never read back. VoiceOver was not turned on.

So a public panel can be given the band's rectangle, at a level the window server keeps, without becoming key and without changing the frontmost app. That is not proof the orange pixels were what a person saw. The obsolete `CGDisplayCreateImage` was not used, and ScreenCaptureKit was not started, because that is a screen recording.

`isFloatingPanel` is a trap for this job. It forces the floating level, and the floating level loses the band.

## Electron 45.2.1

The running app is the repo's Electron binary (`com.github.Electron`). Launching that binary for the probe exited before `ready`. The placement runs used a temporary copy with bundle id `com.clowdy.research.notchprobe`, ad-hoc signed, and a private `userData` directory. Reported versions: Electron 45.2.1, Chrome 156.0.8078.75. One process that tried every case in a loop exited after the first window (`will-quit`, exit 0) and is not the evidence. Each case below is its own process, and each log reaches `done`.

The window was frameless, not focusable, mouse events ignored, 120×33 unless noted, centered at x=804. `setAlwaysOnTop` ran before `showInactive` when a level was set. `setVisibleOnAllWorkspaces` was not called.

| Case | Type | Level | y requested | y before show | y after show and `setBounds` | Focused |
| --- | --- | --- | --- | --- | --- | --- |
| Normal | default | none | 0 | 0 | 33 | no |
| Screen saver | default | `screen-saver` | 0 | 0 | 0 | no |
| Screen saver | `panel` | `screen-saver` | 0 | 0 | 0 | no |
| Pop-up menu | `panel` | `pop-up-menu` | 0 | 0 | 0 | no |
| Status | `panel` | `status` | 0 | 0 | 0 | no |
| Under the menu bar | `panel` | `floating` | 33 | 33 | 33 | no |

All six reported `visible: true`. The normal window is the documented case. Electron's 45.2.1 `browser-window` doc says a y smaller than the menu-bar ("Tray") height is placed flush under it, and `getBounds` then returns at least that height. The example uses a normal window. The current `NativeWindowMac::SetBounds` flips coordinates and calls `setFrame`; it does not itself clamp y. The clamp showed up at show time for the normal window only. Levels `status`, `pop-up-menu`, and `screen-saver` kept y=0.

`type: 'panel'` in the 45.2.1 base-window options adds `NSWindowStyleMaskNonactivatingPanel` and puts the window on all spaces, so it can float over fullscreen apps. That sentence is the documentation. This pass did not open a fullscreen app, so the spaces and fullscreen claims are unchecked. `focusable: false` held: `isFocused()` was false. A panel that must accept a click was not built. Electron's own note on `setFocusable(false)` says it does not remove focus from a window that already has it. None of these windows were given focus first.

`setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })` is the other fullscreen lever. The same doc says calling it can flip the process between UI-element and foreground, which hides the windows and the Dock for a moment, unless `skipTransformProcessType` is set. That call was left out of the runs that completed.

Electron's `setAlwaysOnTop` doc says Apple discourages levels higher than 1 above `screen-saver`. The Apple page itself was not re-read. `status` was enough to keep y=0 in the Electron run and to stay in the band in the AppKit run. `screen-saver` also worked. It is a louder level than this needs.

## Other people's overlays

These are app-owned windows that imitate an island. They are not the system feature.

[boring.notch](https://github.com/TheBoredTeam/boring.notch) `NotchSpaceManager.swift` (raw file, read 2026-12-01) creates a `CGSSpace` at level `2147483647`. `BoringNotchSkyLightWindow.swift` is an `NSPanel` at `.mainMenu + 3` and `dlopen`s `/System/Library/PrivateFrameworks/SkyLight.framework/.../SkyLight` to call `SLSRemoveWindowsFromSpaces`. That is private API. It is how some of those apps stay up over the lock screen and over other spaces. It is also how they break on an OS update and how they stay out of the Mac App Store. Not a path here.

[DynamicNotchKit](https://github.com/MrKai77/DynamicNotchKit) documents a SwiftUI view inside an `NSPanel`, including a floating style on Macs without a housing. Commit `f630437`, from the April 2025 configurability work, sets that panel's level to `.screenSaver` with `.borderless` and `.nonactivatingPanel`, and `canJoinAllSpaces`. The current tree was not audited for private calls. The public-panel shape matches what the probe measured. The library does not add a system API.

Commercial "Dynamic Island for Mac" apps were not installed.

## Focus, fullscreen, displays, accessibility

Focus. The non-activating panel with mouse events ignored did not take key status and did not change the frontmost app. That is the right default for a glanceable pill. The moment the pill has a button, mouse events have to hit that button and miss the menu bar everywhere else. `setIgnoreMouseEvents(true, { forward: true })` is the Electron tool for a click-through window with a live region. It was not tested with a region. A panel that becomes key can take the keyboard without activating the app; that path was not tested either. If it fails, the overlay steals the editor the user is typing in.

Fullscreen. Not opened. System fullscreen already keeps window content out of the housing. A window with `fullScreenAuxiliary` is how a public panel asks to be visible above a fullscreen space. The flag was set in the AppKit probe and then never given a fullscreen space to join. Electron's `panel` type claims the same thing in its docs and was not given a fullscreen space either. An auto-hidden menu bar, which reveals itself when the pointer hits the top edge and will cover or fight a pill, was not turned on.

Displays. One built-in screen, and `screensHaveSeparateSpaces` was true. An external display has no housing. Apple's support article puts system Live Activities in the menu bar on external displays. An overlay copied to the top center of every display would sit on empty menu bar. The probe could not show that, because nothing else was plugged in. Geometry has to be read per screen, and the overlay belongs on a screen whose safe-area top is non-zero.

Accessibility. The probe process was accessibility-trusted. That only means the check returned true. The overlay's accessibility title was not queried, and VoiceOver was not run. A transparent always-on-top window is easy to leave out of the accessibility tree, or to leave in it as an unlabeled region over the menu bar. Electron on this machine reported light appearance, high contrast off, inverted colors off, reduced transparency off, differentiate-without-color off, and `prefersReducedMotion` false, with rich animation allowed. Those are one-shot reads of `nativeTheme` and `systemPreferences.getAnimationSettings()`. An overlay would have to follow `nativeTheme`'s `updated` event. The HIG for menu-bar extras and for Live Activities is the accessibility bar a system surface already clears. An app window has to clear it on purpose.

Input that was deliberately not tried: a click, a keyboard shortcut, a drag, and a window wider than the gap. A wider window at `screen-saver` level would cover menus. That is the failure mode, and it was not demonstrated by covering the user's menus.

## Sources

- `/tmp/clo-434-notch-probe` AppKit probe, second run, and the Electron case files `cases/*.json`, 2026-12-01
- Electron 45.2.1 docs, tag `v45.2.1`: [base-window options](https://github.com/electron/electron/blob/v45.2.1/docs/api/structures/base-window-options.md) (`type: 'panel'`), [browser-window](https://github.com/electron/electron/blob/v45.2.1/docs/api/browser-window.md) (`setBounds` menu-bar note, `setAlwaysOnTop`, `setVisibleOnAllWorkspaces`, `setIgnoreMouseEvents`, `setFocusable`)
- `NativeWindowMac::SetBounds` as fetched from current `native_window_mac.mm` on 2026-12-01. The 45.2.1 tree was not diffed against that function
- [boring.notch NotchSpaceManager.swift](https://github.com/TheBoredTeam/boring.notch/blob/main/boringNotch/managers/NotchSpaceManager.swift) and [BoringNotchSkyLightWindow.swift](https://github.com/TheBoredTeam/boring.notch/blob/main/boringNotch/components/Notch/BoringNotchSkyLightWindow.swift), raw files read 2026-12-01
- [DynamicNotchKit](https://github.com/MrKai77/DynamicNotchKit) and commit `f630437` (2025-04-20)
- [Electron PR 34388](https://github.com/electron/electron/pull/34388), panel windows, merged 2022-06-14

## Open questions

- Pixels. Bounds and occlusion say the window is in the band and not fully covered. A ScreenCaptureKit sample of the gap, or a person looking at it, was not done
- `status` versus `pop-up-menu` versus `screen-saver` once another app is fullscreen, once the menu bar auto-hides, and once the pointer is at the top edge
- Hit testing a button inside an otherwise click-through window
- Whether `type: 'panel'` plus `setVisibleOnAllWorkspaces` hides the Dock of the real app. The completed runs did not call it. The doc says the process-type change hides windows and the Dock briefly
- Mission Control. `hiddenInMissionControl: true` was set and Mission Control was not opened

## Assumptions and limits

- The orange windows were small, short, and inside the gap. They were still real windows on the user's screen
- The first AppKit run and the all-in-one Electron process are discarded as setup failures, except as the floating-level control
- Private APIs were read in other projects and not called
