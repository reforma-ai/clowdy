# Organization Resource Access and Shared Devices Research

**Feature task:** `CLO-1118`
**Plan:** `../plan.md`

## Scope

Map the current device ownership, workspace tunnel, organization membership, and MCP configuration architecture to design:

1. A reusable organization-level resource access control system (backend model, API, revocation epochs, and shared UI).
2. Account-owned devices shared across one or more organizations with per-organization member access rules (first consumer of the resource access system).
3. Compatibility with future organization-level resources such as shared MCP servers.

## Summary

- **Machines are currently strictly owner-only on the backend**, even though legacy schema columns (`machines.teamId`, `machines.restricted`) and tables (`machine_users`, `machine_grants`, `machine_workspace_grants`, `workspace_grant_epochs`) still exist from earlier iterations.
- **Daemon-side multi-user isolation is already implemented.** `ActorContext` isolates chats, runs, workspaces, terminals, servers, drafts, and read state per `(owner_backend_id, owner_user_id)`. `BACKEND_WORKSPACE_COMMAND_POLICY` and `OPERATION_SPECS` already separate `owner` and `member` commands/routes.
- **Two major backend gaps block shared device execution today:**
  1. `canUseMachine` and `resolveWorkspaceAccess` only allow `machine.ownerUserId === userId`. `BackendMachineWorkspaceAccess` is currently `'owner' | 'none'`.
  2. `TunnelRequestProxy` sends `access.spacesOf(tx, access.userId)` (all Spaces the caller can reach across every organization) to the worker. For a non-owner member on a shared device, `spaceIds` must be restricted to the Spaces of the organizations through which that member is authorized to use that machine (and that the machine owner can also serve, or org-authorized Spaces depending on provisioning policy).
- **Frontend currently assumes every remote machine is owned by the user:** `RootStore.#otherMachines` filters `machine.workspace?.access === 'owner'`, `spaceMachineChoices` does not filter devices by the Space's organization, and `MachinesPage` only renders owned devices.
- **Organizations currently only have user-centric Space access:** `memberships.spaceAccess` (`'all' | 'selected'`) and `membership_spaces (teamId, userId, spaceId)`, edited in `ManageMemberDialog` (`ScopeFields`). There is no reusable resource-centric ACL layer yet.
- **MCP servers are currently local-only:** Stored in `<configDir>/.mcp.json` (global + per local `projectId`) and `<folder>/.clowdy/.mcp.json`, with OAuth tokens stored locally in `McpAuthStore`. Any future org-level MCP sharing must separate shared server definitions from per-user/per-device credentials (OAuth tokens or personal secrets).

## Important Files and Modules

### Backend schema, access, and machines
- `apps/daemon/src/backend/machineSchema.ts` — SQLite tables `machines`, legacy `machine_users` / `machine_grants` / `machine_workspace_grants`, `workspace_grant_epochs`, `workspace_user_epochs`, `controller_epochs`.
- `apps/daemon/src/backend/postgres/schema.ts` — PostgreSQL schema and migrations (currently version 42; must stay in parity with SQLite migrations).
- `apps/daemon/src/backend/access.ts` — `BackendAccess` (`membership`, `isAdmin`, `canUseSpace`, `spacesOf`, `usersOf`).
- `apps/daemon/src/backend/store/organizations.ts` — Organization creation, `setTeamMembership`, `listTeams`, `listMemberships`, and Space access revocation hooks.
- `apps/daemon/src/backend/store/spaces.ts` — `resolveSpaceFor` (currently requires `canUseSpace(spaceId, machine.ownerUserId)` for worker principals).
- `apps/daemon/src/backend/store/revocation.ts` — `revokeSpaceAccess` (releases task claims when Space access is removed).
- `apps/daemon/src/backend/machines/access.ts` — `canUseMachine`, `requireUsableMachine`, `requireOwnedMachine`.
- `apps/daemon/src/backend/machines/workspaceGrants.ts` — `resolveWorkspaceAccess`, `authorizeWorkspaceAccess`.
- `apps/daemon/src/backend/machines/lifecycle.ts` — `buildMachineView`, `listMachines`, `getMachine`, `updateMachine`, `revokeMachine`.
- `apps/daemon/src/backend/http/routes/machines.ts` — `/v1/machines/*`, `handleSpaceEnsure`, `handleDaemonTunnelRequest`.

### Tunnel and daemon isolation
- `packages/protocol/src/backend.ts` — `BackendMachineView`, `BackendMachineWorkspaceAccess`, `BackendMembership`, `BackendRoutes`.
- `packages/protocol/src/backendWorkspace.ts` — `BACKEND_WORKSPACE_COMMAND_POLICY` (`owner` vs `member` vs `local-only`) and `OPERATION_SPECS`.
- `apps/daemon/src/backend/workspace/authorization.ts` — `computeWorkspaceEpochs`, `authorizeTunnelWorkspace`, `validateTunnelContext`, `validateExecutionGrantContext`.
- `apps/daemon/src/backend/workspace/requestProxy.ts` — `TunnelRequestProxy` (enforces `ownerOnly`, computes `spaceIds` passed in `actor` payload).
- `apps/daemon/src/backend/worker/tunnel.ts` — `actorContextOf` (maps `actor.owner === false` to `memberActor(backendId, userId, visibleProjectIds)`).
- `apps/daemon/src/actor.ts` — `ActorContext`, `memberActor`, `canAccessProject`, `sqlChatOwnerCondition`, `isWorkspaceVisible`.

### App stores and Settings UI
- `packages/app/src/stores/RootStore.ts` — `#otherMachines`, `availableCreateMachines`, `spaceMachineChoices`, `preferredSpaceMachine`, `ensureSpaceMachine`.
- `packages/app/src/features/backends/backendsStore.ts` — Directory fetching (`GET /v1/machines`, `GET /v1/teams`) and caching.
- `packages/app/src/features/backends/MachinesPage.tsx` — Settings > Devices UI (This device + Remote machines).
- `packages/app/src/features/backends/useDevice.ts` — `deviceChoices` and `useDevice`.
- `packages/app/src/features/settings/organization/OrganizationPage.tsx` — Settings > Organizations list and detail view (People + Spaces).
- `packages/app/src/features/settings/organization/OrganizationPeople.tsx` — Member list and invitations management.
- `packages/app/src/features/settings/organization/memberDialogs.tsx` — `InviteDialog`, `ManageMemberDialog`, `ScopeFields`.
- `packages/app/src/features/settings/SettingsWindow.tsx` — Settings sidebar structure.

### MCP (reference for future compatibility)
- `apps/daemon/src/mcp/service.ts` — `McpService` (watches `~/.clowdy/.mcp.json` and `<folder>/.clowdy/.mcp.json`, OAuth, proxy).
- `apps/daemon/src/mcp/settings.ts` — `McpSettings` (global and per-project server persistence).
- `packages/app/src/features/settings/mcp/McpSection.tsx` — Settings > Agents > MCPs UI.
- `packages/app/src/features/settings/mcp/McpServerDialog.tsx` — Add/edit MCP server form.

## Key Constraints

1. **Dual database parity:** Backend tables, triggers, and migrations must be implemented identically for SQLite (`apps/daemon/src/backend/postgres/sqliteSchema.ts` / `machineSchema.ts`) and PostgreSQL (`apps/daemon/src/backend/postgres/schema.ts`).
2. **Live revocation:** Active tunnel requests and execution grants rely on transactional epochs (`computeWorkspaceEpochs` + `tunnel.sweep()`). Revoking org share, changing member selection, removing a member from an org, or turning off remote access must bump an epoch so live tunnels disconnect immediately.
3. **Strict organization boundary on shared devices:** A user can run any accessible org Space on their own devices (`owner`), but a member using someone else's device shared with Organization A must only reach Spaces of Organization A on that device, never Personal Spaces or Spaces of other organizations.
4. **Device parity rule (`AGENTS.md`):** `packages/app/src/daemon/deviceBranches.test.ts` restricts local-vs-remote special cases. Shared devices must fit into the unified daemon transport model using `workspace.access` / capabilities rather than ad-hoc device branching.
5. **Security on owner hardware:** Shared machines execute agents using the machine's environment and provider credentials, while isolating chats, worktrees, terminals, and servers per `ActorContext`. Owner-only operations (device settings, provider config, personal Git, local filesystem browsing, MCP config, hosted browser) remain blocked for `member` actors.

## Verification Strategy

- Backend unit & integration tests (SQLite + Postgres): resource access policy CRUD, inheritance/revocation, multi-org device sharing, `canUseMachine`, `authorizeWorkspace`, `TunnelRequestProxy` Space scoping, live epoch revocation, and `handleSpaceEnsure` authorization.
- Daemon actor isolation tests: verify non-owner member can run chats/worktrees/commands in allowed org Space on shared machine and gets `403`/`404` on personal Spaces, other-org Spaces, and owner-only commands.
- App unit & UI tests: `MachinesPage`, `OrganizationPage`, shared Resource Access picker component, `RootStore.spaceMachineChoices` filtering by org.
- Visual review in Electron/fixture renderer at desktop and compact widths for Organizations > Devices, Devices sharing controls, and the reusable Resource Access dialog.

## Open Questions (to settle in Grill)

1. Scope for this cycle: design + implement Resource Access + Shared Devices now, design/plan only, or include Org MCPs in the same plan?
2. Generic Resource Access modes: `owner/admins only | all members | selected members` vs simpler or richer sets?
3. Authority split between device owner and other org admins (editing access, detaching, owner demotion/removal).
4. Provisioning org Spaces on a shared device (allow Team Git clone vs only owner-linked Spaces).
5. Settings UI entry points: Devices page, Organization detail page, or both synced.
6. Client trust (`controllerRequired` / approved client) requirements for members accessing a shared device.
7. Edge cases: how shared devices appear in Devices settings and device pickers, what happens when the device owner loses admin role in an org.
