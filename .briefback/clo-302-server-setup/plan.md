# Install a Linux server from Clowdy

> Keep stages open until their checks, review and commit are complete.

**Goal:** Install and update a compatible Linux server from Settings without a source checkout, and verify the full SSH setup flow.

**Approach:** Publish signed server packages alongside desktop bundles. Refuse updates when active runs are reported or health is unknown. Connect the setup UI to SSH discovery, installation and status through the checked desktop bridge.

## Decisions

- Publish Linux x64 and arm64 packages through GitHub Releases, selected for the running desktop bundle.
- Authenticate package metadata using the existing release signing key and verify package bytes before installation. Keep packages for older runnable bundles.
- The machine form accepts `user@host` and an optional port; the setup explains key-only SSH without interactive prompts, offers installation or manual instructions, and shows status and version.
- Direct connection authentication and encryption was evaluated in CLO-331 and canceled under the KISS constraint. SSH is the supported remote path.
- Installation and updates of coding agents belong to separate Providers work. Cross-machine spaces and the selectable main daemon need separate design.

## Stage 1 — Publish compatible packages

**Depends on:** None.

Build signed, versioned server archives for both supported architectures with the matching published desktop bundle, including bootstrap releases. Supply a verification contract for the app and keep older artifacts.

- [x] Release automation publishes matching archives and signed metadata without replacing unrelated assets.
- [x] Tampered or incompatible metadata and archives are rejected.

**Files:** `.github/workflows/release-ota.yml`, `.github/workflows/release-shell.yml`, `apps/desktop/scripts/publish-ota.ts`, `apps/desktop/scripts/bundle.ts`, `apps/desktop/src/main/bundleManifest.ts`, `apps/daemon/scripts/server-bundle.ts` and focused tests. Add a server-specific manifest module if the bundle schema cannot express it.

**Verify:** Run affected release and manifest tests and a dry-run build for both Linux targets; do not publish.
**Commits:** `9d054e7f` — signed server packages; checked: 47 focused tests, desktop typecheck and scoped Biome. Independent review built both targets, checked deterministic hashes and simulated publication. Actual GitHub publication, full platform installer release and installation on Linux remain unchecked.

## Stage 2 — Check for active chats before upgrade

**Depends on:** None.

Check the daemon for active runs before upgrading and again just before restarting. Refuse when active runs are reported or the state cannot be established. The user accepts a race with newly started chats; no atomic maintenance protocol or automatic crash recovery is required.

- [x] An ordinary update refuses a reported active run or unknown health, and same-version installation does not restart.
- [x] A database backup is made before switching, and failure gives actionable recovery instructions.

**Files:** `apps/daemon/src/commands`, `apps/daemon/src/runs`, `apps/daemon/src/http`, `apps/daemon/server/ctl.ts`, `apps/daemon/server/clowdy-server.sh` and focused tests; protocol changes in `packages/protocol/src` only as needed.

**Verify:** Run daemon and server tests, including active, idle, unknown-health and backup failure paths on a disposable Linux host.
**Commits:** `0faa8ddd` — first-install guard and simple active-chat checks; checked: 52 shell/ctl tests, daemon typecheck, independent packaged Linux user-systemd review and an integrated Electron-to-Linux update.

## Stage 3 — Install and manage a server in Settings

**Depends on:** Stage 1 for setup development; Stage 2 for integrated upgrade and completion.

Add the missing checked IPC and SSH setup flow, using the desktop's trusted hosts and the verified package contract. Distinguish a missing installation from an unhealthy or unreadable daemon. Preserve existing local and remote data while switching.

Develop the setup flow in parallel with Stage 2 using the update-only installer contract. Verify the combined flow after both parts are ready.

- [x] Add, connect, trust, install, retry, show version and update from Settings; show actionable errors and progress. Same-version installation is a no-op.
- [x] Keep SSH open without requiring interactive passwords; manual setup is available through a maintained instruction link.
- [x] Check current, wrong-architecture, unavailable, changed-host-key and active-run cases.

**Files:** `apps/desktop/src/main/remote`, `apps/desktop/src/main/ipc.ts`, `apps/desktop/src/preload`, `apps/desktop/src/shared/remote.ts`, `apps/desktop/src/renderer/features/remote`, `apps/daemon/server/README.md` and focused tests.

**Verify:** Run desktop lint, typecheck and affected tests; exercise the UI with a disposable Linux host and isolated desktop profile, including disconnect/reconnect and update refusal. Build and inspect a candidate without touching the running app.
**Commits:** `41b01cb9` — desktop first-install flow. `95d9c313` — server update in Settings. Checked: 513 affected desktop tests, typecheck and scoped Biome; independent Electron-to-Linux tests passed first install, active-chat refusal and update with throwaway-signed packages.

**Polish:** `5a8c7bfc` — removed a duplicate action and improved server status copy and formatting. Visually checked add, trust, installation, connection and update states in an isolated renderer; 75 focused tests passed.

**Remaining limits:** A local process may capture the tunnel port and token during reconnect (CLO-301). The full project gate failed filesystem watch tests on this Mac; investigation is tracked in CLO-347. Public release publication and Linux x64 installation were not exercised.
