# Embedded browser research

Snapshot: 2026-12-04. Investigates a desktop browser panel, browser link routing, Electron integration and precedents for later agent control and element selection.

A separate, sandboxed Electron `WebContentsView` per tab fits Clowdy's existing trust boundary and gives native Chromium navigation, forms, storage and page input. Its native position and visibility must track the renderer's panel geometry, other tabs and overlays. It is not a DOM element and cannot automatically sit beneath a React dialog. The current global navigation lock applies to every web contents, so browser pages need explicitly scoped handling without weakening the trusted app window. A persistent browser-only session keeps website cookies separate from the app's session.

[Clowdy architecture](clowdy.md) traces the existing panel, link and security paths. [External implementations](landscape.md) compares BB and Orca with Electron's APIs and summarizes future integration.

Important entry points: `apps/desktop/src/main/index.ts`, `security.ts`, `ipc.ts`, `src/shared/bridge.ts`, `src/preload/index.ts`, `src/renderer/features/sidePanel/SidePanel.tsx`, `SidePanelRail.tsx`, `panelOrder.ts`, and `src/renderer/stores/UiStore.ts`. BB: [browser view manager](https://github.com/get-bb/bb/blob/main/apps/desktop/src/desktop-browser-view.ts); Orca: [browser overview](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/browser/overview.mdx).

Open questions: session restoration policy and browser permissions; how Clowdy will expose saved pages to agents without exposing every signed-in tab; how remote workspaces route localhost; handling native views during dialogs, window resizing, animations and renderer reload; OAuth popup compatibility and downloads. Electron's embedded Chromium does not itself provide every feature of a full Chrome installation, such as its password manager and extension ecosystem.

Coverage: source and official documentation only. No real Clowdy, BB or Orca browser flow was run. Windows, packaged app behavior, site compatibility, permissions, uploads, downloads, media, OAuth and remote host networking remain unverified. Existing research in `.briefback/clo-281-browser-automation/research/` covers agent automation separately.
