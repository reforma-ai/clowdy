# Organization-Shared MCP Servers

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** Deliver organization-wide and Space-shared MCP servers backed by encrypted Cloud storage, reusing `BackendResourceAccess` and `ResourceAccessDialog`, with worker runtime sync, per-user OAuth isolation on shared devices, and dual management UI in **Settings > Agents > MCPs** and **Settings > Organizations > [Org]**.

**Approach:** Extend `BACKEND_ORGANIZATION_RESOURCE_TYPES` with `'mcp'`, add server-side AES-256-GCM encryption (`BackendSecretBox`) and schema v45 (`organization_mcp_servers`, `user_mcp_preferences`) across SQLite and PostgreSQL, build `BackendMcpService` with write-only secret handling and worker runtime resolution, integrate shared MCPs into the local daemon's `McpService` + `Driver` with per-actor OAuth isolation, and expose 3-level MCP management (`Global` / `Organizations` / `Spaces` + `Inherited from [Org]`) plus the **MCP servers** mirror section inside `OrganizationPage`.

**Feature task:** `CLO-1136`

## Settled Decisions

- **Transports:** Support both `http` and `stdio` MCP servers at organization and shared-Space levels.
- **Credentials & OAuth:**
  - Static secrets (Bearer token, custom HTTP headers, `stdio` env vars) are encrypted at rest on the Cloud backend (AES-256-GCM) and synced only to authorized worker daemons for active runs.
  - Secrets are **write-only** in Settings APIs: UI endpoints return only metadata (`hasBearerToken`, `headerNames`, `envKeys`), never raw secret values. Updating an MCP supports preserving unchanged secret keys (`null` value for an existing key or omitting `env`/`headers`).
  - OAuth 2.1 interactive sign-in stays **personal per user** on each device. On shared devices, local OAuth storage (`McpAuthStore`), OAuth flows (`McpOAuthManager`), and loopback proxy routes (`McpProxy`) are isolated per actor (`actorKey`) so one user's OAuth token can never leak into another user's run.
- **Scoping & Precedence:**
  - Organization-wide MCPs (`spaceId = null`) apply to all Spaces of that organization.
  - Space-shared MCPs (`spaceId = <spaceId>`) apply only to that specific Space within the organization.
  - Precedence (later overrides earlier by lowercase server name):
    `Local Global` -> `Organization MCP` -> `Space Shared MCP` -> `Repo .clowdy/.mcp.json` -> `Space Local UI`.
  - Shared MCPs (especially `stdio`) run strictly inside Spaces belonging to the organization that shared them, never in Personal Spaces or other organizations.
- **Access Control & Member Overrides:**
  - Reuses `BackendResourceAccess` (`resourceType = 'mcp'`) with modes `admins`, `all` (default on create), `selected` (and `owner` supported by the underlying engine).
  - Organization administrators can create, edit, change access (`ResourceAccessDialog`), and delete org/shared-Space MCPs. A shared MCP is in use: the dialogs have no organization-level enabled switch beside sharing, and only a server whose stored `enabled` is off shows the switch that turns it back on.
  - Non-admin members see only MCPs they have usage access to (`canUse = true`, and for Space-scoped MCPs only Spaces they can access), with `access.userIds` redacted to `[]`. They cannot edit or delete org MCPs, but can toggle their personal `accountEnabled` switch (`user_mcp_preferences`, default `true`) and manage their own OAuth sign-in.
  - Personal organizations cannot share MCPs (`GET` returns empty, mutations return `400`).
- **Dual UI Entry Points:**
  - **Settings > Agents > MCPs (`McpSection`):** Scope selector with `Global` and the Spaces, without the organizations: a Space already shows the org-wide MCPs. In an org Space, one switch in the dialog shares an MCP with all members (the **Access** button of its row narrows that later); admins can also promote an existing local Space MCP to shared, and below Space MCPs see a compact **Inherited from [Org]** block for org-wide MCPs.
  - **Settings > Organizations > [Org] (`OrganizationMcpServers`):** Mirror **MCP servers** section next to People, Spaces, and Devices showing all org-wide and Space-scoped shared MCPs of that organization (with Space label/chip), add/edit/access/delete for admins, and accessible list + personal toggle for members. Works on both Desktop and Web.

## Shared Contracts

### Protocol (`packages/protocol/src/backend.ts`, `packages/protocol/src/mcp.ts`, `packages/protocol/src/backendWorkspace.ts`)

1. `BACKEND_ORGANIZATION_RESOURCE_TYPES = ['machine', 'mcp'] as const`
2. New audit actions in `BackendAuditAction`: `'mcp.created' | 'mcp.updated' | 'mcp.deleted'`
3. Backend MCP contracts (`packages/protocol/src/mcp.ts`, re-exported by `@clowdy/protocol`):
   - `BackendMcpServer`:
     ```ts
     export interface BackendMcpServer {
         id: string;
         teamId: BackendTeamId;
         spaceId: BackendSpaceId | null;
         name: string;
         transport: McpTransport;
         enabled: boolean;
         command?: string;
         args?: string[];
         envKeys?: string[];
         url?: string;
         headerNames?: string[];
         hasBearerToken?: boolean;
         access: {
             mode: BackendResourceAccessMode;
             userIds: BackendUserId[];
         };
         canUse: boolean;
         canManage: boolean;
         accountEnabled: boolean;
         createdByUserId: BackendUserId;
         createdAt: number;
         updatedAt: number;
     }
     ```
   - `BackendMcpServerInput`:
     ```ts
     export interface BackendMcpServerInput {
         spaceId?: BackendSpaceId | null;
         name: string;
         transport: McpTransport;
         enabled?: boolean;
         command?: string;
         args?: string[];
         /** Omitted preserves existing env on update; record replaces env where `null` preserves that key's saved value. */
         env?: Record<string, string | null>;
         url?: string;
         /** Omitted preserves existing headers on update; record replaces headers where `null` preserves that header's saved value. */
         headers?: Record<string, string | null>;
         access?: BackendResourceAccessInput;
     }
     ```
   - `BackendMcpServerPatch`: `Partial<BackendMcpServerInput>`
   - `BackendRuntimeMcpServer`:
     ```ts
     export interface BackendRuntimeMcpServer extends McpServerConfig {
         teamId: BackendTeamId;
         spaceId: BackendSpaceId | null;
         level: 'organization' | 'space';
         hasStaticAuth?: boolean;
     }
     ```
   - `McpServerSharedMeta` (optional `shared?: McpServerSharedMeta` on `McpServerEntry`):
     ```ts
     export interface McpServerSharedMeta {
         backendId: string;
         teamId: string;
         teamName?: string;
         spaceId: string | null;
         serverId: string;
         level: 'organization' | 'space';
         canManage: boolean;
         accountEnabled: boolean;
         hasBearerToken?: boolean;
         headerNames?: string[];
         envKeys?: string[];
         access?: {
             mode: BackendResourceAccessMode;
             userIds: string[];
         };
     }
     ```
4. Backend HTTP routes (`BackendRoutes` in `packages/protocol/src/backend.ts`):
   - `GET /v1/organizations/:teamId/mcp` (query `{ spaceId?: string }`) -> `{ servers: BackendMcpServer[] }`
   - `POST /v1/organizations/:teamId/mcp` (body `BackendMcpServerInput`) -> `BackendMcpServer`
   - `PATCH /v1/organizations/:teamId/mcp/:id` (body `BackendMcpServerPatch`) -> `BackendMcpServer`
   - `DELETE /v1/organizations/:teamId/mcp/:id` -> `{ ok: true }`
   - `PUT /v1/organizations/:teamId/mcp/:id/account-preference` (body `{ enabled: boolean }`) -> `BackendMcpServer`
   - `GET /v1/spaces/:spaceId/mcp` -> `{ servers: BackendMcpServer[]; teamName: string }` (metadata without raw secrets; works for clients and workers acting for chat owner)
   - `GET /v1/spaces/:spaceId/mcp/runtime` -> `{ servers: BackendRuntimeMcpServer[] }` (worker-only decrypted runtime configs for authorized `(spaceId, userId)`, filtered to `enabled && accountEnabled`)
5. Daemon workspace relay policy (`packages/protocol/src/backendWorkspace.ts`):
   - `mcp-list`, `mcp-probe`, `mcp-oauth-start`, `mcp-oauth-finish`, `mcp-oauth-sign-out`: remove `ownerOnly: true` (allow `'member'` on shared devices, with daemon-side strict scoping so members only see/auth shared + repo MCPs in their visible Space and never the owner's local MCPs or provider configs).
   - `mcp-provider-config`, `mcp.upsert`, `mcp.setEnabled`, `mcp.remove`: stay strictly `ownerOnly: true`.

---

## Stage 1 — Protocol, schema v45, encrypted backend MCP service, and HTTP routes

**Depends on:** None.
**Stage task:** `CLO-1137`
**Assignment:** Thread (`code` role), working in `/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy`.

**This stage:** Establishes all shared protocol contracts, AES-256-GCM backend secret encryption (`BackendSecretBox`), schema v45 across SQLite and PostgreSQL (`organization_mcp_servers`, `user_mcp_preferences`), `BackendMcpService` wired into `BackendResourceAccess`, and all `/v1/organizations/:teamId/mcp*` + `/v1/spaces/:spaceId/mcp*` HTTP routes.

- [x] Complete
  - [x] Protocol types, `BACKEND_ORGANIZATION_RESOURCE_TYPES`, audit actions, `BackendRoutes`, and `backendWorkspace.ts` member MCP relay admission updated
  - [x] `BackendSecretBox` implemented with AES-256-GCM, AAD binding, `CLOWDY_BACKEND_SECRET_KEY` support, and `<directory>/backend-secrets.key` fallback
  - [x] Schema v45 migration and fresh-DB init implemented identically in SQLite (`sqlite.ts`, `postgres/sqliteSchema.ts`) and PostgreSQL (`postgres/schema.ts`), keeping `importSqlite.ts` parity
  - [x] `BackendResourceAccess` supports `'mcp'` (verifies active `organization_mcp_servers` row, prevents non-disclosure oracle, preserves org-admin authority)
  - [x] `BackendMcpService` implemented with CRUD, write-only secret merging (`null` preserves existing key), Space ownership checks, Space deletion/move cleanup, per-user `accountEnabled` preference, metadata listing (`listForTeam`, `listForSpace`), and worker-only decrypted runtime resolution (`runtimeForSpace` using `assertChatOwner` + `canUseResource`)
  - [x] All backend HTTP routes mounted with strict Zod validation and audit logging
  - [x] Focused unit, route, security, and v44->v45 upgrade tests pass

**Files (exclusive ownership in Stage 1)**
- `packages/protocol/src/mcp.ts`
- `packages/protocol/src/backend.ts`
- `packages/protocol/src/backendWorkspace.ts`
- `packages/protocol/src/backendWorkspace.test.ts`
- `apps/daemon/src/backend/secretBox.ts` (new)
- `apps/daemon/src/backend/mcpSchema.ts` (new)
- `apps/daemon/src/backend/mcp.ts` (new)
- `apps/daemon/src/backend/sqlite.ts`
- `apps/daemon/src/backend/postgres/sqliteSchema.ts`
- `apps/daemon/src/backend/postgres/schema.ts`
- `apps/daemon/src/backend/resourceAccess.ts`
- `apps/daemon/src/backend/store.ts`
- `apps/daemon/src/backend/store/deleteSpace.ts`
- `apps/daemon/src/backend/store/spaces.ts`
- `apps/daemon/src/backend/server.ts`
- `apps/daemon/src/backend/http/routes/types.ts`
- `apps/daemon/src/backend/http/routes/organizationsAndSpaces.ts`
- `apps/daemon/src/backend/http/validation.ts`
- `apps/daemon/test/backend-mcp.test.ts` (new)
- `apps/daemon/test/backend-upgrade.test.ts`
- `apps/daemon/test/backend-resource-access.test.ts`

**Verify:**
- `bun run --cwd packages/protocol typecheck`
- `cd packages/protocol && bun run test src/backendWorkspace.test.ts`
- `bun --cwd apps/daemon test test/backend-mcp.test.ts test/backend-resource-access.test.ts test/backend-upgrade.test.ts --timeout 20000`
- `bun run --cwd apps/daemon typecheck`
- `bunx biome check` on changed files

---

## Stage 2 — Worker MCP sync, daemon merge precedence, and per-user OAuth isolation

**Depends on:** Stage 1 (`CLO-1137`).
**Stage task:** `CLO-1138`
**Assignment:** Thread (`code` role), working in `/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy` (parallel with Stage 3).

**This stage:** Wires the execution daemon and worker client to fetch shared org/Space MCPs from the backend for linked Spaces (respecting chat `ownerUserId` on shared devices), merges them in strict precedence order into `McpService` and `Driver`, isolates `McpAuthStore`/`McpOAuthManager`/`McpProxy` per actor on shared devices, and enforces member-only scoping on `/v1/mcp*` HTTP routes.

- [x] Complete
  - [x] `apps/daemon/src/backend/client.ts` & `apps/daemon/src/backend/worker/mcp.ts` fetch `/v1/spaces/:spaceId/mcp` (catalog metadata) and `/v1/spaces/:spaceId/mcp/runtime` (decrypted runtime configs) with `execution` headers (`ownerUserId`, `chatId`, `runId`), short timeout, and graceful cache/fallback on offline backend
  - [x] `McpAuthStore`, `McpOAuthManager`, and `McpProxy` isolate OAuth state, pending flows, tokens, and proxy routes by `authOwnerKey` (`owner` keeps legacy plain `serverId` keys; non-owner members use hashed actor prefix)
  - [x] `McpService` merges `Local Global -> Org MCP -> Space Shared MCP -> Repo .clowdy/.mcp.json -> Space Local UI`, includes shared MCPs in `catalog(project, actor)` and `findServer(id, project, actor)` without leaking decrypted static secrets, and restricts non-owner actors strictly to visible Space shared + repo MCPs (no owner local MCPs, no provider configs, no `configPath`)
  - [x] `apps/daemon/src/http/routes.ts` passes `actorOf(request)` to `mcp.catalog`, `mcp.probe`, `mcp.startOAuth`, `mcp.finishOAuth`, `mcp.signOutOAuth` (rejecting global `/v1/mcp` without `projectId` for non-owners)
  - [x] `apps/daemon/src/runs/driver.ts` resolves shared MCPs asynchronously per run using `memoryExecutionOf` / chat owner before `buildRequest`
  - [x] Focused daemon tests pass (merge precedence, member isolation on shared devices, per-user OAuth token isolation, offline backend fallback, end-to-end backend -> worker -> `McpService` runtime flow)

**Files (exclusive ownership in Stage 2)**
- `apps/daemon/src/backend/client.ts`
- `apps/daemon/src/backend/worker/mcp.ts` (new)
- `apps/daemon/src/mcp/authStore.ts`
- `apps/daemon/src/mcp/oauth.ts`
- `apps/daemon/src/mcp/proxy.ts`
- `apps/daemon/src/mcp/settings.ts`
- `apps/daemon/src/mcp/service.ts`
- `apps/daemon/src/http/routes.ts`
- `apps/daemon/src/runs/driver.ts`
- `apps/daemon/test/mcp-org-shared.test.ts` (new)
- `apps/daemon/test/mcp-service.test.ts`
- `apps/daemon/test/mcp-oauth.test.ts`

**Verify:**
- `bun --cwd apps/daemon test test/mcp-org-shared.test.ts test/mcp-service.test.ts test/mcp-oauth.test.ts test/acp-mcp.test.ts --timeout 20000`
- `bun run --cwd apps/daemon typecheck`
- `bunx biome check` on changed files

---

## Stage 3 — Organization MCPs UI in Agents > MCPs and Organizations > [Org]

**Depends on:** Stage 1 (`CLO-1137`).
**Stage task:** `CLO-1139`
**Assignment:** Thread (`code` role), working in `/Users/bionic/Clowdy/workspaces/clowdy/T8W2A27H/clowdy` (parallel with Stage 2).

**This stage:** Builds the frontend experience for Organization and Space-shared MCPs across both **Settings > Agents > MCPs** and **Settings > Organizations > [Org]**, reusing `ResourceAccessFields`/`ResourceAccessDialog`, supporting write-only secret editing, member personal toggles, OAuth sign-in, and full Desktop + Web compatibility.

- [x] Complete
  - [x] Backend action helpers added in `packages/app/src/features/backends/backendActions.ts` (and fixture handlers in `fixtureBackends.ts` for deterministic testing and visual screenshots)
  - [x] `ResourceAccessFields` / `ResourceAccessDialog` supports `hideOwnerMode` (or clean org-owned mode options `admins` / `all` / `selected`) for organization-owned resources like MCPs while preserving existing `'machine'` behavior
  - [x] Reusable `OrganizationMcpDialog` (or extended `McpServerForm`) supports HTTP + stdio, write-only secrets (Bearer token, headers, env vars with keep/replace UX), Space scope (`All Spaces` vs specific Space when opened from Organization, or `Only me` vs `Share with [Org]` when opened from an org Space), and inline `ResourceAccessFields`
  - [x] `McpSection.tsx` updated with 3-level scope selector (`Global`, `Organizations`, `Spaces`), Space-shared MCP badges & admin actions (including promoting a local Space MCP to shared), read-only + personal toggle + OAuth actions for members, and compact **Inherited from [Org]** card in org Spaces
  - [x] `OrganizationMcpServers.tsx` added to `OrganizationPage.tsx` (for non-Personal orgs, right after `OrganizationDevices`) mirroring `OrganizationDevices` for both Desktop and Web
  - [x] i18n strings added to `packages/i18n/messages/desktop/{en,es,ru}.json` (and `web/{en,es,ru}.json` if needed) with no trailing periods on single sentences and no decorative middle dots
  - [x] Focused Vitest tests pass (`McpSection.test.tsx`, `OrganizationMcpServers.test.tsx`, `ResourceAccessDialog.test.tsx`)

**Files (exclusive ownership in Stage 3)**
- `packages/app/src/features/backends/backendActions.ts`
- `packages/app/src/features/backends/fixtureBackends.ts`
- `packages/app/src/features/settings/organization/ResourceAccessDialog.tsx`
- `packages/app/src/features/settings/organization/OrganizationMcpServers.tsx` (new)
- `packages/app/src/features/settings/organization/OrganizationMcpServers.test.tsx` (new)
- `packages/app/src/features/settings/organization/OrganizationPage.tsx`
- `packages/app/src/features/settings/mcp/McpSection.tsx`
- `packages/app/src/features/settings/mcp/McpSection.module.css`
- `packages/app/src/features/settings/mcp/McpServerRow.tsx`
- `packages/app/src/features/settings/mcp/McpServerRow.module.css`
- `packages/app/src/features/settings/mcp/McpServerDialog.tsx`
- `packages/app/src/features/settings/mcp/McpServerDialog.module.css`
- `packages/app/src/features/settings/mcp/useMcp.ts`
- `packages/app/src/features/settings/mcp/McpSection.test.tsx`
- `packages/app/src/features/settings/organization/ResourceAccessDialog.test.tsx`
- `packages/i18n/messages/desktop/en.json`
- `packages/i18n/messages/desktop/es.json`
- `packages/i18n/messages/desktop/ru.json`
- `packages/i18n/messages/web/en.json`
- `packages/i18n/messages/web/es.json`
- `packages/i18n/messages/web/ru.json`

**Verify:**
- `bun run --cwd packages/i18n build`
- `cd packages/app && bun run test src/features/settings/mcp/ src/features/settings/organization/ src/daemon/deviceBranches.test.ts`
- `bun run --cwd packages/app typecheck`
- `bun run --cwd apps/web typecheck`
- `bunx biome check` on changed files

---

## Stage 4 — Independent security & code review, visual inspection, verification, and delivery

**Depends on:** Stage 2 (`CLO-1138`), Stage 3 (`CLO-1139`).
**Stage task:** `CLO-1140`
**Assignment:** Coordinating chat + independent `review` thread + visual inspection.

**This stage:** Runs an independent security & code review covering secret encryption, cross-org/Space boundaries, per-user OAuth isolation on shared devices, and Desktop/Web UI parity; visually inspects rendered light/dark screenshots of **Agents > MCPs** (Org scope, Space scope with Inherited from [Org], and share dialog) and **Organizations > [Org] > MCP servers** at desktop and compact widths; fixes all valid findings; runs integrated checks; updates `CHANGELOG.md`; commits verified slices on `kachurun/devices`.

- [x] Complete
  - [x] Independent `review` thread completed and all 5 valid frontend findings + 2 visual polish items fixed & re-verified (0 defects in backend security/encryption and daemon OAuth/sync)
  - [x] Visual inspection of Electron/fixture screenshots in light and dark themes at desktop (1200x960) and compact (760x960) widths passed with zero alignment/overflow defects
  - [x] Integrated tests, typecheck, and Biome lint green across `packages/protocol` (294 tests), `apps/daemon` (7 MCP/backend suites), `packages/app` (46 MCP/org tests), `apps/desktop` (typecheck), `apps/web` (85 tests + typecheck), and `packages/i18n` (build)
  - [x] `CHANGELOG.md` updated and verified commits landed on `kachurun/devices` with `Co-Authored-By: Clowdy <noreply@clowdy.app>`
  - [x] Tasks `CLO-1136`–`CLO-1140` updated to Done

**Remaining gaps:**
- Live PostgreSQL runtime suite (`apps/daemon/test/backend-postgres-import.test.ts`) skipped because `CLOWDY_TEST_POSTGRES_URL` is unset in this environment (SQLite/PostgreSQL schema parity and v44->v45 SQLite migration passed).
- Unrelated pre-existing failure in `packages/app/src/daemon/deviceBranches.test.ts` on `features/agents/DeviceMenu.tsx` (outside our changes).
