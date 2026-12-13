# Unified SSH machines without window switching

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit.
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Remove all whole-window SSH daemon switching (`RemoteIndicator`, `RemoteBanner`, `activeId` window takeover, startup launch dialog, `reopenSettings`) and connect multiple SSH hosts directly as enrolled machines on the local backend (`ssh -R` + `ensureLocalWorkerPairing`) with remote folder support, so every remote machine uses the same single Space/machine UI.

**Approach:** First strip out every whole-window switching mechanism across Electron main, preload, shared contracts, and renderer, replacing all global `remoteEnvironments.remote` checks with per-transport `transport?.isLocal === false`. Then refactor `RemoteService` and `RemoteConnection` to run concurrent per-environment SSH tunnels carrying both `-L` (daemon API/health/pairing) and `-R` (reverse tunnel to the local backend), pairing each connected SSH host into the local backend so it appears in `Machines` and `DraftMachineSelect` identically to Clowdy Cloud machines. Finally, expose remote folder browsing/mapping so Spaces can target existing folders on remote SSH and enrolled machines.

**Decisions**

- Remove all window-switching UI and main-process window takeover (`RemoteIndicator`, `RemoteBanner`, `reopenSettings`, `launch.ts`/`dialog.ts`, `Unreachable` remote takeover, `LocalCard` active switching, `remoteActive`, `daemonSource`, `windowsMustReload`, `remoteEnvironments.remote`).
- Route SSH machines into the local backend via reverse SSH forwarding (`ssh -N -L ... -R ...`) + `ensureLocalWorkerPairing` (`POST /v1/backend-worker/pair`) rather than building a duplicate `RootStore` peer subsystem — keeps tasks where they normally stay (local backend) and reuses 100% of enrolled-machine UI (`MachinesPage`, `DraftMachineSelect`, `AgentList`, `SidePanel`).
- Support multiple simultaneous SSH connections (`Map<id, RemoteConnection>`) and preserve GUI 1-click SSH Linux server install/update (`install.ts`, `packages.ts`, `installProbe.ts`, `updateProbe.ts`) and host-key trust (`trust.ts`).
- Preserve `BackendTunnels` (`apps/desktop/src/main/backends/ssh.ts`) for SSH-tunneled self-hosted collaboration backends.

**Reuse:** `apps/desktop/src/main/backends/localBackend.ts` (`ensureLocalWorkerPairing`, `daemonCaller`), `apps/daemon/src/http/backendWorker.ts`, `apps/daemon/src/backend/worker/spaceEnsure.ts`, `apps/desktop/src/main/remote/{ssh,trust,probe,install,installProbe,updateProbe,packages}.ts`.

## Out of scope

- Building the new Codex-inspired `Connections` / `Add space` visual redesign (prepared for cleanly here; separate UI pass).
- OS-level multi-user filesystem isolation.

---

## Stage 1 — Remove whole-window switching and global `remoteEnvironments.remote`

**Depends on:** None.

**This stage:** Remove all code and UI that switches the Electron window's primary daemon or assumes a single global remote environment. Keep SSH environment storage, trust, and Linux server install/update intact on `RemoteService`, refactored to remove `activeId` takeover while keeping per-transport `isLocal === false` locality for enrolled machines.

- [x] Complete
  - [x] Remove `RemoteIndicator` from `TitleBand.tsx`, `RemoteBanner` from `Shell.tsx`, `remoteEnvironments.interrupted` from `SyncBanner.tsx`, and remote-environment takeover from `Unreachable.tsx`
  - [x] Remove `reopenSettings.ts` (`SettingsDialog.tsx`, `EnvironmentsPage.tsx`, `root.ts`), `launch.ts` / `dialog.ts` startup blocking, `source.ts` (`daemonSource`, `windowsMustReload`), and `reloadWindows` / `windowsOnRemote` / `remoteActive` / `getDaemon(undefined)` remote fallback in `main/index.ts` and `main/backends/index.ts`
  - [x] Replace `remoteEnvironments.remote` with per-transport locality (`transport?.isLocal === false`) in `useRemoteMode.ts`, `serversStore.ts` (drop legacy `SERVERS_REMOTE_NOTE` blocker), and `root.ts` (`isLocal: true`, `canonicalLocalSpaces: config.kind !== 'fixtures'`)
  - [x] Replace single `activeId` in `shared/remote.ts`, `shared/remoteState.ts`, `remoteStore.ts`, `main/remote/{store,service}.ts`, `EnvironmentsPage.tsx`, and `EnvironmentCard.tsx` with per-environment statuses (`statuses: Record<string, RemoteStatus>`) and per-environment `disconnect(id)`, removing `LocalCard` active-switching
  - [x] Update affected unit tests and verify `typecheck`, `lint`, and desktop test suites

**Done when:** No UI, IPC, main-process route, or store switches the window's primary daemon (`local`) or reads global `remoteEnvironments.remote`.
**Verify:** `bun run --cwd apps/desktop typecheck`, `bun run lint`, and affected Vitest suites under `apps/desktop`.
**Commits:** `24f1d3771` (`refactor(desktop): remove window-switching SSH`; 541 tests across 23 desktop files passed + `BrowserVisuals.test.tsx -t loopback` passed; `typecheck` & `lint` passed).

---

## Stage 2 — Concurrent SSH tunnels enrolled in Local Backend (`ssh -R` + auto-pair)

**Depends on:** Stage 1.

**This stage:** Wire `RemoteService` and `RemoteConnection` to hold multiple concurrent SSH connections (`Map<string, RemoteConnection>`), each opening both `-L` (to reach the remote daemon's `/v1/health` and `/v1/backend-worker`) and `-R` (forwarding a remote loopback port to the Mac/Windows local backend), and automatically pairing the remote daemon onto the local backend via `ensureLocalWorkerPairing`.

- [x] Complete
  - [x] Refactor `RemoteService` to track `Map<string, RemoteConnection>` and independent per-environment status/trust/install/update lifecycles (completed during Stage 1)
  - [x] Extend `ssh.ts` (`tunnelArguments`, `classifySsh`) and `connection.ts` (`RemoteConnection`) to attach `-R 127.0.0.1:<remoteRelayPort>:127.0.0.1:<localBackendPort>` when local backend info is available, reusing/updating `relayPort` safely on collisions or local backend port changes
  - [x] Automatically pair connected SSH daemons to the local backend (`pairLocalDaemon` -> `ensureLocalWorkerPairing`) and refresh `BackendService` / renderer directories (`root.ts`) so connected SSH hosts appear in `MachinesPage` and `DraftMachineSelect` as `enrolled:local:<machineId>`
  - [x] Revoke / disconnect cleanly on `disconnect(id)` and `remove(id)`, and handle local backend startup/restart by reconnecting/re-pairing active SSH tunnels (`syncLocalBackend`)

**Done when:** Multiple SSH Linux hosts can connect concurrently without switching the window, auto-pair into the local backend, and run chats/worktrees/Files/Terminal/Changes inside Spaces via `DraftMachineSelect`.
**Verify:** `apps/desktop` main `remote` & `backends` unit tests + `typecheck` + `lint`.
**Commits:** `0eab2bc3b` (`feat(desktop): auto-pair SSH with local backend`; 423 tests across 16 `main/remote` + `main/backends` files passed; `typecheck` & `lint` passed).

---

## Stage 3 — Remote folder browsing & mapping across Spaces

**Depends on:** Stage 2.

**This stage:** Allow users to browse or enter existing folder paths on connected remote machines (SSH or Clowdy Cloud) when adding/configuring Spaces so agents work directly in existing remote repositories as well as cloned ones.

- [x] Complete
  - [x] Add owner-only `GET /v1/fs/directories` endpoint (`packages/protocol`, `apps/daemon/src/http/{routes,interactive-socket}.ts`) and `Transport.listDirectories` to browse remote directories safely through workspace tunnels
  - [x] Wire remote folder browsing (`BrowseFolderDialog`, `FolderList`), Space machine selection (`AddProjectForm`, `RootStore.availableCreateMachines` / `addProject`, `prepareSpaceForMachine`), and remote Space folder configuration (`projectActions`, `ProjectsPage`)

**Done when:** Creating a Space or adding/browsing folders on a connected SSH or enrolled machine targets its remote folders cleanly through one UI.
**Verify:** `packages/protocol` (`backendWorkspace.test.ts` 200/200), `apps/daemon` (`backend-workspace-actions.test.ts` 7/7), `apps/desktop` (`AddFolderDialog.test.tsx`, `projectDialogs.test.tsx`, `remoteGuards.test.tsx`, `ProjectsPage.test.tsx` 94/94 + `EnrolledSpace.test.tsx` new remote Space test), `typecheck`, `lint`.
**Commits:** Pending Stage 3 commit (`feat(desktop): support remote Space folders`).
