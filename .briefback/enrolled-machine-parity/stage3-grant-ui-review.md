# Stage 3 grant UI review

Independent review, 2026-12-11. Base revision `ab051d6a57aac9a1c0690de68fdef7b78d3ffcc3`, with uncommitted grant UI files and concurrent backend/protocol changes. Scope: MachineRow.tsx, MachineWorkspaceAccess.tsx, backendActions.ts, MachinesPage.test.tsx and workspaceGrants.test.ts under `apps/desktop/src/renderer/features/backends/`.

The final grant confirmation now checks the refreshed machine owner, team and owner access as well as the grant state. Previously a concurrent sharing change could leave the grant list matching while the operation was reported as confirmed under a different scope. The regression cases change each of those three fields after the write and require confirmation to fail.

On macOS, in `apps/desktop`, after the change:

- `bun run test -- src/renderer/features/backends/MachinesPage.test.tsx src/renderer/features/backends/workspaceGrants.test.ts src/renderer/features/backends/backendActions.test.ts src/renderer/features/backends/backendsStore.test.ts`: exit 0, 55 tests passed.
- `bun run typecheck`: exit 0.
- `bunx biome check src/renderer/features/backends/MachineRow.tsx src/renderer/features/backends/MachineWorkspaceAccess.tsx src/renderer/features/backends/backendActions.ts src/renderer/features/backends/MachinesPage.test.tsx src/renderer/features/backends/workspaceGrants.test.ts`: exit 0.

The existing fixture tests cover grant and revoke, unavailable members, older backends, explicit warning and changed account or share. The controls use shared list components and distinguish scoped sharing from full workspace authority and connection availability. No isolated visual check, live host, running app interaction, restart or full suite was performed. Concurrent edits mean these results apply to the shared checkout at check time. CLO-760 remains incomplete.
