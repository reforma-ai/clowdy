# System surfaces

## Summary

Four different things get called a notch UI. The ongoing system slot a Mac app can use on this OS is a menu-bar extra, not an island. Live Activities that start on the Mac are an Apple-documented later OS, not an API in the SDK on this machine. Notifications are banners at the upper right.

## The housing and the island

The camera housing is hardware. Pixels are not drawn inside the cutout. On this Mac the black band around it is the menu bar, and the public rectangles in [Geometry](geometry.md) are how an app finds the hole.

The Dynamic Island is a system object on iPhone, drawn by the system around the TrueDepth camera. Apps do not get a window there. They supply Live Activity layouts, and the system decides the compact, minimal, and expanded presentations. WidgetKit's `DynamicIsland` and `ActivityConfiguration` types exist in the macOS 26.4 SDK and are marked `@available(macOS, unavailable)`. So is `Activity.request`. The interface file is `ActivityKit.swiftmodule/arm64e-apple-macos.swiftinterface`, built for `arm64e-apple-macos26.4`. One nested property mentions macOS 26.0, on a type that is itself unavailable. That does not make the API callable from a Mac target.

Apple's current WidgetKit overview (read 2026-12-01) says Live Activities on a Mac appear in the menu bar or, on a Mac that has a Dynamic Island, at the top edge of the display. They can be mirrored from a nearby iPhone or created by Mac apps. The Human Interface Guidelines table still lists the Mac location as the menu bar. The support article is the one that dates the Mac-app path.

[Manage Live Activities and notifications on Mac](https://support.apple.com/en-us/120684), published 16 November 2026:

- On most Macs, and on external displays, a Live Activity is a compact menu-bar item, or a double chevron when space is tight. Clicking it shows more
- On a Mac laptop with a Dynamic Island, it appears around the built-in camera
- Live Activities from Mac apps need macOS 27.3, which the article calls "coming soon", or a Mac laptop that has a Dynamic Island
- Live Activities from iPhone apps need iPhone Mirroring. macOS 26 already has the switch that turns those off

This computer fails both hardware tests. It is a notched Mac14,6 on 26.4.1, not a Dynamic Island laptop and not 27.3. iPhone-mirrored activities are a Continuity feature. They are not something Clowdy's Electron process can start.

The tech talk [Bring Live Activities to Mac](https://developer.apple.com/videos/play/tech-talks/111467/) shows the shape of the later API: an ActivityKit model, a widget extension, SwiftUI for the menu-bar expanded view and for `DynamicIsland`, and App Intents for buttons. That is a Mac app extension, not a `BrowserWindow`. Electron would need a companion native extension, a newer SDK, and an OS that actually runs it. None of those were available to test here. A third-party note that sandboxed Mac apps could not start activities on the 27.3 beta was not treated as fact.

## Menu-bar extras

This is the system-owned slot. `NSStatusItem` and SwiftUI `MenuBarExtra` (available on macOS 13 in the SDK, unavailable on iOS) put an icon on the trailing side of the menu bar. Electron's `Tray` is that slot. The icon is about the menu-bar symbol size. The HIG says the menu bar height is 24 points; this machine's status-bar thickness was 22.

The HIG is blunt about the limits. The system hides extras to make room for menus. The app does not choose the position. People should be the ones who turn the extra on, usually from settings. Prefer a menu when the extra is clicked. A Dock menu still works if the extra is hidden. The extra exists on every display that has a menu bar, including displays with no housing.

That is the surface `CLO-433` asks for. It is not a stand-in for a pill inside the housing, and a pill inside the housing is not a substitute for it on an external display or a Mac mini.

## Notifications

Apple's support article says notifications appear at the upper-right of the screen and in Notification Center. They are not drawn in the housing. Electron 45.2.1 `Notification.isSupported()` returned true in the probe. No notification was posted, and no permission prompt was raised.

A banner can say that something finished. It does not stay as a quiet ongoing activity, it does not sit in the notch, and the system groups and suppresses it under Focus and the app's notification settings. It is a fallback for an event, not the activity surface.

## What was rejected

- Calling ActivityKit from Clowdy on macOS 26.4. The SDK marks it unavailable, and the support article puts Mac-app activities on 27.3 or Dynamic Island hardware
- Treating iPhone Live Activities on the Mac menu bar as an API the desktop app can drive
- Private menu-bar or SkyLight injection so the app can pretend to be the system island. Third-party notch apps do this. [App-owned overlay](overlay.md) names the ones that were opened. They are not a model for Clowdy
- Disabling SIP or the safe-area compatibility mode as a way to "get" the notch. The compatibility key is already false on the dev Electron binary, and that only means the system will not letterbox the app for you

## Sources

- macOS 26.4 SDK: `ActivityKit.swiftinterface`, `WidgetKit.swiftinterface` (`DynamicIsland`, `ActivityConfiguration`), `SwiftUI.swiftinterface` (`MenuBarExtra`)
- [WidgetKit](https://developer.apple.com/documentation/widgetkit), read 2026-12-01
- [Live Activities](https://developer.apple.com/design/human-interface-guidelines/live-activities), read 2026-12-01
- [Displaying live data with Live Activities](https://developer.apple.com/documentation/activitykit/displaying-live-data-with-live-activities), read 2026-12-01
- [Bring Live Activities to Mac](https://developer.apple.com/videos/play/tech-talks/111467/), read 2026-12-01
- [Manage Live Activities and notifications on Mac](https://support.apple.com/en-us/120684), published 2026-11-16
- [What's new in macOS Tahoe 26](https://support.apple.com/en-us/122868), iPhone Live Activities on the Mac menu bar, published 2026-11-09
- [The menu bar](https://developer.apple.com/design/human-interface-guidelines/the-menu-bar), menu-bar extras, read 2026-12-01
- Electron 45.2.1 probe: `Notification.isSupported()`
- [Tray](https://www.electronjs.org/docs/latest/api/tray), the reference on `CLO-433`

## Open questions

- The exact ActivityKit signatures and sandbox rules on macOS 27.3. The talk and the web docs describe them. This SDK does not contain them, and 27.3 was not installed
- Which current Macs have a Dynamic Island. This one does not. The support article is the distinction that matters: housing-and-menu-bar versus a system island
- Whether a future Electron could host a widget extension. Not investigated beyond "the UI is SwiftUI in an extension, not a renderer"

## Assumptions and limits

- Web docs fetched on 2026-12-01 are ahead of the installed SDK. Where they disagree, the SDK is what this Mac can compile, and the support article is what Apple says this OS can run
- No Live Activity was started, mirrored, or clicked
- Menu-bar extra behavior under a crowded menu bar was taken from the HIG, not from a tray in Clowdy
