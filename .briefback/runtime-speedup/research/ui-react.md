# React runtime in the daily development app

Task: CLO-958, measured 26 December 2026

## Result

Production React is worthwhile independently of animation changes. In three interleaved pairs of the same built fixture workload, it used 41% less script time switching long chats and 44% less script time delivering streamed updates. This is a 1.70x / 1.79x script improvement, not 10x. Frame-paced streaming wall time stays nearly unchanged.

| Workload | React development | React production | Improvement |
| --- | ---: | ---: | ---: |
| 30 long-chat switches, script ms | 5873.71 | 3457.65 | 1.70x |
| 30 long-chat switches, main task ms | 7777.32 | 5299.94 | 1.47x |
| 30 long-chat switches, wall ms | 9075.38 | 5405.98 | 1.68x |
| 60 streamed updates, script ms | 304.72 | 170.39 | 1.79x |
| 60 streamed updates, main task ms | 825.44 | 685.46 | 1.20x |
| 60 streamed updates, wall ms | 1184.09 | 1174.47 | 1.01x |

These are medians, not sums. The per-switch script cost is 195.79 ms versus 115.26 ms. Per-update script cost is 5.08 ms versus 2.84 ms. Style/layout for switches barely changed: 1080.51/205.59 ms versus 1062.55/207.95 ms, consistent with eliminating React development overhead rather than changing geometry.

## Workload and scope

`tools/ui-react-bench.cjs` opens an isolated Electron fixture window with its own user data directory, local servers on 5408/5409, and DevTools port 9408. It creates two chats with 12 user/assistant turns apiece; every answer repeats a heading, paragraph with links and inline code, table, and TypeScript code fence three times. It alternates between those chats 30 times, then delivers 60 updates to a growing answer. Each operation waits two animation frames so React can commit and the browser can draw. All CSS animations/transitions and composer angle writes are disabled identically to isolate script cost. `Performance.getMetrics` brackets each workload; 150 ms at the end allows deferred tasks to settle. The benchmark runs development then production three times in fresh windows.

The baseline build source was revision `c545b5c3fa44cf32839a261ddf715245b921a88a`, before animation edits. Both variants were built unminified, with fixtures/debug root explicitly retained via `define: { 'import.meta.env.DEV': true }`. The development baseline retains original readable class names; the original production comparison used compact class names. Selectors/layout and source are otherwise the same. This naming difference is not a rendering optimization and the final daily app retains readable names. Other agents were using the machine, so interpret milliseconds alongside the fixed counts and interleaved pairs.

Observed files remain at `/tmp/clowdy-ui-speedup/react-results.json`, `react-bench.log`, and `react-{dev,prod}-build.log`. Frozen pre-animation builds remain under `/tmp/clowdy-ui-speedup/react-{dev,prod}/`. A standalone server serves the development baseline on `http://127.0.0.1:5396/?fixtures=static&chat=c-1`; it has no HMR.

## Implementation

`apps/desktop/scripts/dev.ts` now starts Vite with production `NODE_ENV` by default, retains `--watch` and `--minify=false`, and sets the internal `CLOWDY_DEV_RENDERER=1` marker. `apps/desktop/vite.config.ts` uses that marker to retain the app's existing development helpers and readable class names independently of React's runtime mode. Packaged builds do not set it and retain their existing compact names and fixture exclusion.

Use `CLOWDY_REACT_DEV=1 ./clowdy dev` to restore React's development warnings and development JSX runtime. This flag affects only the renderer build; daemon and Electron environment selection are unchanged. The actual development app was never started or restarted during this check.

## Repeat

From `apps/desktop`, with a real Node binary available (the agent's first `node` on PATH may be Bun's compatibility shim):

```sh
CLOWDY_DEV_RENDERER=1 NODE_ENV=development /opt/homebrew/bin/node ../../node_modules/vite/bin/vite.js build --config vite.config.ts --outDir /tmp/clowdy-ui-speedup/react-dev --minify=false
CLOWDY_DEV_RENDERER=1 NODE_ENV=production /opt/homebrew/bin/node ../../node_modules/vite/bin/vite.js build --config vite.config.ts --outDir /tmp/clowdy-ui-speedup/react-prod --minify=false
```

Then from the repository root:

```sh
node_modules/electron/dist/Electron.app/Contents/MacOS/Electron .briefback/runtime-speedup/tools/ui-react-bench.cjs
```

Keep both builds from identical source. To preserve the original pre-change baseline, choose another `CLOWDY_UI_BENCH_DIR` and matching build output directories rather than overwriting the frozen directories above.

The original pair used temporary `.mts` configs importing the unchanged desktop config, setting `define: { 'import.meta.env.DEV': true }`, `build.minify: false`, and the two output directories; commands were `NODE_ENV=development node ../../node_modules/vite/bin/vite.js build --config /tmp/clowdy-ui-speedup/react-dev.config.mts` and `NODE_ENV=production /opt/homebrew/bin/node ../../node_modules/vite/bin/vite.js build --config /tmp/clowdy-ui-speedup/react-prod.config.mts`. Both exited 0 (31.75/27.11 seconds, single cold samples, not a build-speed claim).

## Verification

- Final daily config: `CLOWDY_DEV_RENDERER=1 NODE_ENV=production /opt/homebrew/bin/node ../../node_modules/vite/bin/vite.js build --config vite.config.ts --outDir /tmp/clowdy-ui-speedup/react-daily --minify=false`, exit 0, 21.82 seconds
- Warning config: `CLOWDY_REACT_DEV=1 CLOWDY_DEV_RENDERER=1 NODE_ENV=development /opt/homebrew/bin/node ../../node_modules/vite/bin/vite.js build --config vite.config.ts --outDir /tmp/clowdy-ui-speedup/react-warnings --minify=false`, exit 0, 22.78 seconds
- Inspected both emitted bundles: daily contains `react.production.js` and `react-jsx-runtime.production.js` and no `react.development.js`; warnings contains React development and development JSX runtime; both contain the fixture debug root and readable composer CSS names
- Loaded both final configs in isolated Electron: `window.__clowdy.root` exists, selected fixture chat is `c-1`, and composer has its readable `ComposerSurface__surface__...` class; exit 0, evidence `/tmp/clowdy-ui-speedup/react-smoke.log`
- `bun run --cwd apps/desktop lint -- scripts/dev.ts vite.config.ts`, exit 0, two files checked
- No existing config/dev-script test suite was found. No new test merely mirrors the two environment conditions. The parent owns final desktop typecheck and integrated performance/screenshot checks

The final config smoke builds include concurrent UI changes and validate build-mode selection and fixture boot only. The React comparison uses the preserved pre-animation builds. No daemon or real user data was used.
