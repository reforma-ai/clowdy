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
