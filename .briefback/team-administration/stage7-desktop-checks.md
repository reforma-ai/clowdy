# Stage 7 desktop administration navigation

Baseline: `e489611242a77473ada6264b1fc146941b43b1fc` on
`kachurun/desktop-manage-backend-and-space-links`. Checks below cover that
revision plus the Stage 7 desktop changes committed with this record.
The canonical plan remains parent-owned.

Backends Settings keeps connection and account controls and adds Manage backend.
Shared preferences retain their native editors and add Manage Space and Manage
Organization. The main process accepts connection and scope IDs, verifies current
backend and account identity and reads the requested scope before opening only
the saved origin. Routes follow `/?organization=ID&page=space&space=ID` and
`/?organization=ID&page=overview`. No account credential enters the link.
The automatic local backend has no web assets, so its actions are disabled with
a native-settings explanation and main refuses it. Offline actions are disabled;
verification failures appear through the existing error toast.

Verification on macOS, December 8, 2026:

- Built missing generated icon artifacts with `bun run --cwd packages/icons build`
- `bun run --cwd apps/desktop test -- src/main/backends/service.test.ts src/main/backends/ipc.test.ts src/main/backends/signIn.test.ts src/renderer/features/backends/SharedPreferences.test.tsx src/renderer/features/backends/BackendsPage.test.tsx src/renderer/features/backends/sharedSpaceDirectory.test.ts`: exit 0, 97 tests
- `bun run --cwd apps/desktop typecheck`: exit 0, renderer/main and script types
- `bunx biome check` over the 12 changed desktop files: exit 0
- `git diff --check`: exit 0
- Separate reviewer fixed connected-local routing, mismatched account identity and
  malformed Organization responses; 50 service/IPC tests and typecheck passed
- Main-process tests exercise same-named registered backends, exact Space and
  Organization routes, credential-free links, unknown connection refusal, changed
  backend/account identity, refused access and unavailable/connected-local refusal

Hidden disposable Electron used this worktree's Vite server on 127.0.0.1:5279
and `?fixtures=static`, with temporary user data. No running application or real
backend data was touched. `bun apps/desktop/scripts/screenshot.ts --url
'http://127.0.0.1:5279/?fixtures=static' --out /tmp/clowdy-stage7-backends.png
--width 1200 --height 850 --eval
'window.__clowdy.root.ui.openSettings("backends")' --delay 1000` exited 0.
Inspected the image: compact rows retained sign-in/status controls; remote Manage
backend enabled, local and unavailable actions disabled. A MobX fixture warning
was printed. Attempting shared Space navigation through openProjectSettings with
the directory's exact key exited 1 with `ioInfo is not a function`; that visual
flow remains unverified. Screenshot at `/tmp/clowdy-stage7-space.png` is not pass
evidence. Unit coverage of native shared preferences remains green.

Remaining: shared Space and same-name Electron visuals, actual OS browser delivery,
Windows, packaged/TLS navigation and authenticated browser sessions. Native
identity does not advertise remote web availability: a registered remote backend
without web assets can still open its root, where the browser reports failure.
No full suite was run. Initial checks failed on absent generated icons; after
building them, focused tests and types passed.

## Administration availability follow-up

Follow-up based on `627e6a198451c54313cd425193895382b0c34e6d`, with the
four desktop main files committed alongside this addendum. Main now issues a
credential-free HEAD request to `/` on the verified saved origin, uses the saved
certificate authority, times out after eight seconds and follows no redirects.
Only HTTP 200 with HTML content enables opening. Missing assets, refusals,
redirects and unavailable pages produce an explicit no-web-administration error;
transport errors report that administration cannot be reached. Local automatic
backend behavior and existing native request/sign-in contracts are unchanged.
No backend/protocol capability or minimum-version requirement was introduced.

Independent review passed. Service/IPC/probe checks passed 56 tests (exit 0),
including no browser opening for missing, refused, redirected or offline roots.
Desktop typecheck and four-file scoped Biome passed; diff check passed. Tests
also prove the probe carries no Authorization header and remains at HEAD `/`.
TLS certificate behavior has not been exercised against a live TLS fixture.

The shared Settings visual blocker was investigated with disposable Electron:
`window.error` recorded `TypeError: ioInfo is not a function` from React's
`lazyInitializer`, at optimized `react-4hkZzRew.js:270`, with resolveLazy and
beginWork in react-dom. Actual openSettings('projects') followed by
openProjectSettings with the directory's stable key failed before Manage Space
rendered. `/tmp/clowdy-stage7-debug.png` and the emitted stack are failure
evidence only. A separate production Vite build could not expose the development
console hook, so was not counted. An isolated `NODE_ENV=development bunx vite
build --config apps/desktop/vite.config.ts --mode development` succeeded; its
preview on port 5280 reproduced the lazy initializer failure (`r is not a
function` after bundling), with no Manage Space text and a blank root. The built
screenshot `/tmp/clowdy-stage7-built-space.png` is also failure evidence only.
Build logs remain under `/tmp/clowdy-stage7-*-build.log`; they include existing
CSS processing/chunk warnings. The source React initializer calls
`payload._result()`; the runtime result is not callable. The producer of the
invalid lazy payload remains unidentified. No React/dependency, shared-component
or unrelated product changes were made to mask it.

Same-named shared Spaces could therefore not be visually accepted. Exact-route
and same-named backend tests remain green, but cannot substitute for that flow.
The running app and real backend data were not touched; all windows had isolated
temporary user data. Parent must resolve the renderer lazy-payload blocker or
carry this explicit acceptance gap before marking Stage 7 complete.

## Shared Space Settings renderer: root cause and visual acceptance

Revision `bf84cb48f` on `kachurun/diagnose-shared-space-settings-renderer`, macOS,
December 8, 2026. No product code changed: the failure came from how the earlier
checks started Vite, not from Stage 7, the fixture or the shipped builds.

Cause: `vite.config.ts` runs `babel-plugin-observing-components`, whose
`shouldProcessFile` accepts only files under `process.cwd()`. Started from the
repository root (`--config apps/desktop/vite.config.ts`), it also processes
`packages/components`. In `Loader.tsx` the `lazy(async () => …)` factory declares
the JSX component `Mark` inside it, so the plugin takes the factory for a component
named `LottieMark` and emits `lazy(observer(async () => …))`. React's lazy payload
then holds a memo object (`$$typeof`, `type`, `compare`) instead of a factory, and
`lazyInitializer` throws `ioInfo is not a function` (`r is not a function` when
minified). Shared Space Settings shows `Waiting` (a `Loader`) until its first read,
so it was the first screen to mount one; Backends Settings had already loaded.
`scripts/dev.ts` and `scripts/bundle.ts` (OTA and packaged) run Vite from
`apps/desktop`, where the plugin skips `packages/`. The user's current
`dist/renderer` (read only) has the unwrapped `lazy(async () => …)`. `apps/web` is
built from its own folder by `server-bundle.ts`. The trap is now in
`apps/desktop/AGENTS.md`.

Evidence, each Vite with its own cache under `/tmp/clo677-diag`, hidden Electron
through `scripts/screenshot.ts`, `?fixtures=static`, temporary profiles:

- Dev server started from the repository root (port 5344): opening Design team
  Website exited 1 with `ioInfo is not a function` and an empty root
- `NODE_ENV=development vite build --mode development --minify false` from the
  repository root: the chunk reads `LottieMark = lazy(observer(async () => …))`.
  A disposable copy of React's `lazyInitializer`, instrumented to record
  invalid payloads, recorded `_status -1` and a memo `_result`. React's
  `_ioInfo.debugStack` names the `lazy()` call in `PanelStates-*.js:15`
  (`Loader`). The same build run from `apps/desktop` emits
  `lazy(async () => …)`, and its preview passed the flow (exit 0, Manage Space
  shown). Only the working directory differed.
- Dev server started from `apps/desktop` (port 5341): every flow below exited 0
  with no page errors. The only console warning is the existing MobX strict-mode
  note on `UiStore.windowFitsHalf`.

Acceptance on the dev server started from `apps/desktop`. Each flow opened Settings
> Spaces and pressed the real Configure button of the row. A spy replaced the fixture
bridge's `openAdministration`, which refuses in fixtures, to record calls:

- Spaces list, 1200×850 light: two rows named Website, This computer and
  Design team, with distinct Configure labels
- Design team Website, 1440×900 light and 960×700 dark: key
  `["team","backend_team","user_max","space_site"]`; Manage Space and Manage
  Organization enabled; pressing them called
  `openAdministration('team', {organizationId: 'team_design', spaceId: 'space_site'})`
  and `openAdministration('team', {organizationId: 'team_design'})`
- This computer Website, same Space ID, 1440×900 light: key
  `["local","backend_local","user_max","space_site"]`; both actions disabled with
  "Use the settings on this computer"; no call
- Native editors intact on both: AI members, Your preferences, Space preferences
  (Admin only on the team Space) and Team policy; the dialog holds 3 text fields
  and 9 selects; a capture scrolled to Space preferences shows them
- Screenshots, inspected: `/tmp/clo677-diag/accept-list-1200-light.png`,
  `accept-team-1440-light.png`, `accept-local-1440-light.png`,
  `accept-team-960-dark.png`, `accept-team-editors-1200-light.png`

Checks at this revision: the seven focused suites (`service`, `ipc`, `signIn`,
`administration`, `SharedPreferences`, `BackendsPage`, `sharedSpaceDirectory`)
passed 103 tests (exit 0); `bun run --cwd apps/desktop typecheck` exit 0.

Not checked: the OS browser opening and the web page it reaches, TLS, Windows and
the packaged app. The whole-interface Opus review remains Stage 8. Note for that
review: Manage Space, Manage Organization and Configure show as plain text with no
fill at rest (the `filling` secondary button).
