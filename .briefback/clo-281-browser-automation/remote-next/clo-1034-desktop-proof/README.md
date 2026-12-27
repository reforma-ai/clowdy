# CLO-1034 Desktop startup check

One case passed with 12 assertions against a built macOS Desktop app in an isolated profile. Its actual renderer mounted at the application origin. The fixture then used the real preload and the main process's trusted IPC handlers to open the workspace connection and select the active panel context. The workspace binding advertised turn pinning. A normal Cloud chat turn reached a native tab through the real controller and worker tunnel. Revoking the fixture's credential ended the browser execution, and a subsequent read failed.

This test substitutes safe storage only in the disposable build so fixture credentials stay in its temporary profile. It does not use the system keychain or an existing Clowdy profile. The panel context is set by the test through the real bridge. The controller is enabled by the macOS startup change. Direct SSH retry behavior is covered by the [companion implementation check](../clo-1034-direct-proof/README.md).

## Repeat

Use an isolated checkout of `d7ff1e4ad`. The manifest `source.sha256` records the product files before the fixture storage substitution. Apply `fixture-storage.patch` in that checkout only. Copy `clo1034-full-app.cjs` to `apps/desktop/` and set the isolated Desktop package's `main` to `clo1034-full-app.cjs`. Install or copy the workspace dependencies, generated icons and matching Electron runtime.

From `apps/desktop`, run `bun -e 'import { buildMain } from "./scripts/main-bundle"; await buildMain("dist")'`. Build the renderer with `CLOWDY_DEV_RENDERER=1 NODE_ENV=production node ../../node_modules/vite/bin/vite.js build --config vite.config.ts --outDir dist/renderer`; from this package the configured Vite root puts it at `src/renderer/dist/renderer`. Copy `clo1034-full-app.local.test.ts` to `apps/daemon/test/` and run `bun test test/clo1034-full-app.local.test.ts --timeout 40000` from `apps/daemon`.
