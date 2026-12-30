# Collaboration Backend

**Status:** architecture verified 2026-12-22 @ a9897823c, hosting boundary checked 2026-12-30 @ fc03143dc

## What it is

Clowdy's standalone collaboration server (`apps/daemon/src/backend/`), hosted independently from the execution daemon via `clowdy-server` (the `backend` role). It stores users, Organizations, Spaces, tasks, invitations, scoped settings, agent memory, and machine pairings over dual SQLite and PostgreSQL storage, and tunnels workspace requests to enrolled execution daemons.

## Why this shape

- **Bun runtime + dual storage (`BackendDatabase`):** Keeps `clowdy-server` and the execution daemon on a single Bun runtime (`backend.js`, `backend-admin.js`, `machine.js`) supporting both `bun:sqlite` and PostgreSQL (`Bun.SQL`). Revisit only if the hosted cloud backend splits into a separate standalone service.
- **Leaf primitives outside `store.ts`:** `BackendError`, `digest`, `nameOf`, and BigInt-safe row helpers (`databaseRow`, `queryOne`, `queryAll`) sit in leaf modules (`errors.ts`, `crypto.ts`, `names.ts`, `database.ts`) instead of `store.ts`, eliminating circular imports across domain slices.
- **Domain slices behind composition roots:** `BackendStore` (`store.ts`), `BackendTasks` (`tasks.ts`), `BackendMachines` (`machines.ts`), `BackendDaemonTunnel` (`workspace/tunnel.ts`), `BackendAuthHttp` (`authHttp.ts`), `BackendPublicAccounts` (`publicAccounts.ts`), and `startBackend` (`server.ts`) compose focused slice modules rather than exposing pure forwarding barrels.
- **Caller-owned `BackendTransaction`:** `database.ts` uses `AsyncLocalStorage` to forbid nested `db.read`/`db.write` calls. All domain slices accept `tx: BackendTransaction` from their caller and preserve SQLite/PostgreSQL dialect branches.
- **Strict Zod boundary preserving `BackendError`:** HTTP JSON bodies are parsed with streaming byte caps (`http/validation.ts`) and `z.strictObject(...)` (with `z.object(...)` on `membershipChangeSchema` so spread row keys are stripped, and `z.unknown()` pass-throughs where domain checks emit specific error messages or status codes), mapping validation failures to `BackendError('invalid', ...)` with no `issues` array. Disabled-feature `404` checks on `/auth/*` run before body parsing, and routes using `readJson` require valid JSON or empty bodies (not whitespace-only). Revisit error formatting only on a coordinated protocol bump.

## Owners

- **Primitives & storage:** `errors.ts` (`BackendError`), `crypto.ts` (`digest`), `names.ts` (`nameOf`), `database.ts` (`SqliteBackendDatabase`, `PostgresBackendDatabase`, `queryOne`, `queryAll`, `databaseNumber`), `sqlite.ts` (`openBackendSqlite`, `SCHEMA_VERSION`), `postgres/schema.ts`, `postgres/sqliteSchema.ts`, `postgres/importSqlite.ts`, `access.ts` (`BackendAccess`)
- **Accounts, orgs, spaces & audit:** `store.ts` (`BackendStore`) composing `store/{audit,credentials,organizations,revocation,spaceIcons,spaces,users}.ts`
- **Tasks & retention:** `tasks.ts` (`BackendTasks`, `BackendTaskFileEffects`, `NeedsSpaceInitError`, `assertChatOwner`) composing `tasks/{aiMembers,archive,attachments,board,claims,comments,context,folders,import,labels,machineChats,mutations}.ts`, plus `taskRetention.ts` (`BackendTaskRetention`) and `attachmentQuota.ts` (`BackendAttachmentQuota`)
- **Machines & workspace tunnel:** `machines.ts` (`BackendMachines`) composing `machines/{access,lifecycle,pairing,requests,workspaceGrants}.ts`; `workspace/tunnel.ts` (`BackendDaemonTunnel`) composing `workspace/{authorization,ensure,requestProxy,socket,wire}.ts`
- **HTTP, browser auth & routes:** `server.ts` (`startBackend`), `http/{dispatch,guards,rateLimit,validation,workerHub}.ts`, `http/routes/{githubExecution,machines,organizationsAndSpaces,tasks,types,usersAndAuth}.ts`; `authHttp.ts` (`BackendAuthHttp`) composing `auth/{publicRoutes,schemas,sessionRoutes}.ts`; `publicAccounts.ts` (`BackendPublicAccounts`) composing `publicAccounts/{context,recoveryAndEmail,signup}.ts`; `auth.ts`, `social.ts`, `socialProviders.ts`, `clientTrust.ts`, `invitations.ts`, `profiles.ts`, `web.ts`
- **Settings, memory & GitHub:** `settings.ts`, `memory.ts`, `github.ts`, `githubChannel.ts`, `githubIssuer.ts`, `githubOperations.ts`
- **Entrypoints & daemon-side client:** `main.ts` (`backend.js`), `admin.ts` (`backend-admin.js`), `client.ts`, `taskStart.ts`, and `worker/` (`cli.ts` → `machine.js`, `worker.ts`, `tunnel.ts`, `store.ts`, etc.)

## Connected to

- `packages/protocol/src/{backend,backendWorkspace}.ts` — route types and tunnel allowlist (`packages/protocol/src/commands.ts` supplies `aiMemberSchema`, and `packages/protocol/src/backendSettings.ts` supplies `backendSettingsSchema`)
- `apps/daemon/scripts/{bundle,server-bundle}.ts` — bundles `backend/main.ts`, `backend/admin.ts`, and `backend/worker/cli.ts`
- `apps/daemon/src/{daemon,commands/*,http/*,runs/*}` — consumes `backend/client.ts`, `backend/taskStart.ts`, and `backend/worker/*` only (never backend server/DB modules)
- [Desktop backend integration](../../../apps/desktop/src/main/backends/) — connects to the hosted backend, caches collaboration data, and retires the old local backend process
- `apps/web/` — static SPA served by `web.ts` against `/auth/*` and `/v1/*`

## If you change this

- **Hits:** `http/validation.ts` for shared schemas (`roleSchema`, `spaceAccessSchema`, `profileUpdateSchema`, `createOrganizationSchema`, `issueInvitationSchema`) used by both `/v1/*` and `/auth/*`; `http/routes/*` for `/v1/*` schemas (respecting `z.strictObject` and caller-side empty-body `{}` defaults); `postgres/schema.ts` whenever changing SQLite tables/columns in `sqlite.ts`.
- **Does not hit:** `apps/daemon/src/domain/` and `apps/daemon/src/http/` (those belong to the execution daemon's native SQLite/HTTP layer, not the collaboration backend); `apps/daemon/src/backend/worker/*` does not run inside the backend server process.

## State of parts

- **live:** All domain slices under `store/`, `tasks/`, `machines/`, `workspace/`, `http/`, `auth/`, and `publicAccounts/`; `BackendAuthRateLimiter` shared via `http/rateLimit.ts`; strict Zod parsing across `/v1/*` and `/auth/*` (except `memoryRoutes` which delegates validation to `memory.ts` after subject authorization).
- **leftover:** `postgres/sqliteSchema.ts` remains a frozen baseline snapshot (2,631 lines).
- **ghost:** None.

## Related domains

- [Tasks](./tasks.md) covers the board, detail, archive, and agent access.
- [Device transport](./device-transport.md) covers authorized workspace sessions.
- [Server guide](../../../apps/daemon/server/README.md#web-pages) covers browser authentication and desktop sign-in.
