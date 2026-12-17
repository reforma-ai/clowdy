# Unified Notch, Dynamic Island, and System Tray Activity Indicator

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit.
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Unify Clowdy's native activity surface across a shared compact indicator rule (up to 2 indicators), a single Electron same-origin dropdown popover (reusable across macOS and Windows), a native macOS notch wing, and native macOS 27.3+ Dynamic Island (`ActivityKit`).

**Approach:** Keep all renderer UI and state in `apps/desktop/src/renderer/` via a shared same-origin popup window (`window.open('app://clowdy/ask-overlay.html', ...)` without `parent`, reusing the existing renderer process with zero extra Chromium processes) while thin macOS native modules (`notch-activity.node` and `live-activity.node` + `ClowdyLiveActivity.appex`) handle the hardware notch wing and `ActivityKit` Live Activities.
**Tasks:** `CLO-802`

**Decisions**

- Compact indicators (both menu bar tray icon and notch wing) are capped at **at most 2** non-zero counters, selected by importance (`working` > `attention` > `unread` > `drafts`) and ordered left-to-right as **`drafts / unread / attention / working`** so green `working` is always rightmost.
- **Unified dropdown:** Left-clicking the tray icon (macOS or Windows) or the macOS notch right wing opens the same Electron `BrowserWindow` dropdown anchored to the clicked trigger; right-clicking opens the compact system menu (`Open Clowdy`, `Notifications settings…`, `Quit`).
- **Notch wing:** Right-of-notch only (0 px to the left of the hardware notch), tucked inside the physical notch edge so its left corner is never squared off; hides automatically in fullscreen when the menu bar is hidden; falls back to the menu bar tray automatically when no notched screen is active (clamshell / external-only display).
- **Dynamic Island (`macOS 27.3+`):** Uses native `ActivityKit` + embedded `WidgetKit` `.appex` (`com.apple.security.app-sandbox`) in packaged builds (`Clowdy.app`); falls back to menu bar when unavailable (e.g., bare `./clowdy dev`).
- **Settings:** `Settings > Notifications > Show activity` gains `Next to the notch` (when a screen has `safeAreaInsets.top > 0`) and `Dynamic Island` (when `ActivityKit` is supported/enabled in a packaged build), plus a `Hide when idle` switch (default `true` for notch/island).
- **Copy:** New UI copy for the dropdown/notch/Dynamic Island settings uses English in `packages/i18n/messages/desktop/en.json`.

**Reuse:** `apps/desktop/src/main/nativeActivity.ts`, `apps/desktop/src/main/nativeActivityBadge.ts`, `apps/desktop/src/main/askOverlay.ts`, `apps/desktop/src/renderer/shell/ActivityStatus.tsx`, `apps/desktop/src/renderer/features/native-activity/nativeActivity.ts`, `apps/desktop/src/renderer/features/notifications/notificationPreferences.ts`

## Out of scope

- Left-of-notch widgets or hovering auto-expand on the notch wing.
- Translations into `es.json` / `ru.json` beyond `en.json` unless needed for i18n build.

## Stage 1 — Indicator order/cap & unified Electron activity dropdown

**Depends on:** None.

**This stage:** Update the shared badge indicator rule to display at most 2 non-zero counters in `drafts / unread / attention / working` order, build the unified same-origin Electron activity popover window (`window.open` without `parent` so it works even when the main window is hidden), and wire left-click on the `Tray` icon (macOS and Windows) to toggle it while right-click opens the system context menu.

- [x] Complete
  - [x] Shared `topActivityIndicators(counts, limit = 2)` and updated `badgeParts(counts)` rendering `drafts / unread / attention / working` (last 2 non-zero)
  - [x] Same-origin activity popover popup allowed in `security.ts` / `activityPopover.ts`, positioned to tray/notch anchor bounds within target display `workArea`, hiding on blur/Escape/row click
  - [x] Shared `ActivityPopoverContent` React component (header with Clowdy mark, all 4 counts, Open Clowdy action, and grouped/sorted chat rows using `openNativeActivity` and `markSeen`)
  - [x] `NativeActivity` handles left-click (`click` -> toggle unified popover) and right-click (`right-click` -> Open/Settings/Quit `NSMenu`), including Windows tray icon support and unit tests

**Read**

- `apps/desktop/src/main/askOverlay.ts` — same-origin `window.open` child `BrowserWindow` security and bounds pattern
- `apps/desktop/src/renderer/shell/ActivityStatus.tsx` — existing activity list row styling, `rowStatus`, `markSeen`, and `openNativeActivity` behavior
- `apps/desktop/src/main/nativeActivity.ts` — current `Tray` lifecycle and menu actions

**Files**

- `apps/desktop/src/main/nativeActivityBadge.ts` — `topActivityIndicators`, `badgeParts` order/cap
- `apps/desktop/src/main/nativeActivityBadge.test.ts` — update & add tests for 2-indicator cap and `drafts/unread/attention/working` order
- `apps/desktop/src/main/activityPopover.ts` — create: manages the unified activity popover `BrowserWindow` lifecycle, positioning, blur/escape dismiss, and IPC bounds/open/toggle
- `apps/desktop/src/main/activityPopover.test.ts` — create: tests bounds clamping, toggle/blur hiding, and trusted origin checks
- `apps/desktop/src/main/nativeActivity.ts` — switch left-click to unified popover toggle, keep right-click context menu, expose Windows tray support and anchor callback
- `apps/desktop/src/main/nativeActivity.test.ts` — update tests for left-click popover vs right-click menu and 2-indicator badge
- `apps/desktop/src/main/index.ts` & `apps/desktop/src/preload/index.ts` & `apps/desktop/src/shared/bridge.ts` — wire `activityPopover` IPC and allow `clowdy-activity-popover` in `setWindowOpenHandler`
- `apps/desktop/src/renderer/features/native-activity/ActivityPopover.tsx` & `.module.css` — create: portal-hosted unified dropdown UI (header counts, Open Clowdy button, scrollable project/chat rows, empty/loading/unavailable states)
- `apps/desktop/src/renderer/features/native-activity/nativeActivity.ts` — host `<ActivityPopover />` portal when native activity is active and handle `onOpenSettings` / `onToggle`

**Done when:** Clicking the `Tray` icon toggles the unified React activity dropdown anchored to the tray bounds (even when the main window is hidden), right-clicking shows the context menu, and the badge shows at most 2 non-zero indicators in `drafts / unread / attention / working` order.
**Verify:** `bun --cwd apps/desktop run test && bun --cwd apps/desktop run lint && bun --cwd apps/desktop run typecheck`
**Commits:** `407ea248a` feat(desktop): unify tray activity popover and cap indicators to two; checked: biome (22 files), typecheck, vitest (11 files, 81 tests); not checked: live Electron tray click/blur rendering.

## Stage 2 — Native macOS notch wing addon, settings & clamshell/fullscreen fallback

**Depends on:** Stage 1.

**This stage:** Add a native macOS AppKit/SwiftUI (`notch-activity.node`) right-of-notch overlay addon built by `scripts/native-scroll.ts` and shipped by `electron-builder.ts`, integrate `Next to the notch` + `Hide when idle` settings into `NotificationsPage` and `NotificationPreferences`, and wire `NativeActivity` to drive the notch wing (with automatic menu bar fallback when no notched screen is active and automatic hiding in fullscreen).

- [x] Complete
  - [x] Native `apps/desktop/native/notchActivity.mm` (plus Swift/AppKit wing or pure AppKit/CoreGraphics `NSPanel` wing) exposing screen notch detection, `update(state)`, `dispose()`, click bounds callback, and right-click callback; builds as `notch-activity.node`
  - [x] `NotificationPreferences` supports `'notch'` (and capability-gated placement), `hideIdleActivity` (`clowdy:activity-hide-idle`, default `true`), and `NotificationsPage` exposes the options
  - [x] `NativeActivity` activates the notch wing when placement is `'notch'` and a notched screen is present, falls back to the `Tray` when no notched screen is present, and toggles the unified Stage 1 popover below the notch on click

**Read**

- `apps/desktop/native/statusAppearance.mm` — AppKit N-API addon lifetime, KVO, and finalizer conventions
- `apps/desktop/scripts/native-scroll.ts` — native `.node` build command for macOS targets
- `apps/desktop/electron-builder.ts` — `extraResources` bundling for `.node` addons
- `apps/desktop/src/renderer/features/notifications/notificationPreferences.ts` & `NotificationsPage.tsx` — existing placement preferences & UI

**Files**

- `apps/desktop/native/notchActivity.mm` — create: macOS notch geometry detection, fullscreen/screen-change observation, right-wing-only `NSPanel` with `acceptsFirstMouse`, up to 2 indicators (`drafts/unread/attention/working`), click/right-click callbacks
- `apps/desktop/scripts/native-scroll.ts` — compile `notch-activity.node`
- `apps/desktop/electron-builder.ts` — package `notch-activity.node` in `mac.extraResources`
- `apps/desktop/src/shared/nativeActivity.ts` — add `placement: 'menu-bar' | 'notch' | 'dynamic-island'` and `hideWhenIdle: boolean`, plus capability reporting type
- `apps/desktop/src/main/nativeActivity.ts` & `apps/desktop/src/main/index.ts` — route `'notch'` mode to `NotchWing`, fall back to `Tray` when no notched screen exists, report capabilities to renderer
- `apps/desktop/src/renderer/features/notifications/notificationPreferences.ts` & `NotificationsPage.tsx` & `packages/i18n/messages/desktop/en.json` — add `Next to the notch` and `Hide when idle` settings
- `apps/desktop/src/renderer/features/notifications/notificationPreferences.test.ts` & `NotificationsPage.test.tsx` & `apps/desktop/src/main/nativeActivity.test.ts` — cover placement, `hideWhenIdle`, and notch-to-tray fallback

**Done when:** On a notched Mac, selecting `Next to the notch` displays the compact right wing (`<= 2` indicators, green rightmost, hidden when idle if enabled, hidden in fullscreen), clicking it opens the unified Stage 1 popover below the notch, and disconnecting/closing to a non-notched display falls back to the menu bar tray.
**Verify:** `bun --cwd packages/i18n run build && bun --cwd apps/desktop run build:app && bun --cwd apps/desktop run test && bun --cwd apps/desktop run lint && bun --cwd apps/desktop run typecheck`
**Commits:** `a2c4f763a` feat(desktop): add macOS notch wing indicator and unified settings; checked: packages/i18n build, clang++ -Wall (0 warnings), buildNativeScroll, biome (20 files), typecheck (apps/desktop & packages/components), vitest (packages/components 37 files / 270 tests; apps/desktop 9 files / 72 tests).

## Stage 3 — Native macOS 27.3+ Dynamic Island (`ActivityKit` + `.appex`)

**Depends on:** Stage 2.

**This stage:** Add native `ActivityKit` + `WidgetKit` support for macOS 27.3+ in packaged builds (`ClowdyLiveActivity.appex` embedded in `Contents/PlugIns/` + `live-activity.node` N-API bridge + `NSSupportsLiveActivities` in `Info.plist`), expose `Dynamic Island` placement when available, and route updates with the same `drafts / unread / attention / working` 2-indicator rule and `Hide when idle` behavior.

- [x] Complete
  - [x] Swift `SharedAttributes.swift`, `ClowdyLiveActivityWidget.swift`, and `ActivityBridge.swift` + N-API shim `liveActivityBridge.mm` compiled via `apps/desktop/scripts/native-live-activity.ts` when macOS SDK >= 27.3
  - [x] `electron-builder.ts` sets `NSSupportsLiveActivities` & `NSSupportsLiveActivitiesFrequentUpdates` and embeds signed `ClowdyLiveActivity.appex` (with `com.apple.security.app-sandbox`) into `Contents/PlugIns/`
  - [x] `NativeActivity` drives `live-activity.node` when placement is `'dynamic-island'` and packaged `ActivityKit` is enabled, falling back to notch/menu bar if unsupported/unavailable

**Read**

- `apps/desktop/scripts/build.ts` & `apps/desktop/electron-builder.ts` — macOS build pipeline and `afterPack`/bundling hooks
- `apps/desktop/src/main/nativeActivity.ts` — placement routing and cleanup on quit

**Files**

- `apps/desktop/native/live-activity/SharedAttributes.swift` — create: `ClowdyActivityAttributes` & `ContentState`
- `apps/desktop/native/live-activity/ClowdyLiveActivityWidget.swift` — create: `ActivityConfiguration` + `DynamicIsland` (`compactLeading` mark, `compactTrailing` max 2 indicators in `drafts/unread/attention/working` order, expanded view with all counts and rows)
- `apps/desktop/native/live-activity/ActivityBridge.swift` & `liveActivityBridge.mm` — create: `@_cdecl` Swift bridge + N-API `live-activity.node` addon (`isAvailable`, `update`, `end`)
- `apps/desktop/build/entitlements.mac.appex.plist` — create: `com.apple.security.app-sandbox = true`
- `apps/desktop/scripts/native-live-activity.ts` & `apps/desktop/scripts/build.ts` & `apps/desktop/electron-builder.ts` — build and package `.appex` + `live-activity.node`
- `apps/desktop/src/main/nativeActivity.ts` & `apps/desktop/src/renderer/features/notifications/` — wire `'dynamic-island'` capability & fallback

**Done when:** `bun --cwd apps/desktop run package` produces `Clowdy.app` containing `Contents/PlugIns/ClowdyLiveActivity.appex` (sandbox-entitled) and `NSSupportsLiveActivities = true`, and `NativeActivity` cleanly routes `'dynamic-island'` to `ActivityKit` with fallback to menu bar when unavailable.
**Verify:** `bun --cwd apps/desktop run package && bun --cwd apps/desktop run test && bun --cwd apps/desktop run lint && bun --cwd apps/desktop run typecheck`
**Commits:** `feat(desktop): add macOS 27.3 Dynamic Island Live Activity`; checked: `bun run --cwd apps/desktop package`, `codesign --verify --deep --strict Clowdy.app`, `.appex` `com.apple.security.app-sandbox=true`, `typecheck`, `biome` (5 files), vitest (7 files, 58 tests); not checked: live Dynamic Island hardware (notched MacBook) or Developer ID notarization.
