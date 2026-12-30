# Embedded browser

**Status:** verified 2026-12-30 @ fc03143dc

The Electron browser keeps local tabs under their Space and uses a persistent
local browsing profile. Native tabs shown from another device have a separate route and
in-memory profile under [DeviceBrowsers](../../apps/desktop/src/main/browser/deviceBrowsers.ts).

- [BrowserViews](../../apps/desktop/src/main/browser/browser.ts) owns native
  tab views and their visibility. [BrowserSessionStore](../../apps/desktop/src/main/browser/browserSessionStore.ts)
  saves eligible URLs, titles, and selection with encryption from the desktop.
  It skips the write when encryption is unavailable.
- Import is an explicit local action.
  [BrowserImportService](../../apps/desktop/src/main/browser/browser-import/service.ts)
  discovers supported sources and imports cookies into the local Clowdy profile.
  Source availability depends on the platform and access to the original profile
  and its keys. Chromium and Firefox can also supply supported first-party
  site storage. The service handles readable Firefox profiles on macOS and
  Windows, and checks Chromium profiles and Safari on macOS. Keep source
  discovery and import outside device and hosted profiles.
- Agents drive the built-in browser through `clowdy computer js`. The
  [Computer Use guide](../../packages/system-skills/skills/computer-use/SKILL.md)
  describes the JavaScript entry point. The
  [browser history recorder](../../apps/daemon/src/runs/browser-history.ts)
  publishes the browser actions shown in chat.
- Use the [desktop browser guide](../../apps/desktop/AGENTS.md) for native
  view and agent controls. The [import check](../../apps/desktop/scripts/check-browser-import.ts)
  exercises profile import with a desktop fixture.
