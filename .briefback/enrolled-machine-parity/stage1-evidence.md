# Stage 1 evidence: grant model (`CLO-758`)

Tested revision: `3517bdc68` (branch `clowdy/dev`, worktree `WDHNSJDK`) plus these uncommitted changes:

- `packages/protocol/src/backend.ts`
- `apps/daemon/src/backend/machineSchema.ts`, `machines.ts`, `store.ts`, `server.ts`, `README.md`
- `apps/daemon/server/README.md` (schema 20 → 21 row)
- `apps/daemon/test/backend-upgrade.test.ts` (v21 expectations, two new migration tests)
- `apps/daemon/test/backend-machine-workspace.test.ts` (new, untracked)

Untracked files left alone: `.briefback/unified-machine-connections/security-review.md`, `security-parts/`.

## Contract

Protocol (`packages/protocol/src/backend.ts`):

- `BACKEND_WORKSPACE_CONFIRMATION = 'machine-workspace-os-account-v1'`: the version of the warning the owner confirms (work runs as the machine's OS account and may read its files and credentials).
- `BackendMachineWorkspaceAccess = 'owner' | 'granted' | 'none'`: authority only, not transport availability.
- `BackendMachineWorkspaceGrant { userId, teamId, grantedByUserId, grantedAt, confirmation }`.
- `BackendMachineWorkspace { access; grants? }`. `grants` goes only to the owner, and read-only to the server administrator, who has `access: 'none'`.
- `BackendMachineView.workspace?: BackendMachineWorkspace` is optional, so older backends and the desktop fixtures still type-check.
- Routes:
  - `PUT /v1/machines/:id/workspace-grants/:userId` takes `{ confirmation }` and returns the grant.
  - `DELETE /v1/machines/:id/workspace-grants/:userId` returns `{ ok: true }` and is idempotent.
- Audit actions: `machine.workspace-granted` (detail `{ machineId, confirmation }`) and `machine.workspace-revoked` (detail `{ machineId, reason }`). Each row carries the grant's `teamId` and the member's `userId`.

Backend (`apps/daemon/src/backend/`):

- `BackendMachines.authorizeWorkspace(actor, machineId): BackendWorkspaceAuthorization` returns `{ machineId, ownerUserId, userId, access: 'owner' | 'granted' }`. It is the single check for a future transport.
  - Only a member (client) credential qualifies.
  - A machine the caller cannot use gives `not_found`, the same as everywhere else.
  - A machine the caller can use without full trust gives `forbidden`.
  - The server administrator and worker credentials get `forbidden`.
  - It never reads `online` or the capabilities.
- Eligibility, rechecked on every call (`workspaceAccess`):
  - An active owner always qualifies.
  - A member qualifies only with a grant row whose `teamId` equals the machine's current `teamId`, while the owner is still an active member of that Organization and the member passes `canUse` (active membership and the restriction list).
- `grantWorkspace` is owner-only and refuses the server administrator. It needs the exact confirmation, a machine shared with an Organization, and a target member allowed on the machine who is not the owner. Granting again returns the existing grant without a new audit row.
- `revokeWorkspace` is owner-only and idempotent.
- `BackendStore.revokeWorkspaceGrants(actor, reason, where, params)` deletes rows with one audit row each. Deleted rows are gone for good. Reasons and triggers:

  | Reason | Trigger |
  | --- | --- |
  | `owner` | The owner withdraws the grant |
  | `unshared` | The share is ended or moved (`PATCH teamId`) |
  | `access-removed` | A restriction leaves the member out, or a stale row is replaced on re-grant |
  | `membership-removed` | The member or the owner is removed from that Organization |
  | `account-disabled` | The member or the owner is disabled |
  | `machine-removed` | The machine is unpaired |

- Schema 21 adds `machine_workspace_grants (machineId, userId, teamId, grantedByUserId, grantedAt, confirmation, PK(machineId, userId))` and an index on `userId`.
  - The v20 → v21 step writes a 0600 `backend.v20-*.sqlite` backup, runs in one transaction and writes a `backend.upgraded` audit row.
  - The current `SCHEMA_VERSION` was 20 (read from the source, not the docs). A v20 binary refuses v21, so an older binary cannot remove access while leaving a grant behind that a newer binary would honor.
- Existing `machine_users`, `machine_grants`, `canUse`, `allowed`, the chat routes and the request envelopes are unchanged.

## Checks (2026-12-11, macOS, bun 1.4.4)

| Check | Result |
| --- | --- |
| Baseline before changes: `bun test` machines, access, upgrade, auth | 44 pass, exit 0 |
| `bun test test/backend-machine-workspace.test.ts` | 14 pass, 105 expects |
| Mutation: the disable revocation call disabled | 2 fail (member disabled, owner disabled), then restored |
| `bun test test/backend-upgrade.test.ts` | 14 pass, including v20 → v21 success and failed-migration rollback |
| Focused set: workspace, machines, access, auth, upgrade, chats, chat-visibility, browser-admin, invitations, worker-routes, backend | 99 pass, 1 fail, exit 1 |
| The 1 fail (`backend-invitations` "v13 upgrade recovers invitation authority…", `table user_profiles already exists` in the v18 → v19 step) | Pre-existing: the same failure on a clean detached checkout of `3517bdc68` (8 pass, 1 fail) |
| `packages/protocol` `bun run typecheck` | exit 0 |
| `apps/daemon` `bun run typecheck` | exit 1, 18 errors. None are in touched files: `desktop/src/renderer/daemon/{httpFileSystem,httpTransport,requestScheduler}.ts`, `test/browser-electron.test.ts`, `test/interactive-execution-diagnostics.test.ts`. The same 18 appear on the clean `3517bdc68` checkout |
| `bunx biome check` on the 7 changed source and test files | exit 0 |

What the tests exercise (all fixtures, no live host):

- The owner gets `owner`, and a personal machine stays private (`not_found`, a grant there is a `conflict`).
- The scoped share and Space grant give `none` and `forbidden`, and `machine.ping` still works for the scoped member.
- The server administrator, an Organization administrator, a worker credential and another Organization all have no workspace authority.
- Grant validation: confirmation missing or wrong, non-owners, owner as target, non-member, unknown ID, a member left out by restriction.
- Re-granting is idempotent, and the audit rows are checked.
- A grant persists across a store reopen and does not carry over to another machine.
- Seven revocation paths, each followed by restoring access: still `none`, no row left, and only an explicit new grant restores trust.
- Withdrawal is owner-only and idempotent, and leaves other grants and Space grants alone.
- After unpair and re-pair, the machine is the owner's alone.
- HTTP routes: 200, 400 and 403, and the machine view's `workspace` field.

## Gaps

- No workspace transport, so no live sessions are closed on revocation. `revokeWorkspaceGrants` returns the affected machine IDs for stage 2 to use.
- A credential reset and "sign out everywhere" (`auth.revokeAll`) do not end a grant: they rotate credentials rather than remove access. A parent decision if that should change.
- The existing silent re-widening of Space grants on unshare and reshare (research note) is unchanged, as the brief asked.
- No UI or desktop use yet (stage 3). The desktop renderer ignores the new optional field.
- Full suite, live host and real worker not run, per the brief.
