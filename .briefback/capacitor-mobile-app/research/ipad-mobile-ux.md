# iPad & Native WebView (iOS / Android) UX Audit

Audit of `packages/app`, `packages/components`, `packages/lib`, `packages/styles`, and `apps/web` for iPad (all sizes, Split View, Slide Over, touch, trackpad, hardware keyboard) and Capacitor native WebView parity (iOS WKWebView and Android WebView).

---

## 1. Highest-Impact Gaps Summary

| Priority | Surface | Gap | Impact |
| --- | --- | --- | --- |
| **P0** | iOS WKWebView / iPadOS | `interactive-widget=resizes-content` is ignored by WebKit. `MobileShell` (`position: fixed; inset: 0`) and `Shell` (`100dvh`) do not track `window.visualViewport` | On-screen keyboard covers the chat composer on iPhone and iPad |
| **P0** | iPad `Shell` (768–1023px) | `COMPACT_SCREEN_QUERY` (`max-width: 767px`) puts iPad portrait (820px, 834px) into desktop `Shell`, where `WINDOW_MIN_WIDTH (580) + SIDE_PANEL_MIN_WIDTH (280) + SIDE_RAIL_WIDTH (52) = 912px` overflows | Side panel squeezes or overflows `react-resizable-panels`, and `SplitView` forces two columns inside a ~488px panel |
| **P0** | iPad `Shell` & Auth | `Shell.module.css`, `TitleBand.module.css`, `SidePanelRail.module.css`, and `auth-layout.css` have zero `env(safe-area-inset-*)` | Top bar collides with iPadOS status bar / multitasking pill, bottom composer sits behind home indicator, auth screens clip on notched phones |
| **P0** | Native WebView Auth & Links | `SocialAuth.tsx` uses `window.location.assign` (blocked by Google OAuth in embedded WebViews) and 15+ places use `window.open(..., '_blank')` / `target="_blank"` | OAuth fails in Capacitor WebView, external links trap users or get blocked |
| **P1** | Android WebView | `browserBack.ts` only listens to `popstate`, not `@capacitor/app` `backButton` | Android hardware back button does not walk `backLayers` / `NavHistory` |
| **P1** | Native WebView Downloads | `downloadChat` (`download.ts`) throws if `!window.desktop?.saveMarkdown`, and `TaskAttachments.tsx` uses `<a download>` on `blob:` URLs | Chat export fails completely on web/Capacitor, task attachment downloads fail in iOS WKWebView |
| **P1** | iPad `SettingsLayout` | `SettingsDialog.module.css` uses `64px` overlay inset and `SettingsLayout.module.css` keeps a `224px` sidebar + `40px` horizontal padding | At 768px, settings content is squeezed to `328px` |
| **P1** | iPad Touch in `Shell` | `SidePanel.module.css` `.sizeButton` is hover/focus-only (`@media (hover: none)` missing), `ResizableHandle` hit target is `12px`, and 4 feature CSS files hide actions on `@media (hover: hover)` without `(hover: none)` fallbacks | Controls are unreachable by touch on iPad |
| **P2** | Native WebView Chrome & Alerts | `theme.ts` only updates `meta[name="theme-color"]`, `notifyActivity.ts` only shows in-app toasts without `window.desktop`, and no haptics exist | Status/nav bars do not theme natively in Capacitor, backgrounded app sends no OS notifications |

---

## 2. iPad Behavior Across Sizes & Input Modes

### 2.1 Viewport Matrix vs `COMPACT_SCREEN_QUERY`

`packages/lib/src/compactScreen.ts` defines:
```ts
export const COMPACT_SCREEN_QUERY = '(max-width: 767px), (pointer: coarse) and (max-height: 500px)';
```
`apps/web/src/base.css` (and `packages/app/src/base.css`) applies `html { font-size: 125%; }` under the same condition (with `(pointer: coarse)`).

| Device / Mode | Viewport (px) | Matches Compact? | Rendered Shell | Notes |
| --- | --- | --- | --- | --- |
| Slide Over | ~320 x H | Yes (`<= 767`) | `MobileShell` | Works like a phone, 125% root font |
| Split View 1/3 | ~375 x H | Yes (`<= 767`) | `MobileShell` | Works like a phone |
| Split View 1/2 (portrait or 11" landscape) | ~375–590 x H | Yes (`<= 767`) | `MobileShell` | Works like a phone |
| Split View 1/2 (13" landscape) | ~678 x 1024 | Yes (`<= 767`) | `MobileShell` | Gets phone layout at 678px |
| iPad mini portrait | 744 x 1133 | Yes (`<= 767`) | `MobileShell` | Just under 768px threshold |
| iPad mini landscape | 1133 x 744 | No | `Shell` | `windowFitsHalf` is false (< 1206px) |
| iPad 10th / Air 11" portrait | 820 x 1180 | No | `Shell` | **Tightest `Shell` case (see 2.2)** |
| iPad 10th / Air 11" landscape | 1180 x 820 | No | `Shell` | `windowFitsHalf` is false (< 1206px) |
| iPad Pro 11" portrait | 834 x 1194 | No | `Shell` | **Tight `Shell` case (see 2.2)** |
| iPad Pro 11" landscape | 1194 x 834 | No | `Shell` | `windowFitsHalf` is false (< 1206px) |
| iPad Pro 13" portrait | 1024 x 1366 | No | `Shell` | `windowFitsHalf` is false (< 1206px) |
| iPad Pro 13" landscape | 1366 x 1024 | No | `Shell` | `windowFitsHalf` is true (>= 1206px) |

### 2.2 What Happens in `Shell` at 768–959px (iPad Portrait)

1. **Chat list + Chat (`SidebarLayout.tsx`, `sidebarWidth.ts`, `features/agents/Screen.tsx`)**:
   - `SIDEBAR_MIN_WIDTH` is `220px`, `MAIN_MIN_WIDTH` is `350px`, `PAGE_FRAME_WIDTH` is `10px`, `SIDE_RAIL_WIDTH` is `52px` (`38px` compact).
   - `features/agents/Screen.tsx` sets `defaultWidth={270}` and `maxWidth={320}`.
   - At `820px` (iPad Air 11" portrait), `820 - 52 (rail) - 10 (frame) - 270 (sidebar) = 488px` for the chat (`436px` if `spaceSwitcher.mode === 'rail'` adds a second `52px` leading rail).
   - Unlike `MobileShell`, the chat list sidebar in `Shell` cannot be collapsed or dismissed, permanently consuming 33% of portrait width.

2. **SidePanel (`SidePanelLayout.tsx`, `panelWidth.ts`, `useWindowFitsHalf.ts`)**:
   - `WINDOW_MIN_WIDTH = 220 + 350 + 10 = 580px`.
   - `SIDE_PANEL_MIN_WIDTH = 280px` (`INFO_PANEL_DEFAULT_WIDTH = 380px`).
   - Opening Info or Terminal beside chat requires `580 + 280 + 52 = 912px` minimum (`964px` with leading rail). At `768–834px`, `SidePanelLayout` (`groupWidth = 706–772px`) sets `windowMinimum` to `580px` and `SideColumn` sets `minSize` to `280px`: `580 + 280 = 860px > 772px`, causing `react-resizable-panels` to overflow or violate minimum widths.
   - `TREE_TABS` (`files`, `docs`, `changes`, `tasks`) require `HALF_MIN_WINDOW_WIDTH = 52 + 580 + 574 = 1206px` (`useWindowFitsHalf.ts`), so below `1206px` they automatically open in `expanded` mode (`SidePanel.module.css` `.panel[data-expanded]` via CSS anchor positioning over the chat). At `820px`, the expanded panel is `~488px` wide.

3. **`SplitView` inside `Changes` and `Files` (`SplitView.tsx`, `ChangesView.tsx`, `FilesTab.tsx`)**:
   - `SplitView` only switches to single-column stacked mode when `useCompactScreen()` is true (`< 768px`).
   - Inside an expanded `SidePanel` at `820px` (`~488px` wide), `SplitView` renders **two columns side-by-side**, even though `CHANGES_MIN_WIDTH` (`350 + 220 = 570px`) and `FILE_MANAGER_MIN_WIDTH` (`350 + 220 = 570px`) exceed the `488px` container. Both columns are squeezed below their minimums.
   - Fix: `SplitView` already measures its own container with `useBoxWidth()` (`SplitView.tsx:73`). It should switch to single-column mode whenever `useCompactScreen() || (width > 0 && width < mainMinWidth + sidebarMinWidth)`.

4. **`Tasks` (`features/tasks/Screen.tsx`, `Screen.module.css`, `Board.module.css`)**:
   - `Screen.tsx:92` and `Screen.module.css:49` switch `DetailPanel` to 100% width when the tasks container is `< 720px` (`@container tasks (max-width: 719px)`). This works well at iPad portrait widths.
   - `Board.module.css:20` sets `.column { flex: 1 0 17rem; }` (`272px` min) with horizontal scroll (`overflow-x: auto`), which remains usable.

5. **`TitleBand` (`TitleBand.tsx`, `TitleBand.module.css`)**:
   - `TitleBand` hides `UsageStatus` only at `@media (max-width: 480px)`. At `768–834px`, Back, Forward, Search, `SpaceSwitcher` tabs (if `mode === 'tabs'`), `ActivityStatus`, and `UsageStatus` all fit on one row (`SpaceSwitcher` scrolls horizontally), though it is tight when all items are present.

6. **`SettingsLayout` and `Modal` (`SettingsDialog.module.css`, `SettingsLayout.module.css`, `Modal.module.css`)**:
   - `SettingsDialog.module.css:2` sets `--modal-overlay-inset: var(--spacing-64)` (`64px` per side = `128px`).
   - At `768px`, the modal is `640px` wide. `SettingsLayout.module.css` fixes `.sidebar` at `224px` (`min-width: 224px`) and `.header` / `.scrollContent` padding at `40px` per side (`80px`). That leaves only **`328px`** for settings content (`640 - 224 - 8 - 80`).
   - Standard `Modal` dialogs (`Modal.module.css` `.root.overlay`) use `calc(100% - 2 * var(--spacing-xxl))` (`20px` inset), which is fine, while non-overlay fixed-width modals (`QuickSearch` at `680px`, `SpaceFoldersDialog` at `520px`, `MemoryNotes` at `560px`) are clamped by `Modal.ts` bounds (`15px` margin).

### 2.3 Safe Area Insets in `Shell`

`MobileShell.module.css` applies `env(safe-area-inset-*)` to `.list`, `.chat`, and `.tools`, and `Modal.module.css` applies it to `[data-modal-drawer]`.
In contrast, **`Shell.module.css`, `TitleBand.module.css`, and `SidePanelRail.module.css` have zero `env(safe-area-inset-*)` rules**:
- Top: `TitleBand` and `SidePanelRail` sit directly at `y = 0`, colliding with the iPadOS status bar (~24px) and top-center multitasking `...` pill.
- Bottom: `.outlet` (`Shell.module.css:48`) and `.rail` (`SidePanelRail.module.css:9`) only use `var(--plate-inset)` (4–6px), placing the chat composer and Settings rail button behind the iPadOS home indicator bar (~20px).
- Left / Right: No `env(safe-area-inset-left/right)` on `.shell` for rounded-corner landscape iPads.

### 2.4 Touch Input in `Shell` (`(pointer: coarse)` / `(hover: none)`)

- **Unreachable `SidePanel` expand/restore button**: `SidePanel.module.css:101-125` hides `.sizeButton` (`opacity: 0; pointer-events: none;`) unless `.sizeHandle:hover`, `.edge:hover` (`SidePanelLayout.module.css:34`), or `:focus-visible` is active. There is no `@media (hover: none)` fallback, so touch users on iPad cannot tap the button to toggle half/wide.
- **Small resize handles**: `Resizable.module.css:12` sets `--resizable-handle-hit-size: var(--spacing-12)` (`12px`), which is too narrow for reliable finger dragging on iPad.
- **Hover-only actions missing `@media (hover: none)`**:
  - `packages/app/src/features/agents/Screen.module.css:79` (`.checkoutCopyBranch` hidden when not hovered/focused)
  - `packages/app/src/features/chats/RunningAgents.module.css:19` (`.backgroundAction` hidden when not hovered/focused)
  - `packages/app/src/features/chats/ComposerBanner.module.css:415` (`.status[data-has-action] .action` hidden when not hovered/focused)
  - `packages/app/src/features/changes/PullRequestChip.module.css:72` (`.controls` hidden when not hovered/focused)
- **Working touch features**:
  - `installLongPressContextMenu()` (`packages/components/src/Popover/longPressContextMenu.ts`) is installed in `apps/web/src/main.tsx` and converts a 500ms touch-hold into a `contextmenu` event globally (skipping inputs/textareas/contenteditable).
  - `SelectionReply.tsx` detects `(pointer: coarse)` and pins the Reply/Ask bar to the top/bottom edge (`pinnedEdge`) instead of floating over the system selection callout.
  - `Tooltip.tsx` uses React Aria `useTooltipTrigger`, which ignores touch hover.

### 2.5 Electron-Only / Desktop-Only Affordances (`window.desktop`)

Most desktop-only APIs are cleanly guarded (`window.desktop?.platform`, `window.desktop?.openPath`, `window.desktop?.browser`, `env(titlebar-area-*, 0px)` resolving to `0px`, and `SettingsWindow.tsx` filtering `WEB_EXCLUDED_SETTINGS_PAGES` when `root.isWebPage` is true).
One broken affordance when `window.desktop` is absent:
- `packages/app/src/features/chats/download.ts:98`: `downloadChat()` throws `new Error('Save is unavailable')` if `!window.desktop?.saveMarkdown`, instead of falling back to a browser Blob download or native share sheet.

### 2.6 iPad Hardware Keyboard vs On-Screen Keyboard

`packages/lib/src/screenKeyboard.ts` (`watchScreenKeyboard`) handles iPad well in the common case:
- Tracks `hardware` state in `localStorage` (`clowdy:hardware-keyboard`) and toggles `html[data-screen-keyboard]`.
- `KEYBOARD_MIN_HEIGHT = 150` prevents the ~45px iPadOS shortcut bar (shown when a hardware keyboard is attached) from being misclassified as a full on-screen keyboard.
- When `data-screen-keyboard` is active: `[data-hotkey]` hints are hidden (`base.css:250`), Shortcuts page is hidden (`SettingsWindow.tsx:357`), `autoFocus` on chat/autocomplete is suppressed (`Composer.tsx:1971`, `Autocomplete.tsx:72`), Enter inserts a newline (`RichInput.tsx:470`), and busy Enter defaults to `queue` (`busyEnter.ts:31`).
- **Edge case**: If the user switches to the iPadOS **floating** on-screen keyboard while `hardware` was `true`, `visualViewport.height` does not shrink (`full - height === 0`), so `isDrawn()` stays `false` and `data-screen-keyboard` is not restored. Also, on iPadOS with a trackpad attached, `(pointer: coarse)` often remains `true` while `(any-pointer: fine)` becomes `true`.

### 2.7 Recommendation: Adapt `Shell` for iPad Portrait (768–1023px)

Do **not** force `MobileShell` onto iPad portrait (768–834px). `MobileShell` is tuned for phones (`font-size: 125%`, bottom-drawer modals, single-column view-only `FilesTab`, `COMPACT_PANEL_TABS` hiding Terminal and Browser). Instead, adapt `Shell` and shared primitives:
1. **Collapsible / overlay chat list sidebar** below `1024px` (or `960px`) in `Shell` / `ScreenLayout`: let the chat list collapse or slide as an overlay drawer (like `MobileShell`'s list, or a toggleable column) so chat gets full width in portrait and `SidePanel` has room without violating `WINDOW_MIN_WIDTH + SIDE_PANEL_MIN_WIDTH = 860px`.
2. **Container-driven `SplitView`** (`SplitView.tsx:73`): switch to single-column stacked mode whenever `width < mainMinWidth + sidebarMinWidth` (`570px`), not only on `useCompactScreen()`.
3. **Responsive `SettingsLayout` & `SettingsDialog`**: reduce `--modal-overlay-inset` from `64px` to `16px–24px` below `1024px`, and trigger `SettingsLayout`'s compact list-then-page mode (or a narrower `180px` sidebar with `20px` content padding) when modal width `< 800px`.
4. **Add `env(safe-area-inset-*)`** to `Shell.module.css`, `TitleBand.module.css`, and `SidePanelRail.module.css`.
5. **Touch ergonomics in `Shell`**: show `.sizeButton` under `@media (hover: none)`, widen `ResizableHandle` hit area on `(pointer: coarse)`, and add `@media (hover: none)` fallbacks to the 4 remaining hover-only CSS modules.

---

## 3. Phone & Tablet Native WebView (iOS WKWebView & Android WebView) Parity Gaps

### 3.1 Safe Area Insets

- **Missing in `auth-layout.css`** (`packages/styles/src/auth-layout.css:7`): `.auth-page` uses fixed `padding: var(--spacing-40)` (`var(--spacing-24)` at `<= 480px`) with no `env(safe-area-inset-*)`. On iOS/Android edge-to-edge, the brand header and bottom actions collide with the notch/Dynamic Island and home indicator.
- **Missing in `Shell.module.css`, `TitleBand.module.css`, `SidePanelRail.module.css`**: breaks iPadOS WKWebView (see 2.3).
- **Android WebView edge-to-edge**: `MobileShell.module.css` relies on `env(safe-area-inset-top/bottom)`. On Android 15+ edge-to-edge WebViews, `env(safe-area-inset-*)` can report `0px` unless Capacitor's SystemBars / WindowInsets bridge injects insets or configures WebView padding.

### 3.2 Soft Keyboard Behavior (iOS WKWebView vs Android WebView)

- `apps/web/src/index.html:5` sets `interactive-widget=resizes-content` in `<meta name="viewport">`.
- **iOS WKWebView does not support `interactive-widget=resizes-content`.**
- `MobileShell.module.css:13` uses `position: fixed; inset: 0; overflow: clip;` and `Shell.module.css:9` uses `height: 100dvh; overflow: hidden;`. When the iOS keyboard opens, neither `position: fixed; inset: 0` nor `100dvh` shrinks—only `window.visualViewport.height` shrinks.
- `ModalRoot.tsx:33-53` already solves this for bottom drawers by binding `overlay.style.top = ${viewport.offsetTop}px` and `overlay.style.height = ${viewport.height}px` to `window.visualViewport` `resize`/`scroll` events.
- **Gap**: Neither `MobileShell` nor `Shell` applies `visualViewport` sizing, so **the soft keyboard covers the chat composer on iOS WKWebView** (both iPhone and iPad).
- **Capacitor wiring**: Configure `@capacitor/keyboard` (`KeyboardResize.None` on iOS so WebKit doesn't scroll the fixed document, paired with a `visualViewport` / `--keyboard-inset` CSS variable on `MobileShell` and `Shell`; on Android, verify `adjustResize` or `KeyboardResize.Native` with edge-to-edge insets).

### 3.3 Navigation & Back Button

- `packages/lib/src/backLayers.ts` (`useBackLayer`, `useBackSteps`) and `packages/app/src/shell/browserBack.ts` (`connectBrowserBack`) manage a clean LIFO stack for `Modal`, `Popover`, `SettingsLayout`, `ChangesView` sidebar, `MobileShell` chat list, and `NavHistory`.
- **Android hardware back button gap**: `browserBack.ts` only listens to `window.popstate`. In Capacitor on Android, the hardware back button triggers `@capacitor/app` `App.addListener('backButton', ...)`, which does not automatically fire `popstate` for `pushState` entries or minimize the app at root.
  - Wire `backButton` to: `if (closeTopBackLayer()) return; if (history.canGoBack) { history.back(); return; } App.minimizeApp();` (and keep `browserBack.ts` in sync so `clowdyDepth` doesn't drift).
- **iOS edge swipe**: Keep `allowsBackForwardNavigationGestures: false` in Capacitor iOS config so native WKWebView history swipe does not conflict with `useViewSwipe.ts` (one-finger left-half swipe to open the chat list).

### 3.4 Status Bar & System Navigation Bar Theming

- `packages/app/src/theme.ts:19-23` (`paintSystemBars`) only sets `meta[name="theme-color"]` to `getComputedStyle(document.body).backgroundColor` (and `theme.ts:49` calls `window.desktop?.setThemeSource`).
- **Capacitor gap**: Both iOS WKWebView and Android WebView ignore `<meta name="theme-color">`.
- Plug a native system-bars hook into `apply()` / `paintSystemBars()` in `theme.ts` that calls `@capacitor/status-bar` (`StatusBar.setStyle`, `StatusBar.setBackgroundColor` on Android) and Android navigation bar styling using the same computed `document.body` background color and `dark` boolean.

### 3.5 External Links, OAuth, Downloads, Uploads, Clipboard, Notifications, Haptics, Wake

1. **External links (`window.open` / `target="_blank"`)**:
   - Found across `openApps.ts:73`, `serverActions.ts:313`, `BrowserLinks.tsx:114`, `StarCard.tsx:55`, `AccountPage.tsx:646`, `BrowserSitePreview.tsx:133`, `TerminalView.ts:259`, `EnvironmentDialog.tsx:233`, `ProviderCard.tsx:166`, `Account.tsx:174`, `UpdateCard.tsx:40`, `LocationsSection.tsx:106`, `FolderWorkspaceDialog.tsx:262`, `DictationSetup.tsx:31`.
   - In Capacitor WebView, `target="_blank"` and `window.open` either fail silently or navigate the main WebView away from the app. Route external `http(s):` URLs through a shared `openExternalUrl()` helper that uses `@capacitor/browser` (`Browser.open({ url })`) when running in Capacitor.

2. **OAuth / Social Sign-In (`apps/web/src/SocialAuth.tsx:77`)**:
   - `SocialButtons` calls `window.location.assign(result.url)` and stores return state in `sessionStorage` (`clowdy-auth-return`).
   - Google OAuth blocks embedded WebViews (`disallowed_useragent`), and redirecting out of `capacitor://localhost` breaks `sessionStorage` / origin return.
   - Must open OAuth in `ASWebAuthenticationSession` / `@capacitor/browser` (Custom Tabs) and return via Universal Links / App Links / custom URL scheme (`App.addListener('appUrlOpen', ...)`).

3. **File Downloads**:
   - `packages/app/src/features/tasks/TaskAttachments.tsx:206-211`: `<a href={blobUrl} download={attachment.name}>.click()` fails in iOS WKWebView. Use `@capacitor/filesystem` + `@capacitor/share` when native.
   - `packages/app/src/features/chats/download.ts:98`: throws `Save is unavailable` without `window.desktop?.saveMarkdown`. Add web Blob download + Capacitor Filesystem/Share fallback.

4. **File / Photo Uploads**:
   - `Composer.tsx` and `TaskAttachments.tsx` use `<input type="file" multiple />`. Works natively in iOS WKWebView and Android WebView if `Info.plist` includes `NSCameraUsageDescription` / `NSPhotoLibraryUsageDescription` and `AndroidManifest.xml` includes media/camera permissions.

5. **Clipboard**:
   - `CopyButton.tsx:15`, `TerminalView.ts:290`, `openApps.ts:76` use `navigator.clipboard.writeText`. Provide `@capacitor/clipboard` fallback/adapter so copies work reliably regardless of WebView gesture/focus quirks.

6. **Notifications**:
   - `packages/app/src/features/notifications/notifyActivity.ts:186-190`: when `window.desktop?.showNotification` is absent, falls back only to in-app `showNotificationToast`.
   - Wire `@capacitor/local-notifications` (for foreground/backgrounded active WebSocket events) and `@capacitor/push-notifications` (APNs / FCM when app is suspended) + deep-link tap handling (`root.activity.open(projectId, chatId)`).

7. **Haptics**:
   - No haptic feedback exists in `packages/app` or `packages/components`. Adding `@capacitor/haptics` (`ImpactStyle.Light` / `Medium`) to `longPressContextMenu.ts`, `useViewSwipe.ts` snap points, and `Modal` drawer snap points will noticeably improve native feel.

8. **Wake / Resume / Network (`packages/app/src/root.ts:39-50`)**:
   - `createWebRoot` uses `attachRootWakeListeners(..., { visible: true })` (`visibilitychange` + `window` `online`).
   - Add `@capacitor/app` `appStateChange` (`isActive === true` -> `root.wake('resume')`) and `@capacitor/network` `networkStatusChange` (`connected === true` -> `root.wake('online')`) for reliable reconnection after iOS suspension or Android Doze.

---

## 4. Concrete Verification Ideas

1. **Responsive / iPad Playwright or Chromium checks (using fixture renderer on port 5300 + `apps/desktop/scripts/screenshot.ts`)**:
   - Capture and inspect `Shell` at **820 x 1180** (iPad Air 11" portrait), **834 x 1194** (iPad Pro 11" portrait), **1024 x 1366** (iPad Pro 13" portrait), and **1194 x 834** (iPad Pro 11" landscape) with `(pointer: coarse)` / `(hover: none)` emulation:
     - Open `Info`, `Changes`, `Files`, and `Tasks` tabs and verify no column clipping or horizontal overflow.
     - Open `SettingsDialog` at `768 x 1024` and `820 x 1180` and verify sidebar + content widths.
     - Verify `SidePanel` `.sizeButton` and hover-revealed row actions are visible when `(hover: none)` is emulated.
2. **Real iOS Simulator / iPhone & iPad WKWebView checks**:
   - Focus chat composer on iPhone and iPad (without hardware keyboard) and verify the composer stays above the software keyboard via `visualViewport`.
   - Test with iPadOS floating keyboard and Magic Keyboard to verify `data-screen-keyboard` toggles accurately.
   - Verify `env(safe-area-inset-*)` in portrait, landscape, and auth screens (`auth-page`).
   - Test `SocialAuth` OAuth flow, `downloadChat`, task attachment download, and external `target="_blank"` links in Capacitor.
3. **Real Android Emulator / Device WebView checks**:
   - Press hardware Back button across: open `Popover` -> open `Modal` -> `SettingsLayout` sub-page -> `MobileShell` chat list -> `NavHistory` -> root (minimizes app).
   - Verify status bar and navigation bar colors match light/dark theme switches (`theme.ts`) under Android 15 edge-to-edge.
