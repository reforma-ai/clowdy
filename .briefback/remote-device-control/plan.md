# Remote Device Control (Control This Mac)

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Let a user enable remote control of this computer via Clowdy Cloud using a one-time `XXXX-XXXX` approval code, see every approved controller device, and revoke individual devices or disconnect completely.

**Approach:** Add controller-device pairing (`controllerRequired`, `controller_pairings`, `machine_controllers`) to the collaboration backend and `@clowdy/protocol` keyed by client credential ID (`credential_lifecycle.id`), keeping existing worker/team/SSH flows unchanged. On Desktop `MachinesPage`, guide the user through Clowdy Cloud sign-in (skipped if already connected) → confirmation ("Allow devices to control this computer?") → pairing code modal (`Computer` code with copy/refresh + `Phone` QR placeholder), then switch the card to Disconnect + Pair device and list approved controller devices below.

**Decisions**

- Controller devices must sign in to Clowdy Cloud (any account) — solves rate-limiting, audit attribution, account disablement, and reuses `BackendsService` without an unauthenticated credential mode.
- Even devices on the same Clowdy Cloud account must redeem a `XXXX-XXXX` code to control a remote computer — protects against accidental control from another signed-in machine.
- Existing `local` backend / SSH reverse-tunnel machines and non-`controllerRequired` headless worker machines keep their current access behavior so existing team and SSH workflows do not break.

**Reuse:** `verificationCode` / `normalizeVerificationCode` (`apps/daemon/src/backend/auth.ts`), `credential_lifecycle` (`apps/daemon/src/backend/store.ts`), `pairThisComputer` / `unpairMachine` (`apps/desktop/src/renderer/features/backends/backendActions.ts`), `SignInWaiting` / `useSignInPending`, `openFormDialog` / `openConfirmModal`, `CardRow`.

## Out of scope

- Desktop UI for **Control other devices** (entering a `XXXX-XXXX` code from Device B and listing remote Macs) and the **SSH** tab — covered next; Stage 1 includes `POST /v1/controller-pairings/redeem` so it is ready.
- Mobile app QR scanning (shows a coming-soon state under the `Phone` toggle).

## Stage 1 — Protocol and Backend Controller Pairing

**Depends on:** None.

**This stage:** Adds schema v26 (`controllerRequired` on `machines`, `controller_pairings`, `machine_controllers`), protocol contracts, rate-limited code creation/redemption, per-credential workspace authorization, instant tunnel epoch invalidation on revocation, and backend unit/integration tests.

- [x] Complete
  - [x] Protocol types and `BackendRoutes` for controller pairings and controller device listing/revocation
  - [x] Schema v26 migration and fresh-DB tables in `BackendStore`, plus `credentialId` lookup for client tokens
  - [x] `BackendMachines` controller pairing create/redeem/list/revoke, `controllerRequired` enforcement in `canUse`/`workspaceAccess`/`authorizeWorkspace`, and epoch sweep in `BackendDaemonTunnel`
  - [x] Backend tests covering same-account blocking without code, cross-account redeem, code expiry/reuse, individual revoke closing live tunnels, and v25→v26 upgrade

**Files**

- `packages/protocol/src/backend.ts` — `BackendMachineController`, `BackendControllerPairing`, `BackendMachineView` fields, new `BackendRoutes`
- `apps/daemon/src/backend/store.ts` — `SCHEMA_VERSION = 26`, migration v25→v26, `credentialId(token)`
- `apps/daemon/src/backend/auth.ts` — export `verificationCode` helper for `XXXX-XXXX` codes
- `apps/daemon/src/backend/machines.ts` — controller pairing create/redeem/list/revoke, `controllerRequired` check in `canUse`/`workspaceAccess`/`authorizeWorkspace`
- `apps/daemon/src/backend/server.ts` — wire new routes, rate-limit `redeem`, pass `credentialId` to `machines` and `tunnel`
- `apps/daemon/src/backend/workspace/tunnel.ts` — pass `credentialId` into `authorizeWorkspace`, include active controller row in `epochs()`
- `apps/daemon/test/backend-controller-pairing.test.ts` — end-to-end backend & tunnel tests for controller pairing

**Done when:** A machine with `controllerRequired` blocks unapproved clients (same or different user), allows any signed-in client after redeeming `XXXX-XXXX`, lists approved controllers for the owner, and drops live tunnels when revoked.
**Verify:** `bun test apps/daemon/test/backend-controller-pairing.test.ts apps/daemon/test/backend-machine-workspace.test.ts apps/daemon/test/backend-daemon-tunnel.test.ts apps/daemon/test/backend-upgrade.test.ts --timeout 20000`
**Commits:** `f74a24f9b` feat(backend): add controller pairing codes and device revocation — checked: `bun test apps/daemon/test/backend-controller-pairing.test.ts apps/daemon/test/backend-machine-workspace.test.ts apps/daemon/test/backend-daemon-tunnel.test.ts apps/daemon/test/backend-upgrade.test.ts --timeout 20000` (39 pass), `bun run --cwd packages/protocol test` (418 pass), `bun run --cwd packages/protocol typecheck`, `bunx biome check`.

## Stage 2 — Desktop UI ("Control This Mac" Flow)

**Depends on:** Stage 1.

**This stage:** Builds the interactive "Control this Mac" flow on `MachinesPage`: sign-in modal (skipped if connected) → Allow confirmation → pairing code modal (`Computer` code with copy/refresh, `Phone` placeholder), swaps the card actions to `Pair device` + `Disconnect` (with confirm), and renders the live list of controlling devices with individual `Remove` confirmation.

- [x] Complete
  - [x] `backendActions.ts`: helpers to enable remote control & generate pairing code, refresh pairing code, disable/disconnect remote control, and revoke an individual controller device
  - [x] `RemoteControlDialogs.tsx` (or `ControllerDialogs.tsx`): Cloud sign-in step (with `SignInWaiting`), Allow confirmation step, and `Approve on your device` modal (`Computer` | `Phone`)
  - [x] `MachinesPage.tsx`: `This Mac` card with `Connect another device` / `Pair device` + `Disconnect` actions, polling via `useMachinesPolling`, and `Devices that can control this Mac` list with per-device `Remove`
  - [x] `MachinesPage.test.tsx`: tests covering sign-in skip/prompt, Allow → code display + refresh, Disconnect confirmation, and controller list + individual revoke

**Files**

- `apps/desktop/src/renderer/features/backends/backendActions.ts` — controller pairing/revocation actions
- `apps/desktop/src/renderer/features/backends/RemoteControlDialogs.tsx` — sign-in, confirm, and `XXXX-XXXX` code modals
- `apps/desktop/src/renderer/features/backends/MachinesPage.tsx` — updated `This Mac` card + `Devices that can control this Mac` list
- `apps/desktop/src/renderer/features/backends/MachinesPage.test.tsx` — Vitest UI tests

**Done when:** Clicking "Connect another device" walks through sign-in (when signed out) → Allow confirmation → pairing code modal, switches the card to `Pair device` + `Disconnect`, and lists/revokes approved controller devices.
**Verify:** `bun run --cwd apps/desktop test src/renderer/features/backends/MachinesPage.test.tsx src/renderer/features/settings/SettingsWindow.test.tsx src/renderer/features/settings/SettingsDialog.test.tsx && bunx biome check ...`
**Commits:** None yet.
