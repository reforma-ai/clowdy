# Organization Favicons, Rename, and Switcher Icons

Tracked in Clowdy: `CLO-1125` (parent)

## Settled Decisions

- **Editor placement & rename:** Add an **Organization** section at the top of **Settings → Organizations → [Org]** (for non-personal team organizations), mirroring the **Space** card (`Name` input with an inline clickable icon slot on the left and a hover `×` reset badge on the corner). Organization admins can both upload/clear the organization's favicon and rename the organization. Non-admin members see the organization name and icon read-only (or only see sections they have access to, without edit controls).
- **Personal organization:** Keeps the fixed `<User />` icon and cannot have a custom icon uploaded/cleared or be renamed (`409 conflict` on backend, no editor section in UI).
- **Fallback without custom icon:** Team organizations without an uploaded favicon show a colored rounded square with the first letter of their name (mirroring `ProjectIcon`), while Personal keeps `<User />`.
- **Where icons show:** Everywhere `OrganizationIcon` renders (Settings → Organizations list, Space Organization row/picker in `ProjectDetail`, `ShareMachineDialog`, Organization Name editor) **plus** the organization group headers (`MenuHeader`) inside the Space switcher (`ProjectSelect`).

## Shared Contracts

### Protocol (`packages/protocol/src/backend.ts`)
- `BackendTeam` (inherited by `BackendBrowserOrganization`): add optional `iconUpdatedAt?: number | null`.
- `BackendAuditAction`: add `'organization.renamed'` (and `'organization.icon-updated'` / `'organization.icon-cleared'` if helpful, or keep audit clean with `'organization.renamed'`).
- `BackendRoutes`:
  - `'PATCH /v1/organizations/:id'`: `{ body: { name: string }; response: BackendBrowserOrganization }`
  - `'GET /v1/organizations/:id/icon'`: `{ response: Uint8Array }`
  - `'PUT /v1/organizations/:id/icon'`: `{ response: { iconUpdatedAt: number } }`
  - `'DELETE /v1/organizations/:id/icon'`: `{ response: { ok: true } }`
- Browser session auth route (`POST /auth/organizations/update`): `{ teamId: string; name: string }` → `BackendBrowserOrganization`, mapped in `packages/app/src/features/backends/cloudWebAuth.ts` to `PATCH /v1/organizations/:id`.

### Database Schema v44 (SQLite & PostgreSQL)
- Table `organization_icons`:
  - SQLite (`authSchema.ts`): `CREATE TABLE IF NOT EXISTS organization_icons (teamId TEXT PRIMARY KEY REFERENCES teams(id), icon TEXT NOT NULL, updatedAt INTEGER NOT NULL);`
  - PostgreSQL (`postgres/schema.ts` + `postgres/sqliteSchema.ts`): matching table with `"teamId" TEXT COLLATE "C" PRIMARY KEY REFERENCES "teams"("id") DEFERRABLE INITIALLY IMMEDIATE`, `"icon" TEXT COLLATE "C" NOT NULL`, `"updatedAt" BIGINT NOT NULL`.
- Upgrade v43 → v44 in `sqlite.ts`, `postgres/schema.ts` (including `clowdy_postgres_schema` CHECK constraint), `machineSchema.ts` / `sqlite.ts` `SCHEMA_VERSION = 44`.
- `listTeams` and `enrichBrowserOrganization` LEFT JOIN `organization_icons` and populate `iconUpdatedAt` when present.

### Icon Storage & Validation Rules
- Reuse `MAX_SPACE_ICON_BYTES` (512 KB) and the exact same allowed media types (`image/png`, `image/jpeg`, `image/webp`, `image/gif`, `image/svg+xml`, `image/x-icon`, `image/vnd.microsoft.icon`) — extract or share helper cleanly from `spaceIcons.ts` / `organizationIcons.ts`.
- `GET /v1/organizations/:id/icon`: requires active membership in `teamId` (or backend admin); returns raw bytes with `content-type`, `x-content-type-options: nosniff`, `content-security-policy: default-src 'none'; sandbox`, `cache-control: no-store`; `404` when absent or Personal.
- `PUT /v1/organizations/:id/icon`: requires active org admin (`assertTeamAdminPrincipal`); rejects Personal org (`409`), empty (`400`), oversized (`413`), unsupported media type (`400`); stores `data:<mediaType>;base64,...` and returns `{ iconUpdatedAt }`. Also allow in `guards.ts` `bodyLimitForRoute` (512 KB limit).
- `DELETE /v1/organizations/:id/icon`: requires active org admin; rejects Personal org (`409`); deletes row and returns `{ ok: true }`.
- `PATCH /v1/organizations/:id` and `POST /auth/organizations/update`: requires active org admin; rejects Personal org (`409`); validates name via `nameOf(name)`; updates `teams.name`, records `'organization.renamed'` audit event, returns enriched `BackendBrowserOrganization`.

## Stages

1. **Stage 1 (`CLO-1126`) — Protocol, schema v44, organization icon & rename backend**
   - Scope: `packages/protocol/src/backend.ts`, `apps/daemon/src/backend/**`, `apps/daemon/test/**`
   - Outcome: Schema v44 (SQLite + Postgres parity), `organization_icons` storage & routes, `PATCH /v1/organizations/:id` + `/auth/organizations/update`, Personal org 409 guards, full daemon test coverage.
   - Checks: `bun run --cwd packages/protocol typecheck`, `bun run --cwd apps/daemon typecheck`, focused daemon tests (`backend-organization-icons.test.ts`, `backend-upgrade.test.ts`, `backend-space-personal-icons-move.test.ts`, `backend-access.test.ts`), Biome check.

2. **Stage 2 (`CLO-1128`, depends on `CLO-1126`) — App icon store, colored initial fallback, Organization editor UI, switcher icons**
   - Scope: `packages/app/src/**`, `packages/i18n/messages/desktop/{en,ru,es}.json`
   - Outcome: `OrganizationIconsStore` on `RootStore` fetching/caching blob URLs keyed by `(connectionId, teamId, iconUpdatedAt)` via `backends.readBinary`; updated `OrganizationIcon` (uploaded image -> colored initial square -> `<User />` for Personal); `OrganizationPage` top **Organization** section with Space-style Name input + inline icon upload/reset + admin rename; `cloudWebAuth.ts` `organizations/update` mapping; `ProjectSelect` group headers with `<OrganizationIcon>`; `en`/`ru`/`es` i18n keys and Vitest tests.
   - Checks: `bun run --cwd packages/i18n build`, focused app Vitest suites (`OrganizationPage` / `WebAdminSettings`, `ProjectSelect`, `ShareMachineDialog` / `MachinesPage`), `packages/app` typecheck, Biome check.

3. **Stage 3 (`CLO-1127`, depends on `CLO-1128`) — Independent code review, Electron visual check, and delivery**
   - Scope: Independent review (`review` thread), fix any findings, Electron screenshots of Organizations list, Organization detail page (light/dark/compact, with custom icon + initial fallback), `ProjectSelect` dropdown with org icons, and `ShareMachineDialog`, final verification and commit on `kachurun/devices`.
