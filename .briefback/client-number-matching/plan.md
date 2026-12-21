# Client confirmation and device onboarding

**Goal:** Guide a new browser or desktop through remote-access approval without mistaking an unconfirmed client for an empty account.

**Tasks:** CLO-834

## Decisions

- Display a short number on the requesting client and enter it in the trusted device's approval prompt. Keep the physical first-machine and existing recovery code flows available.
- Put the request and approval in prominent, contrasting panels shared by web and desktop. When a new browser has machines it cannot authorize, put its confirmation in the center of the workspace and suppress the duplicate floating notice.
- A web account without machines gets first-device setup. Enrolling a machine does not itself trust an arbitrary browser credential. Once the owner enrolls the first machine, its physical or trusted native approval path becomes available.
- Device setup shows only enrollment actions. Existing devices are managed in their list, where access reflects the backend response. No success feedback for selecting an unconnected existing machine.

## Stage 1 — Trusted number matching

**Tasks:** CLO-837

**Depends on:** None.

The trusted client submits the short number in a separate authenticated approval operation bound to the exact pending request. Only the requester can see that number. Expiry, attempt limits, revocation and legacy fallback continue across application restarts.

- [x] Complete

**Files:** `apps/daemon/src/backend/clientTrust.ts`, server, schema and tests; `packages/protocol/src/backend.ts`.

**Verify:** Targeted backend trust, auth, and database checks plus independent review of the authorization boundary.

**Commits:** 787561ebf — Number matching and first Linux confirmation guidance. The final focused Bun run passed 33 trust, HTTP, tunnel, worker, and SQLite upgrade tests. An earlier extended run passed 40 checks, with another 37 checks across SQLite and a disposable PostgreSQL 15 instance. A disposable real HTTP and worker CLI test verified the first browser’s physical Linux path. Daemon and protocol typechecks passed.

## Stage 2 — Shared confirmation and approval panels

**Tasks:** CLO-835

**Depends on:** Stage 1.

Replace the small navigation pill and separate dropdown with an immediately visible panel. Display one active request on trusted clients, and use the same confirmation view in the center of the locked web workspace.

- [x] Complete

**Files:** `packages/app/src/features/backends/ClientTrustNotice.tsx`, its styles, `packages/app/src/shell/TitleBand.tsx`, applicable machine and account views, and locale catalogs.

**Verify:** Focused component tests for number display and submission, fallback, dismissal, cancellation and unlock.

**Commits:** e02f776c8 — Shared confirmation and approval panels. Focused App coverage passed 66 tests across TitleBand, machine settings, web workspace landing, and Account. App and Web typechecks and the locale build passed. Visual behavior was not checked.

## Stage 3 — Correct device onboarding

**Tasks:** CLO-836

**Depends on:** Stage 2 for the shared centered view. Removal of the existing-device chooser can proceed independently.

Keep first-device setup for an empty account. Detect an existing enabled machine behind account confirmation on web and show the centered confirmation. Remove the redundant existing-device list and its incorrect success in the connection setup dialog.

- [x] Complete

**Files:** `packages/app/src/features/agents/Screen.tsx`, `packages/app/src/stores/RootStore.ts`, `packages/app/src/features/backends/RemoteControlDialogs.tsx`, and related tests.

**Verify:** Browser-facing tests for first-device onboarding, enrolled-but-unconfirmed devices, and the device-add flow; run focused integrated checks before delivery.

**Commits:** e02f776c8 — Empty versus locked web workspace, browser-compatible legacy fallback, and enrollment without false connection feedback. The last dialog and landing rerun passed 44 tests. WebWorkspace passed 5 tests, Web App passed 45, and the native Desktop service passed 66. Independent review findings were addressed. Hosted deployment and live visual behavior were not verified.
