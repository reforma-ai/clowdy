# Embedded browser

**Goal:** Browse websites in Clowdy's right rail, choose where app links open and import supported browser data.

**Approach:** Run each tab as a sandboxed native Chromium view in a separate persistent session. The trusted renderer controls views through checked IPC and supplies panel geometry; main owns navigation, site privileges, cookie import and lifecycle.

**Decisions**

- Keep the existing external-link default and offer an internal preference. Localhost refers to the desktop machine.
- Place tabs above the address bar and align the close control with the other panels. Retain tabs across panel hides, renderer reloads and app restarts; encrypt restorable URLs and load background pages only when selected.
- Open ordinary `_blank` links as tabs. Small popup windows have their own address bar and retain their opener for sign-in flows.
- Allow normal web navigation, uploads and downloads, and ask before granting site permissions or sharing a device. Hide native views when an app overlay covers them.
- Import supported browser data only after an explicit action, into the browser session. Never convert partitioned cookies into unpartitioned cookies. Chromium site storage is limited to visited first-party origins and its LevelDB backend; Firefox storage has additional origin restrictions. Explain that some data cannot be imported and some sites use device-bound data.
- Keep agent control, local-file integration and element capture for later research; `CLO-281` already tracks browser automation.

**Reuse:** `lockNavigation` and trusted-sender checks for the app boundary; `SidePanel`, `TabStrip`, `panelOrder`, and `ProjectUi` for panel placement; existing settings and desktop bridge patterns; BB's MIT-licensed cookie readers with attribution.

## Stage 1 — Browser and data import

**Depends on:** None.

**This stage:** Implement the browser session, native views, popup chrome, panel controls, link setting and supported data import as one integrated outcome. The original two-stage boundary was combined because the import setting and browser share the same bridge and session, and the first stage would otherwise expose an unfinished import action.

- [x] Complete
  - [x] Native sessions, navigation, tabs, context actions and lifecycle
  - [x] Panel, tabs, address field, popup controls and link preference
  - [x] Permissions, downloads, overlays and error handling
  - [x] Explicit import of supported data, with source-specific errors and attribution
  - [x] Focused tests, independent review and real Electron flows

**Files**

- `apps/desktop/src/main/browser.ts`, `browserPopup.ts` and `browser-import/` — create: native view lifecycle, popup chrome and isolated import readers
- `apps/desktop/src/main/index.ts`, `security.ts` — session integration, navigation and checked IPC
- `apps/desktop/src/shared/browser.ts`, `bridge.ts`, `apps/desktop/src/preload/index.ts`, `browserPopup.ts`, `apps/desktop/scripts/main-bundle.ts` — browser and popup bridges
- `apps/desktop/src/renderer/features/sidePanel/`, `apps/desktop/src/renderer/stores/UiStore.ts` and `apps/desktop/src/renderer/shell/Shell.tsx` — panel placement and link routing
- `apps/desktop/src/renderer/features/browser/` and `apps/desktop/src/renderer/features/settings/SettingsWindow.tsx` — create browser controls, link and import settings
- `NOTICE`, `scripts/licenses-extra.md`, `THIRD-PARTY-LICENSES.md` — BB attribution
- `.briefback/embedded-browser/research/`, `import-research/` — sources and limits

**Done when:** The browser, configured links, popups and supported import work together in the desktop app, with isolation and user-visible failures, and the integrated result is checked and reviewed.
**Verify:** Focused desktop tests, desktop lint and typecheck, plus isolated Electron flows covering navigation, tabs, resizing, overlays, permissions, uploads, downloads, popups, link routing and synthetic imports. Record platform and packaged-app gaps.
**Commit:** `340af3ab`

**Verification:** Desktop lint and typecheck passed, as did 173 focused tests and isolated Electron browser and import checks. An isolated macOS app restored encrypted tabs after restart and exercised ordinary new tabs and small popups. The broader desktop suite still has 19 failures: 18 reproduced on the unchanged baseline, and the remaining failure passed in isolation. It also reported an intermittent Shiki teardown rejection. Real browser profiles, operating-system prompts and hardware, Windows and packaged builds were not checked.
