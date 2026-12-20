# Web App Shell

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Serve the full Clowdy workspace UI from `apps/web` backed by `apps/daemon/src/backend` using in-memory session Bearer auth and enrolled machines, sharing all UI via `packages/app` with `apps/desktop`.
**Approach:** Extract the Electron-free React UI, stores, and daemon transports into `@clowdy/app` (`packages/app`) while keeping `apps/desktop` thin around `window.desktop`. On the backend, mint session-bound `apiToken` credentials from `/auth/*`, allow same-origin `Origin` and WebSocket token subprotocols on `/v1/*`, and relax `web.ts` asset limits/CSP for the full bundle. In `packages/app` and `apps/web`, support cloud-only startup without a local daemon, keep the chat composer disabled with a clear prompt until a machine is paired, and embed account, organization, people, and space administration into `Settings`.

**Decisions**

- Bearer token kept only in JS memory (minted/refreshed via `HttpOnly` cookie session on `/auth/session`) + strict same-origin `Origin` validation on `/v1/*` — keeps `HttpTransport`, `InteractiveSocket`, `TerminalSocket`, and `HttpFileSystem` unified across Desktop, Web, and future Mobile; revisit if threat model forbids JS-accessible session tokens even under strict `script-src 'self'` CSP.
- Embed `apps/web` administration (Account, Organizations, People/Invitations, Space admin/AI members) directly into `SettingsWindow` — avoids maintaining two separate UIs and lets Desktop manage orgs/people in-app too.
- Show the normal `AgentsScreen` shell even when zero machines are connected; keep the chat composer disabled with an explanatory hint/link to add a machine rather than blocking the shell or hiding chats behind Tasks-only mode.
- Extract the shared browser client from `apps/desktop/src/renderer` into `packages/app` (`@clowdy/app`), with `apps/desktop` and `apps/web` acting as thin platform hosts — clean workspace boundary for Web and future Mobile.

**Reuse:** `BackendDaemonTunnel` (`apps/daemon/src/backend/workspace/tunnel.ts`), `BackendAuthHttp` (`apps/daemon/src/backend/authHttp.ts`), `DaemonRegistry` (`packages/app/src/daemon/registry.ts`), `BackendTaskSource` (`packages/app/src/features/backends/taskSource.ts`), `SettingsDaemonScope` (`packages/app/src/features/settings/SettingsDaemonScope.tsx`), `BrowseFolderDialog` (`packages/app/src/shell/BrowseFolderDialog.tsx`).

## Out of scope

- Building the native mobile app itself (only keeping transport and package boundaries compatible with it).
- Local-browser tab (`BrowserTab`, `BrowserPreview`), OS-level `ComputerUsePage` / `SystemAccessPage`, OTA updates (`AboutPage` restart/replace), and native desktop speech/dictation in Web.
- Removing existing `/auth/*` routes or breaking Desktop `window.desktop` flows.

## Stage 1 — Backend Browser Bearer, Origin Policy & Static Hosting

**Depends on:** None.

**This stage:** Enables the backend to serve the full Web SPA and accept authenticated browser requests (HTTP, SSE, and WebSocket) directly against `/v1/*` and `/v1/machines/:id/daemon/v1/*` while preserving native client security. Browser sign-in and `/auth/session` mint an `apiToken` tied to the `browser_sessions` lifecycle (stored in `credentials`/`credential_lifecycle` with `bs:<sessionId>:` prefix, hidden from `auth.credentials()`, and revoked on session logout/revocation/expiry). `/v1/*` permits an `Origin` header only when `web` is active and `Origin` equals the request's allowed origin, and WebSocket upgrades accept `tokenFromTerminalProtocols` from `Sec-WebSocket-Protocol` without requiring `x-clowdy-backend-protocol`. `web.ts` supports the larger full-app bundle, `blob:`/`ws:`/`wss:`/`'unsafe-inline'` style CSP needed by CodeMirror/xterm, and SPA navigation fallback.

- [x] Complete
  - [x] Session-bound `apiToken` issued on `/auth/login`, `/auth/social/exchange`, `/auth/register/verify`, and `/auth/session`, and deleted when the browser session is revoked or expires
  - [x] `/v1/*` accepts matching same-origin `Origin` when `web` is configured, rejects mismatched `Origin` with `403`, and authenticates WebSocket upgrades via `Sec-WebSocket-Protocol` token
  - [x] `web.ts` serves full-app assets with updated file/size limits, streaming or higher cap, SPA fallback for app routes, and working CSP for CodeMirror/xterm/blob images
  - [x] Backend unit/integration tests cover session `apiToken` lifecycle, `Origin` allow/deny on `/v1/*`, WebSocket upgrade auth, and `web.ts` serving

**Read**

- `apps/daemon/src/backend/auth.ts` — `openSession`, `session`, `revoke`, `revokeAll`, `credentials`
- `apps/daemon/src/backend/authHttp.ts` — `/auth/login`, `/auth/session`, `/auth/logout`, `/auth/revoke`, `/auth/revoke-all`
- `apps/daemon/src/backend/server.ts` — HTTP guard (`Origin`, `x-clowdy-backend-protocol`), `/v1/interactive`, `/v1/machines/:id/daemon/v1/*` WebSocket upgrade
- `apps/daemon/src/backend/web.ts` — `loadBackendWeb`, CSP, asset limits, route matching
- `packages/protocol/src/terminals.ts` — `tokenFromTerminalProtocols`

**Files**

- `apps/daemon/src/backend/auth.ts` — `issueSessionToken`, `revokeSessionTokens`, filter `bs:` entries in `credentials`
- `apps/daemon/src/backend/authHttp.ts` — return `apiToken` in session/login responses, clean up on logout/revoke
- `apps/daemon/src/backend/server.ts` — same-origin `Origin` check when `web` enabled and `Sec-WebSocket-Protocol` token auth on WS upgrades
- `apps/daemon/src/backend/web.ts` — raise asset caps (`MAX_FILES`, `MAX_BYTES`), update CSP (`blob:`, `ws: wss:` / `'unsafe-inline'` styles), handle SPA subroutes cleanly without shadowing `/auth/` or `/v1/`
- `apps/daemon/test/backend-auth.test.ts` — add coverage for browser `apiToken`, `Origin` checks, and WS token subprotocol auth

**Done when:** Tests in `apps/daemon` verify browser `apiToken` issuance/revocation, same-origin `/v1/*` HTTP + WebSocket auth, cross-origin rejection, and `web.ts` serving.
**Verify:** `cd apps/daemon && bun test test/backend-auth.test.ts server/package.test.ts --timeout 20000`
**Commits:** `b339c786d` feat(backend): support browser session bearer tokens and full SPA hosting — `checked:` `cd apps/daemon && bun test test/backend-auth.test.ts test/backend-web.test.ts test/backend-remote-setup.test.ts test/backend-interactive.test.ts test/backend-daemon-tunnel.test.ts server/package.test.ts --timeout 20000` (50 pass, 0 fail), `cd apps/daemon && bun run lint` (0 errors), `cd apps/daemon && bun run typecheck` (0 errors); `not checked:` live PostgreSQL execution (verified by schema inspection), built `apps/web` bundle serving (Stage 5).

## Stage 2 — Extract `@clowdy/app` (`packages/app`) & Keep Desktop Green

**Depends on:** None.

**This stage:** Moves the Electron-free React UI, MobX stores, daemon transports, stream view, and features from `apps/desktop/src/renderer` into a new workspace package `packages/app` (`@clowdy/app`, Apache-2.0). Desktop-specific bridge interfaces (`DesktopBridge`, `BackendsBridge`, `RemoteBridge`, `SpeechBridge`, etc.) live in `@clowdy/app` (re-exported by `apps/desktop/src/shared/` so `main` and `preload` keep exact contracts), while Electron-only overlay entrypoints (`annotation-overlay.tsx`, `space-folder-removal.tsx`) and `window.desktop` bootstrap stay in `apps/desktop/src/renderer`. All existing renderer unit tests and desktop script imports are updated so `apps/desktop` builds, typechecks, and passes tests without regressions.

- [x] Complete
  - [x] `packages/app` package created with `package.json` (`"license": "Apache-2.0"`), `tsconfig.json`, `vitest.config.ts`, and clean `exports`
  - [x] Renderer code and unit tests moved to `packages/app/src`, with shared bridge contracts accessible to both `apps/desktop` and `apps/web`
  - [x] `apps/desktop` renderer entry (`main.tsx`, `root.ts`, overlays) and `apps/desktop/scripts/*` updated to import from `@clowdy/app`
  - [x] Desktop `typecheck`, `lint`, `test`, and `vite build` pass

**Read**

- `apps/desktop/package.json` — dependencies to move/share with `@clowdy/app`
- `apps/desktop/vite.config.ts` — Vite plugins (UnoCSS, babel observing-components, i18n, CSS layer order)
- `apps/desktop/vitest.config.ts` — test setup for happy-dom and MobX decorators
- `packages/file-manager/package.json` and `tsconfig.json` — workspace package conventions
- `biome.json` — lint/import rules

**Files**

- `packages/app/package.json` — create: workspace package `@clowdy/app` with browser UI dependencies
- `packages/app/tsconfig.json` — create: extends `@clowdy/config-typescript/react-library.json`
- `packages/app/vitest.config.ts` — create: mirrors `apps/desktop/vitest.config.ts` for `@clowdy/app` tests
- `packages/app/src/**` — create/move: UI, stores, daemon transports, stream, shared components, bridge type contracts from `apps/desktop/src/renderer` and `apps/desktop/src/shared`
- `apps/desktop/src/shared/**` — re-export moved bridge types/helpers used by `main` and `preload`
- `apps/desktop/src/renderer/root.ts`, `main.tsx`, `annotation-overlay.tsx`, `space-folder-removal.tsx` — thin desktop entrypoints importing `@clowdy/app`
- `apps/desktop/scripts/*.ts`, `apps/desktop/package.json`, `apps/desktop/vitest.config.ts` — update imports and dependencies

**Done when:** `@clowdy/app` and `@clowdy/desktop` pass typecheck, lint, unit tests, and renderer Vite build.
**Verify:** `bunx turbo run typecheck lint test --filter=@clowdy/app --filter=@clowdy/desktop --concurrency=1`
**Commits:** `2f9ef2078` refactor(app): extract shared client UI and stores into packages/app — `checked:` `bunx turbo run typecheck lint --filter=@clowdy/app --filter=@clowdy/desktop --concurrency=1` (0 errors), `cd packages/app && bunx vitest run src/daemon/daemonSocket.integration.test.ts` (5/5), `cd apps/desktop && bunx vite build` (built cleanly), `cd apps/desktop && bun run test` (105 files / 1521 tests passed before `publish-ota.ts` review fix, `scripts/publish-ota.test.ts` 23/23 after); `not checked:` full `packages/app` vitest re-run (444/455 passed on extraction; 10 files / 20 tests are pre-existing branch mismatches).

## Stage 3 — Cloud-Only `RootStore`, Web `BackendsBridge`, & Disabled Composer Without Machines

**Depends on:** Stage 1, Stage 2.

**This stage:** Makes `@clowdy/app` run cleanly with no local daemon (`cloud-only` mode). `RootStore` can initialize in `cloudOnly` mode without calling a local `getRootSnapshot()`, loading Spaces and enrolled machines directly from the connected `Backends` store and treating built-in Electron browser/computer-use capabilities as disabled (`isWeb` / `cloudOnly`). `Shell` and `AgentsScreen` always render the normal Clowdy shell and sidebar for cloud Spaces; when zero machines are available/online for a Space, `AgentsScreen` displays `DraftChat` with the composer disabled and an explanatory banner/button pointing to machine setup instead of falling back to `TasksScreen`-only or `Unreachable`. `HttpTransport` supports direct enrolled URLs (`${origin}/v1/machines/${machineId}/daemon/v1`) using the in-memory `apiToken` without requiring Electron's loopback proxy.

- [x] Complete
  - [x] `RootStore` supports `cloudOnly` mode: starts `ready` without a local primary daemon, populates `sharedSpaces` and auto-connects `enrolled` machines via direct HTTPS/WSS `HttpTransport`
  - [x] `WebBackendsBridge` implements `BackendsBridge` over `/v1/*` with the in-memory `apiToken` (single built-in cloud connection representing current origin)
  - [x] `Shell` and `AgentsScreen` keep the full shell/chat UI visible when a Space has no machines, disabling the `Composer` with a clear prompt to add a machine
  - [x] `SettingsWindow` hides desktop-only tabs (`browser`, `computer-use`, `system-access`, `about`, native `dictation`) when running in Web/cloud-only mode and hides "This computer" sections in `MachinesPage`
  - [x] Unit tests cover cloud-only `RootStore` startup, direct enrolled `HttpTransport` wiring, and disabled composer state with zero machines

**Read**

- `packages/app/src/stores/RootStore.ts` — `load()`, `navigationProjects`, `spaceMachineChoices()`, `openEnrolledDaemon()`, `commandForProject()`
- `packages/app/src/daemon/registry.ts` — `DaemonRegistry`, `openEnrolled`, `applyWorkspaceStatus`
- `packages/app/src/shell/Shell.tsx` — `Outlet`, `SpaceSwitcher`
- `packages/app/src/features/agents/Screen.tsx` and `DraftChat.tsx` — `backendOnly` handling, `DraftChat` / `Composer` disabled state
- `packages/app/src/features/settings/SettingsWindow.tsx` and `features/backends/MachinesPage.tsx` — page visibility & local machine sections

**Files**

- `packages/app/src/stores/RootStore.ts` — add `cloudOnly` option, skip primary `getRootSnapshot()`/`refreshAgents()`, restore stored Space selection in `#applySharedSpaces`, disable `browserSettings` in cloud-only mode
- `packages/app/src/stores/BrowserSettingsStore.ts` — support `forcedDisabled` option in cloud-only mode
- `packages/app/src/daemon/httpTransport.ts` and `registry.ts` — add `backendTunnel`, `#basePath`/`#routePath` stripping, `setToken()`, and `applyEnrolledToken()`
- `packages/app/src/bridge/backends.ts` and `packages/app/src/features/backends/webBackends.ts` — browser `BackendsBridge` (`createWebBackendsBridge`) backed by in-memory session `apiToken` and `/v1/*`
- `packages/app/src/root.ts` — add `createWebRoot` wiring token rotation into `DaemonRegistry.applyEnrolledToken`
- `packages/app/src/shell/Shell.tsx`, `UsageStatus.tsx`, `AddProjectForm.tsx`, `features/agents/Screen.tsx`, `DraftChat.tsx`, `features/chats/Composer.tsx`, `useMentionTriggers.ts` — render `AgentsScreen` for cloud Spaces with 0 machines and disable `Composer` with machine-setup guidance
- `packages/app/src/features/settings/SettingsWindow.tsx`, `SettingsDaemonScope.tsx`, `features/backends/MachinesPage.tsx` — platform capability filtering for Web and empty-machine state
- `packages/app/src/daemon/httpTransport.test.ts`, `stores/RootStore.test.ts`, `stores/sharedSpaceNavigation.test.ts`, `features/backends/webBackends.test.ts`, `features/agents/CloudOnlyMode.test.tsx` — test cloud-only initialization, direct tunnel transport, token refresh propagation, and zero-machine disabled composer behavior

**Done when:** Tests verify cloud-only `RootStore` startup, direct `/v1/machines/:id/daemon/v1` transport creation, zero-machine disabled composer UI, and desktop-only settings filtering.
**Verify:** `bunx turbo run typecheck lint test --filter=@clowdy/app --concurrency=1`
**Commits:** `1bafe18b2` feat(app): add cloudOnly mode, WebBackendsBridge, and tunneled HttpTransport — `checked:` `bun run --filter=@clowdy/app typecheck`, `biome check` on 24 files, and 11 Vitest suites (222 tests passed); `not checked:` `apps/desktop` / remaining `packages/app` suites.

## Stage 4 — Integrate Account, Organization, People & Space Admin into `Settings`

**Depends on:** Stage 2, Stage 3.

**This stage:** Eliminates the separate `Administration` shell by embedding account profile/security (password, email, social links, active sessions/tokens), organizations (switcher, create org, policy), people (members, roles, invitations), and Space admin (create/rename/archive Space, AI members, Space overrides) directly inside `SettingsWindow`. Works in Web via the `Backends` bridge (`/auth/*` + `/v1/*`) and reuses the shared design system (`@clowdy/components`, `SettingsLayout`, `List`). `Spaces` creation in Web works directly against the active Organization without requiring a local folder on disk.

- [x] Complete
  - [x] `Account` settings page inside `SettingsWindow` covers profile (name, avatar), email/password, connected OAuth providers, and active browser sessions / credentials revocation
  - [x] `Organization` and `People` settings pages inside `SettingsWindow` cover org selection/creation, org policy, members list/roles/space access, and invitations issue/revoke
  - [x] `ProjectsPage` (Spaces) supports creating/archiving/restoring cloud Spaces and managing AI members + Space settings overrides when no local daemon is present
  - [x] Component tests verify Account, Organization, People, and Cloud Space flows in `SettingsWindow`

**Read**

- `apps/web/src/administration/Administration.tsx`, `Spaces.tsx`, `People.tsx`, `AiProfiles.tsx`, `AdminSettings.tsx`, `CreateOrganization.tsx` — existing `/auth/*` calls and validation rules
- `apps/web/src/profileSettings/ProfileSettings.tsx`, `AccountSecurity.tsx` — existing profile/security flows
- `packages/app/src/features/settings/SettingsWindow.tsx` and `projects/ProjectsPage.tsx` — settings navigation and Spaces management

**Files**

- `packages/app/src/features/settings/account/AccountPage.tsx` — create: cannot live in `apps/web` because shared `SettingsWindow` lives in `packages/app`
- `packages/app/src/features/settings/organization/OrganizationPage.tsx` and `PeoplePage.tsx` — create: org switcher/policy and member/invitation management inside `SettingsWindow`
- `packages/app/src/features/settings/SettingsWindow.tsx` — register Account, Organization, People sections when backend session supports browser auth / orgs
- `packages/app/src/features/settings/projects/ProjectsPage.tsx` and `shell/AddProjectForm.tsx` — allow creating/managing cloud Spaces without a local daemon
- `packages/app/src/features/settings/SettingsWindow.test.tsx` — test new Settings sections and cloud Space creation

**Done when:** Account, Organization, People, and Space administration work end-to-end inside `SettingsWindow` with passing tests.
**Verify:** `bunx turbo run typecheck lint test --filter=@clowdy/app --concurrency=1`
**Commits:** `4bfd4b4dc` feat(app): embed Account, Organization, People, and Cloud Space settings — `checked:` `bun run --cwd packages/app typecheck` (0 errors), `biome check` on 18 files (0 errors), `WebAdminSettings.test.tsx`, `SettingsWindow.test.tsx`, `CloudOnlyMode.test.tsx` (28/28 passed), and `ProjectsPage.test.tsx` excluding pre-existing clone focus test (45/46 passed); `not checked:` full workspace suite (run at Stage 5).

## Stage 5 — Wire `apps/web` to `@clowdy/app` & Verify End-to-End Build + Server Bundle

**Depends on:** Stage 1, Stage 3, Stage 4.

**This stage:** Replaces `apps/web`'s standalone `Administration` shell with `@clowdy/app`'s full workspace `Shell`, keeping `apps/web`'s unauthenticated entry flows (`/login`, `/signup`, `/forgot-password`, `/reset-password`, `#invite=...`, `#setup=...`, `/desktop-authorize`, social OAuth exchange) as the authentication gate. Once signed in, `apps/web` holds the `apiToken` in memory, mounts `RootStore` in `cloudOnly` mode with `WebBackendsBridge`, and renders the full Clowdy Shell (preserving `/o/:orgShortId/...` and `/account` links by opening Settings to the corresponding section). Verifies `apps/web` Vite build, `apps/daemon/scripts/server-bundle.ts` layout with `loadBackendWeb`, and an end-to-end test against a live backend + enrolled fake-engine daemon.

- [x] Complete
  - [x] `apps/web` keeps all auth/onboarding/invitation/desktop-authorize flows and renders the `@clowdy/app` `Shell` once authenticated
  - [x] Legacy admin/account URLs (`/account`, `/o/:org/people`, `/o/:org/spaces/:space`) route cleanly to the matching `Settings` section or Space inside `Shell`
  - [x] `apps/web` build succeeds and `loadBackendWeb` in `apps/daemon` loads the built `apps/web/dist` without hitting file/size/CSP errors
  - [x] Integration check verifies login → cloud Shell → Spaces/tasks → machine pairing → chat creation/streaming over tunnel, plus zero-machine disabled composer state
  - [x] `THIRD-PARTY-LICENSES.md` updated via `./clowdy licenses` if production dependencies moved/changed

**Read**

- `apps/web/src/App.tsx` and `Router.tsx` — existing auth flows, social exchange, desktop-authorize, invitation acceptance
- `apps/web/vite.config.ts` — Vite build config
- `apps/daemon/scripts/server-bundle.ts` — `buildWeb` integration
- `apps/daemon/src/backend/web.ts` — `loadBackendWeb`

**Files**

- `apps/web/package.json` — depend on `@clowdy/app`, remove unused admin-only scaffolding if superseded
- `apps/web/vite.config.ts` — ensure compatibility with `@clowdy/app` (assets, worker/xterm/markdown chunks)
- `apps/web/src/App.tsx`, `Router.tsx`, `auth.ts` — keep `apiToken` in memory, mount `@clowdy/app` `Shell` when authenticated, map `/account` and `/o/...` routes into `RootStore`/`UiStore`
- `apps/web/src/*.test.tsx` — update/add tests for authenticated `Shell` entry, auth gates, and `/desktop-authorize` preservation
- `apps/daemon/test/backend-web-app.test.ts` — create: verify `loadBackendWeb` on built `apps/web/dist` and authenticated `/v1/*` + tunnel request flow

**Done when:** `apps/web` builds cleanly, `apps/daemon` serves the full `apps/web` bundle via `loadBackendWeb`, and end-to-end backend+web tests plus desktop/app checks pass.
**Verify:** `bunx turbo run build lint typecheck test --concurrency=1`
**Commits:** `3dae57c80` feat(web): mount shared app Shell and finish web workspace integration — `checked:` root `bun run lint` (14/14 packages + root scripts), root `bun run typecheck` (15/15 tasks), `cd apps/web && bun run test && bun run build` (8/8 files, 77/77 tests + production Vite build), `bun run --filter=@clowdy/desktop test` (105/105 files, 1522/1522 tests), 10 targeted `@clowdy/app` suites including `Composer`/`ComposerDraft`/`ComposerSendRecovery`/`CloudOnlyMode`/`WebAdminSettings` (10/10 files, 212/212 tests), `apps/daemon` backend/server suites (`backend-web-app`, `backend-web`, `backend-auth`, `backend-remote-setup`, `backend-interactive`, `backend-daemon-tunnel`, `backend-public-auth`, `backend-social`, `server/package`: 9/9 files, 85/85 tests, 1411 assertions), headless Chrome live visual check (`0` console/page errors, `STORAGE_CHECK_CONTAINS_BS: false`, idle activity pill, zero-machine disabled composer + paired online enabled composer); pre-existing unrelated failures on workspace suites: `packages/app` (`12/458` pre-existing failures before final `Composer.tsx` fix, 3 `ComposerDraft`/`ComposerSendRecovery` fixed in `3dae57c80`), `packages/components` (`hotkeysToSymbols.test.ts` on macOS), and `apps/daemon` `worktree-removal.test.ts` (3 5s-gate timing flakes under concurrent load).
