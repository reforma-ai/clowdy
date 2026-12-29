# Organization Resource Access and Shared Devices

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** Build a reusable organization-level resource access control system and deliver account-owned devices shared across organizations as its first consumer.

**Approach:** Add a generic `(teamId, resourceType, resourceId)` access engine with four usage modes (`owner`, `admins`, `all`, `selected`), transactional revocation epochs, and a reusable React Aria access picker. Layer multi-organization device sharing, member workspace tunnel authorization, strict organization Space scoping, client trust checks for members, and per-account device usage toggles on top of the existing daemon `ActorContext` isolation.

**Feature task:** `CLO-1118`
**Research and specs:** `.briefback/org-shared-resources/research/index.md`

## Decisions

- **Scope:** Design and implement reusable Organization Resource Access + Shared Devices now; keep the model compatible with future organization resources such as Org MCPs, which remain out of scope for this cycle.
- **Separate admin management from day-to-day usage:** Organization administrators can always view, configure access for, and detach any resource attached to their organization in Settings > Organizations > [Org], without automatically receiving usage access or opening device connections.
- **Four generic resource access modes per `(teamId, resourceType, resourceId)`:**
  - `owner`: Only the resource owner (default when attaching a device; for org-owned resources, no members yet).
  - `admins`: All active organization administrators (plus the resource owner).
  - `all`: All active organization members, including newly joined members.
  - `selected`: Explicit member list (`userIds`); organization administrators appear as ordinary checkboxes and are not forced into usage.
- **Device ownership and admin authority:** Devices always belong to the owner's account. Only the device owner who is also an active administrator of a non-Personal organization can attach the device to that organization. Once attached, any active organization administrator can edit its access policy or detach it; the device owner can always detach their own device even if demoted.
- **Owner membership changes:** If a device owner leaves or is removed from an organization, their devices automatically detach from that organization and live sessions terminate immediately. If the owner is demoted from admin to member, the device stays attached until the owner or an admin detaches it.
- **Strict organization Space boundary:** Owners can run Spaces of any organization they belong to (plus Personal) on their own devices. Non-owner members on a shared device can only access and run Spaces of the organizations through which they have usage access to that device (never Personal Spaces, never other organizations' Spaces). Within those allowed org Spaces, members can work freely and ensure/clone Spaces normally.
- **Client trust required for members too:** Remote workspace access to a shared device requires both (1) Remote access enabled on the machine (`controllerRequired = true`) and (2) an approved client (`clientTrustApproved`) for the calling member, just like for owners.
- **Explicit per-account usage toggle:** Every user has a backend-persisted "Use on this account" toggle (`user_machine_preferences`, default `true`) per machine. When toggled off, the app immediately closes any active tunnel to that machine, stops auto-connecting to it, and excludes it from chat device pickers, while keeping it visible and manageable in Settings.
- **Settings UI placement:**
  - **Settings > Devices (`MachinesPage`):** Shows ONLY devices owned by the user's account (never other people's shared devices). Owned devices expose organization sharing controls and the "Use on this account" toggle on owned remote machines.
  - **Settings > Organizations > [Org] (`OrganizationPage`):** Adds a Devices section for non-Personal organizations. Admins see all attached devices, can add one of their owned devices, open the shared Resource Access dialog to edit access or detach, and toggle "Use on this account" for devices they can use. Non-admin members see devices they have usage access to with online status, client trust prompt if unconfirmed, and the "Use on this account" toggle.
  - Both entry points reuse the exact same `ResourceAccessFields` / `ResourceAccessDialog` components.

## Assumptions

- Existing daemon-side `ActorContext` (`apps/daemon/src/actor.ts`) and `BACKEND_WORKSPACE_COMMAND_POLICY` (`packages/protocol/src/backendWorkspace.ts`) remain the enforcement boundary for non-owner member isolation on the machine.
- Schema version increments from 42 to 43 in both SQLite (`apps/daemon/src/backend/sqlite.ts`, `postgres/sqliteSchema.ts`) and PostgreSQL (`apps/daemon/src/backend/postgres/schema.ts`), preserving `importSqlite.ts` compatibility.
- Personal organizations (`personal_organizations`) reject resource-sharing attachments and show no shared Devices section.

## Shared Contracts

### Protocol (`packages/protocol/src/backend.ts`)
- `export const BACKEND_ORGANIZATION_RESOURCE_TYPES = ['machine'] as const;`
- `export type BackendOrganizationResourceType = (typeof BACKEND_ORGANIZATION_RESOURCE_TYPES)[number];`
- `export const BACKEND_RESOURCE_ACCESS_MODES = ['owner', 'admins', 'all', 'selected'] as const;`
- `export type BackendResourceAccessMode = (typeof BACKEND_RESOURCE_ACCESS_MODES)[number];`
- `export interface BackendResourceAccess { teamId: BackendTeamId; resourceType: BackendOrganizationResourceType; resourceId: string; mode: BackendResourceAccessMode; userIds: BackendUserId[]; updatedAt: number; }`
- `export interface BackendResourceAccessInput { mode: BackendResourceAccessMode; userIds?: BackendUserId[]; }`
- `export interface BackendMachineOrganizationShare { teamId: BackendTeamId; mode: BackendResourceAccessMode; userIds: BackendUserId[]; canUse: boolean; canManage: boolean; }`
- `export type BackendMachineWorkspaceAccess = 'owner' | 'member' | 'none';`
- `BackendMachineView` optional additive fields:
  - `ownerName?: string;`
  - `organizationShares?: BackendMachineOrganizationShare[];`
  - `usableTeamIds?: BackendTeamId[];`
  - `accountEnabled?: boolean;`
- `export interface BackendOrganizationMachineView extends BackendMachineView { share: BackendMachineOrganizationShare; }`

### HTTP Routes (`/v1/*`, used by both Desktop and Web via `backends.request`)
- `GET /v1/organizations/:teamId/resources/:resourceType/:resourceId/access` → `BackendResourceAccess`
- `PUT /v1/organizations/:teamId/resources/:resourceType/:resourceId/access` with `{ mode, userIds? }` → `BackendResourceAccess`
- `DELETE /v1/organizations/:teamId/resources/:resourceType/:resourceId/access` → `{ ok: true }`
- `GET /v1/organizations/:teamId/machines` → `BackendOrganizationMachineView[]`
- `PUT /v1/machines/:id/account-preference` with `{ enabled: boolean }` → `BackendMachineView`

## Out of scope

- Organization-level MCP server storage, syncing, and OAuth/secret handling (separate follow-up that will consume `BackendResourceAccess` and `ResourceAccessDialog`).
- Changing existing Space-level member permissions (`memberships.spaceAccess` / `membership_spaces`).
- Adding third-party/non-owner SSH-only (unpaired) machines.

---

## Stage 1 — Protocol, schema v43, and generic organization resource access engine

**Depends on:** None.
**Stage task:** `CLO-1119`
**Assignment:** Thread (`code` role), working in `/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy`.

**This stage:** Establishes the shared protocol types, database schema v43 (both SQLite and PostgreSQL), and the generic `BackendResourceAccess` engine + HTTP routes so Stages 2 and 3 can proceed in parallel against fixed contracts. Encodes the four-mode access model (`owner`, `admins`, `all`, `selected`), separation of management vs. usage, Personal-org rejection, and transactional revocation epochs.

- [x] Complete
  - [x] Protocol types and `BackendRoutes` entries added in `packages/protocol/src/backend.ts`
  - [x] SQLite and PostgreSQL schema upgraded from v42 to v43 (`organization_resource_access`, `organization_resource_members`, `organization_resource_epochs`, `user_machine_preferences`) plus migration & `importSqlite.ts` parity
  - [x] Generic `BackendResourceAccess` service implemented in `apps/daemon/src/backend/resourceAccess.ts` (`getAccess`, `setAccess`, `removeAccess`, `canUseResource`, `listSharesForResource`, `listResourcesForTeam`, `resourceEpoch`, cleanup helpers)
  - [x] Generic routes `GET|PUT|DELETE /v1/organizations/:teamId/resources/:resourceType/:resourceId/access` mounted and validated (enforcing Personal-org rejection, active member validation for `selected`, owner+admin check on initial `'machine'` attach, admin-or-owner check on detach, audit events, and post-commit tunnel sweep hook)
  - [x] Focused unit & migration tests pass on SQLite (and PostgreSQL schema checks)

**Read**

- `AGENTS.md` — repo rules, Bun/Biome conventions, test runner rules
- `.briefback/org-shared-resources/research/index.md` — architecture map and constraints
- `apps/daemon/src/backend/access.ts` — `BackendAccess` helpers and active-user checks
- `apps/daemon/src/backend/store/organizations.ts` — Personal org check, audit events, `assertTeamAdminPrincipal`
- `apps/daemon/src/backend/postgres/README.md` — SQLite/Postgres parity conventions

**Files**

- `packages/protocol/src/backend.ts` — add resource access & shared machine types and `BackendRoutes` entries
- `apps/daemon/src/backend/machineSchema.ts` — add `ORGANIZATION_RESOURCE_ACCESS_SCHEMA` and `USER_MACHINE_PREFERENCES_SCHEMA`
- `apps/daemon/src/backend/sqlite.ts` — bump `SCHEMA_VERSION` to 43, add v42→v43 migration and fresh-DB init
- `apps/daemon/src/backend/postgres/sqliteSchema.ts` — keep SQLite baseline snapshot aligned with v43
- `apps/daemon/src/backend/postgres/schema.ts` — bump Postgres schema to v43, add tables/indexes and v42→v43 migration
- `apps/daemon/src/backend/postgres/importSqlite.ts` — add new tables in insertion order if listed
- `apps/daemon/src/backend/resourceAccess.ts` — create: generic organization resource access service (separate domain from machines/organizations so future resources like MCP reuse it directly)
- `apps/daemon/src/backend/http/routes/organizationsAndSpaces.ts` — mount `GET|PUT|DELETE /v1/organizations/:teamId/resources/:resourceType/:resourceId/access`
- `apps/daemon/src/backend/http/validation.ts` — add strict Zod schema for resource access input
- `apps/daemon/test/backend-resource-access.test.ts` — create: focused tests for all 4 modes, admin manage vs use, Personal org rejection, epoch bumps, and SQLite v42→v43 upgrade

**Done when:** Protocol compiles, SQLite & Postgres schemas upgrade cleanly to v43, and `/v1/organizations/:teamId/resources/:resourceType/:resourceId/access` enforces all four modes, role rules, and epoch bumps with passing tests.
**Verify:** `bun --cwd packages/protocol run typecheck && bun --cwd apps/daemon test test/backend-resource-access.test.ts --timeout 20000 && bun --cwd apps/daemon run typecheck`
**Evidence:** Committed in `a5eddda23` (thread `cht_01MB1AJ8XX85ZBM43MHAF8YFGJ`). Protocol typecheck (exit 0), daemon typecheck (exit 0), `backend-resource-access.test.ts` (6/6), `backend-upgrade.test.ts` + `stage-c1-survivors.test.ts` + `backend-access.test.ts` (31/31), `backend-invitations.test.ts` (11/11), Biome check (exit 0). Live PostgreSQL tests skipped (`CLOWDY_TEST_POSTGRES_URL` unset).

---

## Stage 2 — Shared devices backend, tunnel scoping, and account preferences

**Depends on:** Stage 1 (`CLO-1119`).
**Stage task:** `CLO-1121`
**Assignment:** Thread (`code` role), working in `/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy` (parallel with Stage 3).

**This stage:** Wires devices (`'machine'`) into `BackendResourceAccess` as its first consumer. Enables multi-organization sharing, member workspace authorization (requiring Remote access + member client trust), strict organization Space scoping in `TunnelRequestProxy` and `handleSpaceEnsure`, worker Space resolution for shared org Spaces, live revocation epochs on access/membership changes, automatic detach on owner removal (keeping on demotion), `GET /v1/organizations/:teamId/machines`, and `PUT /v1/machines/:id/account-preference`.

- [x] Complete
  - [x] `canUseMachine`, `usableMachineTeamIds`, `resolveWorkspaceAccess`, `authorizeWorkspaceAccess` support `'member'` access via `BackendResourceAccess` (requiring `controllerRequired` + `clientTrustApproved` for both owner and member)
  - [x] `buildMachineView` / `listMachines` / `getMachine` populate `ownerName`, `organizationShares`, `usableTeamIds`, and `accountEnabled`
  - [x] `GET /v1/organizations/:teamId/machines` lists all attached devices for admins and usage-accessible devices for members
  - [x] `PUT /v1/machines/:id/account-preference` persists `user_machine_preferences` for the caller
  - [x] `TunnelRequestProxy` restricts `actor.spaceIds` for `'member'` callers strictly to Spaces in `usableTeamIds`, and `handleSpaceEnsure` / `resolveSpaceFor` / `assertChatOwner` enforce the exact same org Space boundary while allowing members to clone/ensure allowed org Spaces
  - [x] `computeWorkspaceEpochs` includes machine resource-access epochs and caller membership/usable-teams state, and mutations sweep active tunnels immediately
  - [x] Owner removal from org auto-detaches owned machines and releases claims; owner demotion keeps devices attached; machine revocation cleans up shares and preferences
  - [x] Focused backend & tunnel tests pass (including cross-org/Personal isolation, member client trust, live revocation, owner removal vs demotion, account preference)

**Read**

- `AGENTS.md` — repo rules
- `.briefback/org-shared-resources/plan.md` — settled decisions and shared contracts
- `apps/daemon/src/backend/resourceAccess.ts` — Stage 1 resource access API
- `apps/daemon/src/backend/workspace/requestProxy.ts` — tunnel request authorization and `spaceIds` forwarding
- `apps/daemon/src/backend/workspace/authorization.ts` — `computeWorkspaceEpochs` and live validation
- `apps/daemon/src/backend/tasks/context.ts` — `assertChatOwner` and worker execution checks

**Files**

- `apps/daemon/src/backend/machines/access.ts` — `canUseMachine`, `usableMachineTeamIds`, `canManageMachineInTeam`
- `apps/daemon/src/backend/machines/workspaceGrants.ts` — `resolveWorkspaceAccess`, `authorizeWorkspaceAccess` (add `'member'` + `usableTeamIds`, require `clientTrustApproved`)
- `apps/daemon/src/backend/machines/lifecycle.ts` — `buildMachineView`, `listMachines`, `getMachine`, `revokeMachine`, `listOrganizationMachines`, `setAccountMachinePreference`
- `apps/daemon/src/backend/machines.ts` — expose new `BackendMachines` methods
- `apps/daemon/src/backend/http/routes/machines.ts` — add `PUT /v1/machines/:id/account-preference`, update `handleSpaceEnsure` for shared org members, sweep tunnel on access mutations
- `apps/daemon/src/backend/http/routes/organizationsAndSpaces.ts` — add `GET /v1/organizations/:teamId/machines`, sweep tunnel after resource access `PUT`/`DELETE`
- `apps/daemon/src/backend/workspace/authorization.ts` — extend `computeWorkspaceEpochs` with resource access & membership epochs
- `apps/daemon/src/backend/workspace/requestProxy.ts` — scope `spaceIds` to `usableTeamIds` for `'member'` actors
- `apps/daemon/src/backend/store/spaces.ts` — allow worker `resolveSpaceFor` when machine is shared with `space.teamId` (for verified org member execution)
- `apps/daemon/src/backend/store/organizations.ts` — detach owner's machines & clean member grants on membership removal; bump epochs on role change; preserve machines on demotion
- `apps/daemon/src/backend/tasks/context.ts` — ensure `assertChatOwner` verifies `space.teamId` is in `usableTeamIds` for `'member'` actors
- `apps/daemon/test/backend-shared-machines.test.ts` — create: end-to-end backend + tunnel tests for shared devices, org Space boundaries, client trust, live revocation, and account preferences

**Done when:** Shared devices work end-to-end through backend routes and workspace tunnel with strict org Space isolation, member client trust, live epoch revocation, and passing tests.
**Verify:** `bun --cwd apps/daemon test test/backend-shared-machines.test.ts test/backend-machines.test.ts test/backend-daemon-tunnel.test.ts test/backend-access.test.ts --timeout 20000 && bun --cwd apps/daemon run typecheck`
**Evidence:** Committed in `213f5ecba` + review security fixes in `1bd8dc2f4` (thread `cht_01MB1B346XCMYKQ6ARYYQCXBBS`, task `CLO-1121` Done). 6 daemon test suites (82/82 passed, 1,064 assertions) + `backend-machine-workspace.test.ts` (5/5 passed) + post-review 4-suite regression run (61/61 passed, 737 assertions), daemon typecheck (exit 0), Biome check (exit 0). Live PostgreSQL not checked.

---

## Stage 3 — App stores, org-scoped device picker, and reusable Resource Access UI

**Depends on:** Stage 1 (`CLO-1119`).
**Stage task:** `CLO-1120`
**Assignment:** Thread (`code` role), working in `/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy` (parallel with Stage 2).

**This stage:** Builds the reusable organization Resource Access UI components, updates `RootStore` and `backendsStore` for shared member devices and per-account enable toggles, adds the Devices section to `OrganizationPage`, and adds organization sharing controls + "Use on this account" toggle to owned devices in `MachinesPage` (keeping Devices strictly owner-only).

- [x] Complete
  - [x] Reusable `ResourceAccessFields` and `ResourceAccessDialog` components built using `@clowdy/components` (4 modes: Only owner, Admins only, All members, Selected members with member checkboxes including admins, plus optional Detach action)
  - [x] `OrganizationDevices` section added to non-Personal organizations in `OrganizationPage`: admins see all org devices, can attach an owned device, open `ResourceAccessDialog` to edit access or detach, and toggle "Use on this account"; non-admin members see accessible org devices with online status, client trust prompt if unconfirmed, and "Use on this account" toggle
  - [x] `MachinesPage` keeps **Settings > Devices** strictly owner-only (never shows other users' shared devices), adds organization sharing control/dialog on owned devices (with Remote access warning/enable if off), and adds "Use on this account" toggle on owned remote machines
  - [x] `RootStore` and `backendsStore` allow `workspace.access === 'member'` in Space device selection, strictly filter shared machines by Space `teamId ∈ usableTeamIds`, exclude `accountEnabled === false` from auto-connect and pickers, and disconnect active enrolled sessions immediately when toggled off
  - [x] `useDevice` and client-trust notices handle unconfirmed members cleanly (instead of showing "owner only")
  - [x] i18n strings added to `packages/i18n/messages/desktop/en.json`, `es.json`, and `ru.json` (with pluralization and no trailing periods on single sentences)
  - [x] Focused Vitest suites pass (`ResourceAccessDialog`, `OrganizationPage`, `MachinesPage`, `RootStore` shared device scoping, `deviceBranches.test.ts`)

**Read**

- `AGENTS.md` — UI/spacing/copy rules, `List` component rule, `deviceBranches.test.ts` rule, Vitest runner rule
- `DESIGN.md` — spacing tokens, buttons, dialogs
- `packages/components/AGENTS.md` — design system component conventions
- `.briefback/org-shared-resources/plan.md` — settled decisions and shared contracts
- `packages/app/src/features/settings/organization/memberDialogs.tsx` — existing dialog and checkbox pattern
- `packages/app/src/features/settings/organization/OrganizationPeople.tsx` — existing organization section pattern
- `packages/app/src/features/backends/MachinesPage.tsx` — current Devices page
- `packages/app/src/stores/RootStore.ts` — `#otherMachines`, `spaceMachineChoices`, `#connectSpaceEnrolledPeers`, `availableCreateMachines`

**Files**

- `packages/app/src/features/settings/organization/ResourceAccessDialog.tsx` — create: generic reusable Resource Access fields and modal dialog for any organization resource (`machine`, future `mcp`, etc.)
- `packages/app/src/features/settings/organization/ResourceAccessDialog.module.css` — create: styles matching `Organization.module.css` and `DESIGN.md`
- `packages/app/src/features/settings/organization/OrganizationDevices.tsx` — create: organization Devices section and Attach Device dialog inside `OrganizationPage`
- `packages/app/src/features/settings/organization/OrganizationPage.tsx` — render `OrganizationDevices` for non-Personal organizations
- `packages/app/src/features/backends/ShareMachineDialog.tsx` — create: owned-device dialog listing administered organizations, Remote access check, and launching `ResourceAccessDialog`
- `packages/app/src/features/backends/MachinesPage.tsx` — filter to owned machines only; add Organizations sharing action/summary on owned devices; add "Use on this account" toggle on owned remote machines
- `packages/app/src/features/backends/backendActions.ts` — add helpers for `getResourceAccess`, `setResourceAccess`, `removeResourceAccess`, `listOrganizationMachines`, `setAccountMachinePreference`
- `packages/app/src/features/backends/backendsStore.ts` — update machine preference in directory cache cleanly
- `packages/app/src/features/backends/useDevice.ts` — allow `'member'` access and distinguish unconfirmed client from owner-only
- `packages/app/src/stores/RootStore.ts` — accept `'member'` access in Space device choices & auto-connect, filter by `usableTeamIds` for the Space's `teamId`, exclude `accountEnabled === false`, dispose enrolled peer when toggled off
- `packages/i18n/messages/desktop/en.json` — add new UI copy (no trailing periods on single sentences)
- `packages/app/src/features/settings/organization/ResourceAccessDialog.test.tsx` — create: unit tests for all 4 modes and selection rules
- `packages/app/src/features/settings/organization/OrganizationDevices.test.tsx` — create: admin & member views, attach/edit/detach, account toggle
- `packages/app/src/features/backends/MachinesPage.test.tsx` — verify owner-only list, org sharing controls, and account toggle
- `packages/app/src/stores/RootStore.test.ts` — verify org-scoped shared device filtering and `accountEnabled === false` exclusion/disconnect

**Done when:** Users can share owned devices across organizations from both Devices and Organizations settings via the reusable Resource Access dialog, mute unwanted devices per account, and see org-scoped shared devices only inside matching organization Spaces.
**Verify:** `bun --cwd packages/app run test src/features/settings/organization/ src/features/backends/MachinesPage.test.tsx src/daemon/deviceBranches.test.ts src/stores/RootStore.test.ts && bun --cwd packages/app run typecheck`
**Evidence:** Committed in `1187ecc50` (thread `cht_01MB1B34768BRBSM74PD2Z9X3K`, task `CLO-1120` Done). `packages/i18n` build (exit 0), scoped app tests (148/148 passed) + RootStore/EnrolledSpace tests (125/125 passed), `packages/app` typecheck (exit 0), Biome check on 24 files (exit 0). Visual checks verified in light/dark desktop and compact renders (`/tmp/clowdy-1120-org-final.png`, `/tmp/clowdy-1120-org-compact.png`, `/tmp/clowdy-1120-devices.png`, `/tmp/clowdy-1120-resource.png`, `/tmp/clowdy-1120-resource-narrow.png`, `/tmp/clowdy-1120-review-share.png`).

---

## Stage 4 — Integrated code review, visual review, verification, and delivery

**Depends on:** Stage 2 (`CLO-1121`), Stage 3 (`CLO-1120`).
**Stage task:** `CLO-1122`
**Assignment:** Coordinating chat + independent `review` thread (`cht_01MB1CCTB2W7FTYBEGV0VNNAXE`) + visual inspection.

**This stage:** Integrates Stages 1–3, runs an independent security & code review covering backend authorization/tunnel boundaries and frontend behavior, inspects rendered screenshots of all changed Settings UI at desktop and compact widths in light and dark themes, fixes any valid findings, runs integrated tests/typecheck/lint, and commits verified slices cleanly on `kachurun/devices`.

- [x] Complete
  - [x] Independent code & security review (`review` role) completed and all 9 valid findings resolved
  - [x] Visual inspection of Organizations > [Org] > Devices, Devices sharing controls & toggle, and ResourceAccessDialog at desktop and compact widths in both themes, with ShareMachineDialog access summary added and verified
  - [x] Integrated test, typecheck, and Biome lint checks pass across `packages/protocol`, `apps/daemon`, `packages/app`, `apps/desktop`, `apps/web`, and `packages/i18n`
  - [x] Verified commits landed on `kachurun/devices` (with `Co-Authored-By: Clowdy <noreply@clowdy.app>`), `CHANGELOG.md` updated, plan and tasks updated to Done

**Read**

- `DESIGN.md` — visual language and spacing tokens
- `AGENTS.md` — visual check, changelog, and commit rules

**Files**

- `CHANGELOG.md` — add user-facing entry under current date for shared organization devices and resource access

**Done when:** Review findings and visual defects are fixed, integrated tests/typecheck/lint are green, and all work is committed on `kachurun/devices` with tasks `CLO-1118`–`CLO-1122` marked Done.
**Verify:** Integrated protocol, daemon, desktop, web, and app focused test suites + typecheck + Biome lint + Electron/fixture visual screenshots.
**Evidence:** Independent review thread `cht_01MB1CCTB2W7FTYBEGV0VNNAXE` identified 9 defects (2 High, 4 Medium, 3 Low); all 9 fixed and verified: Desktop `BackendService` `'member'` workspace admission (`c65e72ec4`, `workspaceService.test.ts` 57/57 + focused `'member'` test + `apps/desktop` typecheck exit 0), backend GitHub/request org boundaries + non-disclosure (`1bd8dc2f4`, 61/61 passed + daemon typecheck exit 0), frontend/i18n fixes + `FirstDevice` shared device support (`1187ecc50`, 148/148 + 125/125 passed + app typecheck exit 0), `apps/web` tests (85/85 passed) and typecheck (exit 0), Biome check (exit 0). Remaining gap: live PostgreSQL runtime suite (`test/backend-postgres-import.test.ts`) was skipped because `CLOWDY_TEST_POSTGRES_URL` is unset in this environment.
