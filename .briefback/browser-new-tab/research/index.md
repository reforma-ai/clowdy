# Browser new tab and address bar

CLO-1022 covers the new tab and address bar in the Browser panel. The local and routed native viewers share `BrowserTab.tsx`. The hosted viewer in `HostedBrowserPage.tsx` uses the same launch entries on its empty page. Launch entries come from the current place via `useServers` and carry existing preview, run, stop and edit actions. Native browser states provide selected page URLs, titles and icons. Hosted frames supply URLs and, where available, icons. Back and Forward stay in the browser's own navigation history.

The existing launch menu and list controls cover project configuration. Renderer state can offer recent pages in both viewers without a daemon migration or storing sensitive URL paths and queries on disk. A native panel screenshot can be checked in the Electron fixture renderer using simulated browser state and launch entries. Tests should cover which pages are offered and what a suggestion opens.
