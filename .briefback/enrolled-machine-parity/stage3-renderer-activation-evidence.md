# Renderer enrolled workspace activation

Tested base: `0401b3160ead8e6dd93c23b243b104e335b9d9bf` with this slice's uncommitted renderer changes and concurrent main/shared/preload/backend/protocol changes. macOS, Bun, ordinary bridge fixtures.

## Changed paths

Under `apps/desktop/src/renderer/`:

- `features/backends/MachineRow.tsx`, `MachinesPage.test.tsx`
- `features/remote/enrolledActions.ts`, `enrolledActions.test.ts`, `daemonSelection.ts`, `EnrolledSelection.tsx`
- `daemon/config.ts`, `daemon/config.test.ts`
- `root.ts`

Machine rows offer Open workspace only with owner/granted authority and an available optional bridge. Offline rows disable it; scoped shares do not qualify. The local This computer row retains local behavior. Before activation, the action refreshes the canonical directory and rechecks account, selected environment, online state and workspace authority, then sends only connectionId/machineId. Main independently resolves and authorizes them. Unsupported shell and peer failures remain errors rather than success or local fallback. Selected enrolled recovery has Retry workspace through the same canonical checks and the existing disconnect control.

Trusted shell config preserves enrolled transport mode and the selection tuple. URL parameters cannot supply enrolled mode or identity. Root seeds enrolled guard identity from trusted boot metadata and disables canonical local Space provisioning for enrolled mode. Address updates reuse the transport only with identical mode and full enrolled tuple (and unchanged SSH active ID); mode/machine/account changes reload the window instead of redirecting an existing transport.

## Verification

Commands in `apps/desktop`:

- `bun run test -- src/renderer/features/remote src/renderer/features/backends/MachinesPage.test.tsx src/renderer/daemon/config.test.ts`: exit 0, 13 files, 205 tests. Covers local/SSH regression tests, explicit grant versus scoped UI eligibility, bridge failure reporting, only-ID invocation, canonical access removal/offline/account changes, older shells, tuple/mode comparison, trusted config and URL exclusion, existing local guards and selection recovery.
- `bun run typecheck`: exit 0, repeated after final root boot seeding edit
- `bun run lint`: exit 0; four existing informational regex escape findings in `scripts/fixtures/browser-observation/check.cjs`. Final root edit also passed scoped Biome check.

## Gaps

No live host, runtime activation, app restart, full suite, commit or PR. Isolated visual acceptance was not performed; fixture DOM behavior is covered, but Electron layout and full boot/reload flow remain unobserved. Root callback wiring and boot seeding received source inspection/typecheck; selection comparison and config have focused tests. Parent review and integration remain outstanding. No main/shared/preload or backend/protocol edits by this slice. CLO-760 remains open.
