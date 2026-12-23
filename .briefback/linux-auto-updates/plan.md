# Linux device auto-updates

**Goal:** New managed Linux devices automatically install verified releases and restart, with a switch for each device in Cloud & Devices.

**Tasks:** `CLO-878`

[Research](research/index.md)

## Decisions

- Update on the host from the published stable channel, independently of desktop and Cloud.
- Enable new managed installations by default. Preserve the choice on upgrades and leave existing installations disabled until explicitly enabled.
- Keep one installation setting for SSH and Cloud. Only users with permission to control the device can change it.
- Reuse the packaged Linux upgrade and recovery path. Defer while runs are active, reserve admission during the release switch, and avoid repeated attempts to apply a release that failed its health check.
- Self-managed foreground services and collaboration backend deployments keep their operator-managed lifecycle. Development builds with no trusted release key cannot enroll in automatic releases.

## Stage 1 — Host installation and scheduling

**Task:** `CLO-879`

- [x] Complete
  - [x] New trusted managed installs enable host scheduling and persist the setting.
  - [x] Discover and verify the stable release, install it, restart, retry busy hosts, and use existing recovery.

**Read:** `apps/daemon/server/README.md`, `apps/daemon/server/clowdy-server.sh`, `apps/daemon/scripts/server-bundle.ts`, `apps/desktop/scripts/publish-ota.ts`.

**Files:** Linux server installer, packaged helper, service scheduling, and release preparation. Share release verification with the desktop's existing code.

**Done when:** A supported Linux host can complete an unattended signed upgrade, with a documented on-host setting and safe outcomes for busy devices and failed releases.

**Verify:** Focused daemon server tests and a disposable Linux upgrade check.

**Commits:** `94f7eba49` adds host scheduling and signed releases. Disposable Ubuntu arm64 fixtures passed actual upgrades and restarts with systemd and with the managed background launcher. The systemd fixture also passed the settings opt-out, signed unhealthy release rollback and suppression, and stale target replacement. The focused reload failure test passed. The Linux run-admission test, 293 daemon server tests, 152 workflow tests, 31 release tests, type checks and affected lint passed. Production publishing and Linux x64 runtime were outside the smoke tests.

## Stage 2 — Cloud & Devices control

**Task:** `CLO-880`

**Depends on:** the on-host settings contract from Stage 1.

- [x] Complete
  - [x] Authorized device controllers can read and change the same on-host setting over either connection.
  - [x] The device settings show the current switch value and handle unsupported or unreachable hosts.

**Read:** `apps/daemon/src/http/routes.ts`, `packages/app/src/features/backends/MachinesPage.tsx`, `packages/app/src/features/backends/RemoteMachineSshRow.tsx`.

**Files:** Daemon settings route, device-control routing, the SSH bridge where needed, and Cloud & Devices rows and locales.

**Done when:** The two connection paths can change the shared setting, and unsupported devices keep working without the control.

**Verify:** Focused device authorization and routing tests, settings interaction tests, and affected lint and type checks.

**Commits:** `647e97319` adds owner-authorized Cloud and SSH controls. The affected settings tests (77), SSH service and IPC tests (74), workspace protocol tests (240), and two daemon Cloud tunnel authorization tests passed. App and desktop type checks and affected lint passed. Visual inspection was disabled for this task.
