# Renderer enrolled selection compatibility

Tested revision: `ccf0eedbdaee2a6bbc7f6bdfed805a86b649098f` plus the renderer changes below and concurrent uncommitted main/shared lifecycle, backend actions and protocol work. Shared checkout on macOS; ordinary in-memory fixtures only.

## Changes

- `features/remote/remoteStore.ts`: enrolled identity is a distinct selected mode; `remote` and interruption checks include it. SSH `active` and `statusOf` remain SSH-only and never manufacture a host record. Canonical enrolled machine names require matching connection, backend and user identities and a successful directory read; unavailable metadata uses `Enrolled machine`.
- `features/remote/useRemoteMode.ts`: shared local-only guards receive the enrolled name and true remote mode.
- `root.ts`: canonical local Space creation uses true remote mode rather than the SSH record.
- `features/remote/EnrolledSelection.tsx`: reusable selected-machine status/recovery presentation with existing disconnect bridge and navigation, no SSH trust/install/address fields. Failed state reports its main-process reason and access/connectivity guidance.
- `features/remote/{EnvironmentsPage,RemoteIndicator,RemoteBanner}.tsx` and `shell/Unreachable.tsx`: enrolled selection appears in Machines and title chrome; failed/reconnecting selections remain visible and offer recovery back to this computer without SSH reconnect calls. Local card does not mark itself active while enrolled.
- `features/backends/MachineRow.tsx`: selected workspace chip matches the full enrolled identity; remote memberships are not labeled This computer.
- `features/remote/{remoteStore.test.ts,EnrolledSelection.test.tsx}`: enrolled identity, fallback name, canonical name/account isolation, interruption, local folder guard, settings navigation and existing disconnect bridge.

All renderer paths above are under `apps/desktop/src/renderer/`. No renderer/daemon, main, shared contracts or plan edits made by this slice.

## Checks

Commands from `apps/desktop`, final changes included:

- `bun run test -- src/renderer/features/remote src/renderer/shell/Unreachable.test.tsx src/renderer/features/backends/MachinesPage.test.tsx`: exit 0, 12 files, 197 tests passed, including existing local/SSH behavior tests
- `bun run typecheck`: exit 0, app and scripts
- `bun run lint`: exit 0, four existing informational regex escape findings in `scripts/fixtures/browser-observation/check.cjs`

## Gaps

No actual connect action or IPC, runtime activation, live app restart, real remote host, full suite, visual Electron acceptance, commit or PR. Main lifecycle/shared contract remain concurrent parent-reviewed work. Root canonical mode is checked by source inspection plus typecheck; no new full root boot fixture. Parent independent review remains outstanding. CLO-760 remains incomplete; later integration supplies enrolled connection selection.
