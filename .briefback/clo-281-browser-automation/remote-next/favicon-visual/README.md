# Hosted favicon visual check

Actual HostedBrowserPage and existing BrowserFavicon, synthetic stream with the proven32×32 PNG from favicon-proof/icon.png. No production source changed by this fixture.

Own Vite process started from apps/desktop with CLOWDY_RENDERER_PORT=5395 and CLOWDY_VITE_CACHE_DIR=/tmp/clo1017-favicon-visual-cache, command node ../../node_modules/vite/bin/vite.js --config vite.config.ts. Hidden Electron existing screenshot runner invoked through shoot.mjs. Run from repository root:

```sh
bun .briefback/clo-281-browser-automation/remote-next/favicon-visual/shoot.mjs 650
bun .briefback/clo-281-browser-automation/remote-next/favicon-visual/shoot.mjs 320
bun .briefback/clo-281-browser-automation/remote-next/favicon-visual/shoot.mjs 650 omit
```

All three screenshot commands exited0.

Inspected favicon-650.png, favicon-320.png, favicon-650-omit.png with view_image. Terracotta raster icon appears in existing tab at14×14 CSS pixels at both650px/320px viewport widths, natural source32×32. Normal/narrow toolbar remains intact. Second frame omitting favicon removes the image and displays existing muted diamond placeholder; acknowledgement sequence2 is recorded. Icon src is data:image/png;base64, never an origin URL. No favicon-origin network request is involved in this fixture.

Limits: synthetic stream directly supplies metadata, so this verifies actual component presentation/field omission, not daemon retrieval or real relay correlation. Production helper/credentials proof belongs to the separate daemon proof. Fixture's Auto response is synthetic and does not resize Chromium; no sizing claim here.

Stopped exact own Vite command session with Ctrl-C, exit130. Hidden Electron processes exited0. No live app/devices/Docker or production source changes. Initial fixture creation used wrong working directory and failed; empty own directories removed before correct creation. No screenshots from that attempt.
