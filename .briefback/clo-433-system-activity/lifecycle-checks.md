# Isolated application lifecycle and IPC check

CLO-433, 2026-12-09. Production main/preload and renderer built from the dedicated worktree (uncommitted stage 1), base 09f0e695e. No commits, main checkout changes, or running-app restarts.

## Candidate and isolation

Candidate: `/tmp/clowdy-stage1-app`, profile `/tmp/clowdy-stage1-profile`, daemon data `/tmp/clowdy-stage1-daemon`. The wrapper requires the actual bundled main entry. It observes Electron native menu objects and window creation, without adding production test APIs. The wrapper appends `?fixtures=static` to the main app URL and makes the existing synchronous get-daemon bridge return null, so the actual preload/renderer use fixture data. All native activity IPC handlers and window lifecycle hooks are production code. Other bootstrap services use the disposable daemon/profile.

Build commands (from dedicated worktree):

```sh
bun -e "import {buildMain} from './apps/desktop/scripts/main-bundle.ts'; await buildMain('/tmp/clowdy-stage1-app/dist')"
NODE_ENV=development bunx vite build --config apps/desktop/vite.config.ts --outDir /tmp/clowdy-stage1-app/renderer
CLOWDY_DATA_DIR=/tmp/clowdy-stage1-daemon CLOWDY_RENDERER_DIR=/tmp/clowdy-stage1-app/renderer CLOWDY_BUN=/opt/homebrew/bin/bun CLOWDY_DAEMON_ENTRY="$PWD/apps/daemon/src/main.ts" env -u ELECTRON_RUN_AS_NODE node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /tmp/clowdy-stage1-app
```

Wrapper: `/tmp/clowdy-stage1-app/candidate.cjs`. Logs: `/tmp/clowdy-stage1-run.log`, diagnostic debugger run `/tmp/clowdy-stage1-payload2.log`. Builds and candidate exits 0; UI navigation is assessed separately below and must not be called passed merely because the harness exited 0.

## Observed passes

- The actual publisher created a real Tray after persisting the independent opt-in and reloading. Fixture summary: 7 working, 1 attention, 1 draft (the fixture's persisted composer draft).
- `BrowserWindow.close()` retained the same webContents id and hid the window, without destroying it.
- The hidden renderer invoked the actual preload bridge with a valid snapshot; native title changed to the requested counts.
- Invalid snapshot version rejected with `Invalid activity snapshot`.
- A separate hidden BrowserWindow with actual preload on an untrusted data origin was rejected with `Untrusted activity sender`.
- Disabling through the actual native activity IPC destroyed the Tray. Disabling while hidden closed the retained window, and app activation reopened it.
- Invoking the actual native menu item's callback revealed the window and selected chat `c-1` in renderer UI state.
- Invoking the actual native `Quit Clowdy` item completed the app's quit flow; the Tray was destroyed by `will-quit`.

## Navigation blocker diagnosis

The selected chat screen became blank, so complete visible navigation was initially **failed**. The exception also occurs on opening the persisted selected chat on candidate startup, before a native menu action.

Debugger inspection of React's lazy initializer found `_status: -1` and `_result` equal to a React memo object (`compare: null`) instead of a function. The lazy construction stack points to the Loader module in the PanelStates chunk. The emitted code is `lazy(observer(async () => { ... function Mark() { return JSX } ... }))`.

Source: `packages/components/src/Loader/Loader.tsx`. The desktop's observing-components Babel plugin wraps the async lazy factory because it contains the nested Mark component's JSX. React.lazy then receives an observer result instead of its required callback. This is a shared Loader compilation problem, rather than a missing fixture field or incorrect chat target. The original `ioInfo is not a function` name is React's lazy initializer local variable. The built renderer reports the same failure as `r is not a function`.

## Limits

This checks actual app window hooks, preload and main activity IPC with fixture data. It does not validate real agent work delivery, remote daemons, packaged signing, browser import cancellation during quit, native scrolling, hardware menu clicking or the visually rendered macOS menu bar. The disposable candidate lacks native scroll.node, producing an expected unrelated native-scroll warning. The final candidate includes the parent's exact brand icon revision.


## Final fix and rerun

The parent explicitly authorized a narrow Loader fix. Hoisted the async factory to lowercase `loadLottieMark` and passed that function to `lazy`; the nested `Mark` component retains JSX. Babel inspection now emits an ordinary async factory and wraps only the nested Mark with observer. No runtime contract or animation behavior changed. Scoped Biome passed, exit 0. This is a production source fix in `packages/components/src/Loader/Loader.tsx`, left uncommitted for the parent.

Rebuilt main/preload (including exact brand template asset) and renderer, both exit 0, and reran the strict candidate. Final log `/tmp/clowdy-stage1-final.log`, exit 0. Actual native menu selection now selected exactly `c-1`, made the window visible, and rendered a live screen with 1,108 descendants under #root and no page errors. Close retention, valid hidden IPC, invalid version rejection, untrusted-origin rejection, disabling and closing the retained window, reactivation and explicit native menu Quit cleanup all passed again. This supersedes the initial failed navigation acceptance above.

The wrapper invokes native MenuItem callbacks programmatically, not by hardware pointer. It intercepts only daemon discovery for the fixture renderer, not native activity IPC or lifecycle handlers. Thus real daemon event delivery remains outside this candidate's coverage. Native hardware scrolling is outside scope; missing scroll.node produced an unrelated startup warning. The disposable daemon was stopped with `CLOWDY_DATA_DIR=/tmp/clowdy-stage1-daemon bun run --cwd apps/daemon stop` after the check.
