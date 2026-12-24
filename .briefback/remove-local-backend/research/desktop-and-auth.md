# Local Backend & Desktop Auth Research

## Summary

Desktop currently boots into the workspace without authentication by launching an embedded local backend (`CLOWDY_BACKEND_LOCAL=1`) and creating a `local` connection (`This computer`) in `BackendService`. Browser sign-in (`DesktopSignIn` in `apps/desktop/src/main/backends/signIn.ts`) already supports loopback callback + verification-code polling against `/auth/desktop/start` and `/auth/desktop/poll`. Web auth uses `@clowdy/components/AuthPresentation` and `@clowdy/styles/auth-layout` for the split-screen layout with the terracotta mosaic pattern on the right.

## How It Works Currently

1. **Local backend boot:** `apps/desktop/src/main/index.ts` calls `backends.prepareLocalWorkspace()` which runs `ensureLocalBackend()` (`apps/desktop/src/main/backends/localBackend.ts`), spawning `backend.js` (bundled by `apps/daemon/scripts/bundle.ts`) with `CLOWDY_BACKEND_LOCAL=1` and `local-credentials.json`.
2. **SSH machines & direct tunnels:** `RemoteService` (`apps/desktop/src/main/remote/service.ts`) opens `ssh -N -L ... [-R ...]` via `RemoteConnection` (`apps/desktop/src/main/remote/connection.ts`). `pairDaemon` in `apps/desktop/src/main/index.ts` pairs the SSH daemon to the local backend over `-R` (`pairLocalDaemon`) and also calls `backends.enrollSshDaemon()` to pair it with the active remote backend. `WorkspaceConnection` (`apps/desktop/src/main/backends/workspaceConnection.ts`) routes workspace traffic directly over the `-L` SSH tunnel whenever `#directTargetFor()` resolves a matching live SSH connection, falling back to the backend relay only when the SSH tunnel is unavailable.
3. **Browser sign-in flow:** `BackendService.signIn()` launches `DesktopSignIn`, opens the system browser to `/desktop` consent URL with optional ephemeral loopback callback port, and persists the resulting `StoredConnection` (`connections.json`) + bearer token (`safeStorage` via `secrets.ts`).
4. **Shared Auth layout:** `apps/web/src/AuthCard.tsx` uses `@clowdy/styles/auth-layout` (`auth-page`, `auth-column`, `auth-brand`, `auth-body`, `auth-presentation`) and `@clowdy/components/AuthPresentation` (`animateAuthPresentation`).

## Constraints & Target Behavior

- **Fullscreen Desktop Login Gate:** Shown when no remote backend is signed in (including after sign-out). Must use the same split-screen layout (`auth-layout` + `AuthPresentation`), without email/password/OAuth inputs—only the brand header, heading/copy, and the browser sign-in button (`SignInButton` + waiting/code fallback + retry/error states).
- **Custom/Self-hosted Backend Access:** Supported via `CLOWDY_CLOUD_URL` (env override) plus a tiny ghost icon button positioned in the bottom-right corner over the `AuthPresentation` canvas (opening a compact dialog/popover to enter a custom server URL), keeping the login column uncluttered.
- **No `local` connection:** Remove `LOCAL_BACKEND_CONNECTION_ID`, `kind: 'local'`, `localBackend.ts`, `network.json`, `backend.js` in desktop bundle, `pairLocalDaemon`, `revokeLocalMachine`, and SSH `-R` reverse forwarding (`reverseTarget`, `relayPort`).
- **Auto-pair & Personal Space:** Once signed in (and whenever the local daemon comes ready), Desktop ensures the local daemon is paired to the active backend (`pairThisComputer`) and ensures the user's backend `Personal` Space (`POST /v1/spaces` with `{ teamId: personalOrgId, personal: true }`) exists and links `~/Clowdy/Personal` to it.
