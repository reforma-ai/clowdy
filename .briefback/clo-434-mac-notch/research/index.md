# Mac notch activity surface

Question: can Clowdy show a short activity or notification surface around a MacBook camera housing, in the spirit of the iPhone Dynamic Island, from the Electron app? What is actually available, and what was measured?

Scope: public Apple and Electron APIs, the current macOS shell, hardware and display limits, focus, fullscreen, accessibility, and multiple screens. Product contents are undecided. No private APIs, no SIP changes, and no change to the running app. Snapshot 2026-12-01.

## Summary

The housing is a physical cutout. macOS does not give a third-party Mac app a Dynamic Island on this machine. What it does give is geometry: on the Mac used here, `NSScreen` reports a centered gap of 185 by 32 points in the menu-bar band, with ordinary menu-bar rectangles on either side.

Electron 45.2.1 reported a frameless window's bounds in that band, and the window did not take focus, but only after the window level was `status` or higher. No pixel sample confirmed the orange fill was what showed through the menu bar. The same window at the normal level, asked to sit at `y = 0`, was moved to `y = 33`, flush under the menu bar. Electron's `Display` object does not include the safe area, so the app cannot see the gap without a small public AppKit read.

A system menu-bar extra and a notification banner are the supported alternatives. The extra is the surface `CLO-433` is about, and it is not built yet. Live Activities that a Mac app starts itself are documented by Apple for macOS 27.3 and for laptops that have a Dynamic Island. This Mac is on 26.4.1, the housing is a notch, and the installed SDK marks ActivityKit unavailable on macOS.

## Pages

- [Geometry](geometry.md) — the housing, the measured rectangles, and which API returns them
- [System surfaces](system-surfaces.md) — Dynamic Island, Live Activities, menu-bar extras, notifications
- [App-owned overlay](overlay.md) — the AppKit and Electron probes, focus, fullscreen, other displays, accessibility
- [Clowdy](clowdy.md) — the current shell, overlap with `CLO-433`, and the useful next checks

## Sources that decide it

- This machine: Mac14,6, macOS 26.4.1 (25E253), one built-in Liquid Retina XDR, no external display
- `NSScreen` in the macOS SDK, and the probe that read it
- Electron 45.2.1 `Display` keys and six placement runs
- Apple's Live Activities support article, 16 November 2026, plus the macOS 26.4 ActivityKit interface
- `apps/desktop` window chrome and `ActivityStatus`. There is no tray

## Open questions

- Whether a window whose bounds sit in the gap is actually painted over the menu bar. No pixel sample was taken
- External displays, a fullscreen space, and an auto-hidden menu bar
- A click on the overlay that does not activate Clowdy, and what VoiceOver says
- The macOS 27.3 ActivityKit surface, once an SDK that contains it exists
- What the surface should show. That is a product decision and was left alone

## Assumptions and limits

- CodeGraph is not initialized in this repo (`codegraph status` reports that). The notes come from Read, Grep, the SDK, the probes, and the linked docs. `codegraph init` was not run
- The probes lived in `/tmp/clo-434-notch-probe` and are not project source. The numbers below are the record
- One Mac, one display, menu bar visible, dock on the left. Settings were read and not changed
- The running Clowdy process was not restarted. Placement runs used a temporary copy of Electron with another bundle id
