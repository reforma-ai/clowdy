# Stage 3 machine sharing controls

Implemented the independently authorized sharing portion of CLO-760 only. CLO-760 and Stage 3 remain incomplete pending remote workspace selection and activation.

Tested base revision: `ab051d6a57aac9a1c0690de68fdef7b78d3ffcc3` plus the uncommitted paths below and concurrent Stage 2 changes.

## Scope

Uncommitted paths:

- `apps/desktop/src/renderer/features/backends/MachineRow.tsx`
- `apps/desktop/src/renderer/features/backends/MachineWorkspaceAccess.tsx`
- `apps/desktop/src/renderer/features/backends/backendActions.ts`
- `apps/desktop/src/renderer/features/backends/MachinesPage.test.tsx`
- `apps/desktop/src/renderer/features/backends/workspaceGrants.test.ts`

The machine settings dialog separates scoped Organization/Space sharing from full workspace authority. Personal machines stay private; missing workspace fields show unsupported controls. Owner controls list eligible users from the existing account-scoped member directory, with existing grants retained by stable user ID when the directory cannot name them. Grant requires a member-specific confirmation explaining files, terminals, processes, credentials, the machine OS account and absence of OS isolation. Revoke needs no additional confirmation. No connection activation, machine IPC, backend or protocol edits.

Actions re-read canonical machines before granting/revoking, reject stale accounts and changed shares, refresh the directory after attempted writes, and verify canonical grant state rather than trusting mutation responses. Scoped sharing also verifies the refreshed team selection. Server authorization remains authoritative.

## Checks

2026-12-11, macOS, Bun, ordinary in-memory bridge/daemon fixtures. Commands run in `apps/desktop`:

- `bun run test -- src/renderer/features/backends/MachinesPage.test.tsx src/renderer/features/backends/workspaceGrants.test.ts src/renderer/features/backends/backendActions.test.ts src/renderer/features/backends/backendsStore.test.ts`: exit 0, 4 files, 52 tests passed
- `bun run typecheck`: exit 0 (renderer/main and scripts)
- `bun run lint`: exit 0, four informational existing regex escape findings in `scripts/fixtures/browser-observation/check.cjs`, no edits there

Focused checks exercise explicit confirmation before any PUT, warning coverage, unavailable-user revocation and refreshed UI, canonical grant/revoke state, unsupported older backends, changed share and changed account refusal, plus existing machine/directory/action behavior.

## Gaps and handoff

No live host, physical app, app restart, visual Electron acceptance, full suite, commit or PR. Parent independently reviews and commits. Full remote workspaces remain unavailable and the UI says so. Concurrent Stage 2 backend/protocol/main and plan edits were left untouched; these checks cover the current shared checkout, not a clean isolated revision. Independent review is reserved for the parent as assigned.

## Superseding independent review

The independent reviewer tightened canonical confirmation of the refreshed owner, team and access plus the grant state, and added three regression cases. Final focused checks passed 55 tests, desktop typecheck and scoped lint; see `stage3-grant-ui-review.md`. Isolated visual acceptance and actual workspace activation remain outstanding.
