# Geometry

## Summary

On this Mac the camera housing is a gap in the menu-bar band, and public `NSScreen` properties describe it while the menu bar is showing. Electron 45.2.1 does not expose those properties. The gap measured here is 185 points wide and 32 points tall, centered on the built-in display.

## What was measured

The machine is `hw.model` Mac14,6, Apple M2 Max, macOS 26.4.1 build 25E253. `system_profiler SPDisplaysDataType` listed one display: the internal Liquid Retina XDR, 3456×2234 pixels, reported as 1728×1117 at 120 Hz. No external display was connected. Xcode 26.6 and the Command Line Tools macOS SDK were present. The probe was a short AppKit program compiled with `swiftc` and run once; it did not change settings.

`NSScreen` for that display, in AppKit points, origin at the bottom left:

| | |
| --- | --- |
| Frame | x=0 y=0, 1728×1117 |
| Visible frame | x=58 y=0, 1670×1084 |
| Visible insets | top 33, left 58, bottom 0, right 0 |
| `safeAreaInsets` | top 32, left 0, bottom 0, right 0 |
| `auxiliaryTopLeftArea` | x=0 y=1085, 771×32 |
| `auxiliaryTopRightArea` | x=956 y=1085, 772×32 |
| `NSStatusBar.thickness` | 22 |
| Backing scale | 2 |
| `screensHaveSeparateSpaces` | true |

The left inset is the Dock. The top inset is the menu bar. The two auxiliary rectangles sit in the top 32 points and leave a hole between x=771 and x=956. That hole is 185 points wide. Its midpoint is 863.5; the screen midpoint is 864. The visible frame stops one point lower than the auxiliary rectangles (y=1084 rather than y=1085), so the menu bar is 33 points and the housing inset is 32.

`_HIHideMenuBar` read back as 0 and `AppleMenuBarVisibleInFullscreen` as 1. The menu bar was on screen during the probe, which is the 33-point inset. Those integers were not mapped onto the System Settings choices, and fullscreen was not opened.

At 2x the gap is 370 by 64 pixels. Another Mac, another scaled resolution, or a hidden menu bar can produce different numbers. The API is the source of the numbers; these are one reading.

## What the headers say

`NSScreen.h` in the macOS SDK declares `safeAreaInsets`, `auxiliaryTopLeftArea`, and `auxiliaryTopRightArea` as available on macOS 12. The comment on the auxiliary rectangles says they are the unobscured areas at the top, outside the safe area, and that they are empty when there is no extra unobscured area. Swift imports the auxiliary properties as optional. On this machine, with the menu bar visible, they were present rather than nil.

Apple's `safeAreaInsets` page (read 2026-12-01) says the insets are the distances at which content is not obscured, and that on some Macs they reflect the camera housing. A system fullscreen window is placed in the safe area for you. A custom fullscreen experience has to apply the insets itself. The auxiliary-area page says the rectangle is in global screen coordinates, lies outside the safe area, and is nil in Swift when the top is not obscured.

`NSPrefersDisplaySafeAreaCompatibilityMode` (macOS 12) is the other switch. If an app puts a window behind the housing, the system can shrink the active display area so the housing does not cover it. Setting the key to false means the app claims it handles that itself. The Electron 45.2.1 binary this repo runs in development sets that key to false in `node_modules/electron/dist/Electron.app/Contents/Info.plist`. Nothing under `apps/desktop` sets it. A packaged Clowdy build was not opened.

## What Electron can see

Electron 45.2.1 `screen.getPrimaryDisplay()` on this machine returned `bounds`, `workArea`, `scaleFactor` 2, `internal: true`, `id` 1, and the other ordinary display fields. The key list has no safe-area or auxiliary field. `workArea` matches the AppKit visible frame in top-left coordinates: x=58, y=33, 1670×1084. That tells you the menu bar and the Dock. It does not tell you where the housing is inside the menu bar.

`NSStatusBar.thickness` is not a substitute. It returned 22. The Human Interface Guidelines page for the menu bar says the menu bar's height is 24 points, which is the size to design a menu-bar symbol for. The housing inset on this display is 32 points, and the visible menu bar is 33. Those are different measurements.

The closed Electron issue [31478](https://github.com/electron/electron/issues/31478) asked for these properties. It was closed on 28 May 2025 with a pointer to [node-mac-notch](https://github.com/codebytere/node-mac-notch), a native module that reads the same public `NSScreen` values. That module was not installed or run. A few lines of AppKit in a helper do the same read. Electron 45.2.1 itself still does not.

## How to use the rectangles

Center on the full frame, not on `workArea`. The Dock is on the left here, so the visible frame's midpoint is about 29 points to the right of the housing.

The gap between the auxiliary rectangles is the only place a pill can sit without covering menu titles. The rectangles themselves are where the Apple menu, the app menus, and the menu-bar extras live. A pill wider than the gap, or a pill on a display whose auxiliary rectangles are empty, covers that UI or floats in the wrong place.

The area just under the menu bar is a different rectangle. It is real content space. Anything that grows downward, the way an expanded island does, covers whatever window is at the top of the screen.

## Sources

- Probe of `NSScreen`, `NSStatusBar`, and the two preference keys, this machine, 2026-12-01
- `NSScreen.h` in `/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk`, the macOS 12 declarations
- [safeAreaInsets](https://developer.apple.com/documentation/appkit/nsscreen/safeareainsets), read 2026-12-01
- [auxiliaryTopLeftArea](https://developer.apple.com/documentation/appkit/nsscreen/auxiliarytopleftarea), read 2026-12-01
- [NSPrefersDisplaySafeAreaCompatibilityMode](https://developer.apple.com/documentation/bundleresources/information-property-list/nsprefersdisplaysafeareacompatibilitymode), read 2026-12-01
- [The menu bar](https://developer.apple.com/design/human-interface-guidelines/the-menu-bar), the 24-point height and menu-bar extras, read 2026-12-01
- [Layout](https://developer.apple.com/design/human-interface-guidelines/layout), the camera-housing guidance, read 2026-12-01
- Electron 45.2.1 display dump from the probe. The type is `Display` in `node_modules/electron/electron.d.ts`
- [Electron issue 31478](https://github.com/electron/electron/issues/31478), closed 2025-05-28

## Open questions

- The same properties with the menu bar auto-hidden, in fullscreen, and on an external display. Apple's text says the auxiliary rectangles are empty when the top is not obscured. That was not measured here
- Notch sizes on other models and scaled resolutions. Only this display was read
- A pixel-accurate outline of the rounded housing. The public API returns rectangles, not the bezel path

## Assumptions and limits

- `system_profiler` and `NSScreen` agree on one internal display. The marketing name and year of Mac14,6 were not looked up; the model identifier and the 3456×2234 panel are the measurements
- Preference integers were printed and not interpreted beyond "the menu bar was visible"
- `CGDisplayCreateImage` is obsoleted in this SDK (`CGDirectDisplay.h`, obsolete in macOS 15, with a note to use ScreenCaptureKit). No image of the gap was captured
