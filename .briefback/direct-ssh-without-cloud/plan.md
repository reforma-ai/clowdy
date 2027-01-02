# Direct SSH Without Cloud & Devices Rename Plan

## Tracked Tasks
- Epic: `CLO-1343` — Support direct SSH devices without Cloud and rename Cloud & Devices to Devices
- Stage 1: `CLO-1344` — Rename Cloud & Devices to Devices
- Stage 2: `CLO-1345` — Direct SSH daemon bridge and main-process routing
- Stage 3: `CLO-1346` — Direct SSH renderer sessions, Spaces, settings, and connect dialog (depends on `CLO-1345`)

## Settled Decisions
1. **Direct SSH works without Cloud:** Signed-out desktop users can add SSH hosts in the Connect device modal (no Cloud sign-in gate on the SSH tab) and use connected SSH daemons directly for Spaces, chats, files, terminals, browser tabs, and device settings. If the user signs into Cloud (or a self-hosted backend) later, the SSH host continues to auto-pair into the backend and hands off cleanly to the paired enrolled route without duplicate devices or sessions.
2. **Rename Cloud & Devices to Devices:** After moving the Cloud account card to Account, rename Settings > Cloud & Devices to Devices across `en` (`Devices`), `es` (`Dispositivos`), and `ru` (`Устройства`), plus CLI/docs/tests.

## Shared Contracts
- Canonical SSH daemon ID in `packages/app/src/bridge/daemons.ts`:
  - `sshDaemonId(environmentId: string): string` -> `ssh:${environmentId}`
  - `parseSshDaemonId(daemonId: string): { environmentId: string } | null`
  - `isValidDaemonId(value: unknown): value is string` accepts `local`, `enrolled:*`, and `ssh:*`.
- Direct SSH daemon binding in `packages/app/src/bridge/remote.ts`:
  ```ts
  export interface RemoteDaemonBinding {
      daemonId: string;
      environmentId: string;
      url: string;
      token: string;
      status: 'connecting' | 'connected' | 'offline' | 'failed';
      error?: string;
  }
  ```
  - `RemoteBridge.ensureDaemon?: (id: string) => Promise<RemoteDaemonBinding>`
  - `REMOTE_CHANNELS.ensureDaemon = 'desktop:remote-ensure-daemon'`

## Stages

### [x] Stage 1 (`CLO-1344`): Rename Cloud & Devices to Devices (`ec47ae202`, docs `2b8602ed1`)
- **Owns:** `packages/i18n/messages/desktop/{en,es,ru}.json`, `apps/daemon/src/backend/worker/cli.ts`, `apps/desktop/AGENTS.md`, `apps/desktop/RELEASING.md`, `apps/daemon/server/README.md`, and test assertions for `Cloud & Devices` in `packages/app/src/features/settings/{SettingsDialog.test.tsx,SettingsWindow.test.tsx,settingsSearchIndex.test.ts}`, `packages/app/src/features/backends/MachinesPage.test.tsx`, `packages/app/src/features/agents/CloudOnlyMode.test.tsx`.
- **Checks:** Rebuild `@clowdy/i18n`, run affected Vitest tests and Biome check.

### [x] Stage 2 (`CLO-1345`): Direct SSH daemon bridge and main-process routing (`f3f313dee`)
- **Owns:**
  - `packages/app/src/bridge/daemons.ts`
  - `packages/app/src/bridge/remote.ts`
  - `apps/desktop/src/main/remote/service.ts` (+ `service.test.ts`)
  - `apps/desktop/src/main/ipc.ts` (+ `remote/ipc.test.ts`)
  - `apps/desktop/src/preload/index.ts`
  - `apps/desktop/src/main/index.ts`
  - `apps/desktop/src/main/backends/service.ts` (browser route state for `ssh:*` if delegated, or handle in `index.ts`)
  - `apps/desktop/src/main/browser/deviceBrowserIpc.ts`
  - `apps/desktop/src/main/browser/remoteBrowserControllers.ts` (+ tests)
- **Checks:** Desktop main Vitest suites for remote service, IPC, and browser routing; Biome check.

### [x] Stage 3 (`CLO-1346`): Direct SSH renderer sessions, Spaces, settings, and connect dialog (`0038cb036`)
- **Depends on:** `CLO-1345`
- **Owns:**
  - `packages/app/src/daemon/registry.ts` (+ `registry.test.ts`)
  - `packages/app/src/daemon/deviceBranches.test.ts`
  - `packages/app/src/root.ts`
  - `packages/app/src/stores/RootStore.ts` (+ `RootStore.test.ts`)
  - `packages/app/src/features/backends/useDevice.ts` (+ `useDevice.test.tsx`)
  - `packages/app/src/features/agents/DeviceMenu.tsx` (+ `DeviceMenu.test.tsx`)
  - `packages/app/src/features/backends/RemoteControlDialogs.tsx`
  - `packages/app/src/features/backends/MachinesPage.tsx` (+ `MachinesPage.test.tsx`)
  - `packages/app/src/features/settings/projects/ProjectsPage.tsx` & `SettingsWindow.tsx` (include direct SSH projects in Spaces lists)
- **Checks:** Focused Vitest suites across daemon registry, deviceBranches, RootStore, useDevice, DeviceMenu, MachinesPage, SettingsWindow; Biome check; independent `review` thread covering Stages 1–3 before final delivery.
