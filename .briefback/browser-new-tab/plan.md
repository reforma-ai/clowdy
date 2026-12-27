# Browser new tab and address suggestions

**Goal** Bring project shortcuts and recently opened pages into easy reach in the Browser panel.

**Feature task** CLO-1022

**Research** [Current browser surfaces and data](research/index.md)

## Decisions

- Align shortcuts and recent pages at the top, directly below the toolbar. Keep the shared launch menu and the server controls available.
- Keep a bounded list of successful web visits in memory for the current app session, scoped to the device and Space. Use icons the browser already has.
- Offer title and URL matches when the user types. Arrows choose a result, Escape dismisses, and Enter uses the typed address or search when no result is highlighted.

## Stage 1 · New tab and history

**Task** CLO-1023. Works in the coordinating chat on `kachurun/devices`.

- [x] Show compact empty and populated shortcut sections through `BrowserServers.tsx`.
- [x] Collect visits in the native and hosted viewers and offer them below the shortcuts. Check reopening and separation across browsing scopes.

Delivered in `cdc559051`. Verified shortcut actions, reopening a recent page, Space scoping, and history order after closing a tab.

## Stage 2 · Address suggestions

**Task** CLO-1024. Depends on stage 1. Works in the same chat and checkout.

- [x] Reuse the launch list and recent visits under each viewer's address field. Check pointer, keyboard and ordinary submission.

## Verification and delivery

- The focused renderer suites passed 105 tests. The native browser command and routed-view suites passed 43 tests. Following the final address layout adjustment, the native and hosted renderer suites passed again with 60 tests. The app package type check passed.
- Electron fixtures verified empty and populated new tabs, the add menu, and a keyboard-highlighted shortcut in the same dropdown as a recent page. Light and dark themes were inspected, including a browser panel about 345 CSS pixels wide.
- Independent review found issues with history ordering, repeated host names, the popup height limit and virtual blur. The implementation and focused checks cover the fixes.
- Delivery is on `kachurun/devices`. The Linux hosted and SSH browser UI checks use renderer fixtures and targeted tests.
