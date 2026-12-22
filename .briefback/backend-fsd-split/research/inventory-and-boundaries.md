# Inventory and Boundaries

## Summary

`apps/daemon/src/backend/` contains 63 files totaling 24,584 lines across the root directory and three subfolders (`postgres/`, `worker/`, `workspace/`). Four files account for ~32% of all lines (`tasks.ts`, `server.ts`, `store.ts`, `machines.ts`), excluding the 2,631-line `postgres/sqliteSchema.ts` baseline. `store.ts` is the central dependency hub imported by almost every backend module.

## Full File Inventory

### Root (`apps/daemon/src/backend/`)

| File | Lines | Responsibility |
| --- | ---: | --- |
| `tasks.ts` | 3,141 | Canonical tasks, tree, claims, locations, comments, labels, attachments, folders, machine chats, Space import |
| `server.ts` | 2,394 | HTTP/WS server (`startBackend`), `WorkerHub`, guards, rate limiting, `/v1/*` route dispatch |
| `store.ts` | 1,169 | `BackendStore` (DB open, auth, users, orgs/teams, memberships, spaces/icons, audit) + `BackendError`, `digest`, `nameOf` |
| `machines.ts` | 1,128 | `BackendMachines` (pairing, controller pairings, machine sharing, Space/workspace grants, request queue) |
| `sqlite.ts` | 708 | `openBackendSqlite`, `SCHEMA_VERSION` (35), v9–v35 sequential migrations and backups |
| `authHttp.ts` | 689 | `BackendAuthHttp` (`/auth/*` browser routes, cookies, CSRF, `BackendAuthRateLimiter`) |
| `publicAccounts.ts` | 599 | `BackendPublicAccounts` (public registration, email verification, password reset links, personal orgs) |
| `auth.ts` | 578 | `BackendAuth` (passwords, Argon2id, browser sessions, setup links, session/credential revocation) |
| `clientTrust.ts` | 427 | `BackendClientTrust` (client trust requests, number-match approval, physical desktop confirmation) |
| `social.ts` | 420 | `BackendSocialAuth` (OAuth state/PKCE/callback flows for Google and GitHub) |
| `memory.ts` | 400 | `BackendMemory` (Space and personal memory notes CRUD and import) |
| `taskRetention.ts` | 381 | `BackendTaskRetention` (retention policy CRUD, preview, background archive/delete sweep) |
| `client.ts` | 347 | `BackendTaskClient`, `BackendMemoryClient`, `BackendPhysicalClientTrust`, `workerStoreFor` (daemon-side HTTP client) |
| `github.ts` | 325 | `BackendGitHub` (installations, Space grants, lease authorization and execution) |
| `invitations.ts` | 314 | `BackendInvitations` (scoped org invitations: issue, inspect, accept, decline, revoke) |
| `githubOperations.ts` | 252 | `createTeamPullRequest`, `checkTeamPush`, `runTeamGit` |
| `githubChannel.ts` | 243 | `EphemeralGitChannel`, `EphemeralGitReceiver`, `validRemoteBranchName` |
| `socialProviders.ts` | 237 | `GITHUB_ENDPOINTS`, `GOOGLE_ENDPOINTS`, OAuth token/profile fetchers |
| `profiles.ts` | 229 | `BackendProfiles` (user profile, avatar, `preferredLocale`, identity user view) |
| `README.md` | 229 | Collaboration backend architecture and stage docs |
| `main.ts` | 221 | Standalone & local-mode backend process entrypoint (`backend.js` bundle target) |
| `database.ts` | 199 | `BackendDatabase`, `BackendTransaction`, `SqliteBackendDatabase`, `PostgresBackendDatabase`, `databaseNumber` |
| `publicAuthConfig.ts` | 183 | `readBackendPublicAuth`, `backendAuthMode` |
| `attachmentQuota.ts` | 182 | `BackendAttachmentQuota` (org attachment byte tracking and deferred file deletion cleanup) |
| `mailLetter.ts` | 136 | Email HTML/text rendering (`renderLetterHtml`, `escapeHtml`) |
| `githubIssuer.ts` | 132 | `GitHubInstallationIssuer` (GitHub App JWT and installation token minting) |
| `web.ts` | 118 | `loadBackendWeb` (serves `apps/web` static build with CSP) |
| `settings.ts` | 112 | `BackendSettingsService` (user/team/space scoped settings and resolution) |
| `admin.ts` | 107 | Administrative CLI entrypoint (`backend-admin.js` bundle target) |
| `access.ts` | 98 | `BackendAccess`, `spaceAccessSql` (org role & Space access policy) |
| `machineSchema.ts` | 90 | SQLite/shared DDL constants for machine tables |
| `network.ts` | 86 | `network.json` config loader for local-mode TLS listener |
| `mail.ts` | 80 | `createBackendMailer` (SMTP transport via `nodemailer`) |
| `taskStart.ts` | 78 | Daemon-side task-start validation helpers (`assertTaskCanStart`, `readTaskForChat`) |
| `taskSchema.ts` | 72 | SQLite DDL constants for task and attachment deletion tables |
| `authSchema.ts` | 64 | SQLite DDL constants for auth, email, social, personal org/space, icon tables |
| `clientTrustSchema.ts` | 29 | DDL constants for client trust tables |
| `locale.ts` | 23 | `explicitLocale`, `headerLocale` |
| `githubExecution.ts` | 17 | `configuredGitHubIssuer` |
| `invitationsSchema.ts` | 17 | DDL constants for `invitations` |
| `memorySchema.ts` | 10 | DDL constants for `memory_notes` |
| `mailLogo.ts` | 7 | Base64 PNG logo constant |

### Subfolders

- **`postgres/` (4 files, 3,905 lines):** `sqliteSchema.ts` (2,631), `schema.ts` (959), `importSqlite.ts` (254), `README.md` (61).
- **`worker/` (16 files, 2,866 lines):** Daemon/machine-side worker runtime and CLI: `tunnel.ts` (456), `worker.ts` (369), `store.ts` (360), `remoteSetup.ts` (343), `github.ts` (332), `workspace.ts` (324), `spaceEnsure.ts` (175), `memory.ts` (158), `cliArgs.ts` (140), `cli.ts` (133), `chatActivity.ts` (114), `settings.ts` (91), `pair.ts` (86), `teamBase.ts` (36), `main.ts` (27), `ops.ts` (27).
- **`workspace/` (3 files, 1,237 lines):** `tunnel.ts` (846 — `BackendDaemonTunnel`), `wire.ts` (213 — tunnel wire protocol), `socket.ts` (178 — `TunnelSocketBridge`, `tunnelFrame`, `tunnelFrames`).

## Dependency Graph & Circular Import Risks

1. **`store.ts` is a universal hub.** Almost every root module (`access.ts`, `auth.ts`, `authHttp.ts`, `attachmentQuota.ts`, `clientTrust.ts`, `github*.ts`, `invitations.ts`, `locale.ts`, `machines.ts`, `memory.ts`, `profiles.ts`, `publicAccounts.ts`, `settings.ts`, `social.ts`, `taskRetention.ts`, `tasks.ts`, `workspace/tunnel.ts`, `worker/github.ts`, `worker/teamBase.ts`) imports `BackendError`, `digest`, `nameOf`, or `type BackendStore` from `./store`.
   - **Risk:** Splitting `store.ts` while leaving `BackendError`/`digest`/`nameOf` inside `store.ts` will create circular imports if `store.ts` delegates to extracted slices (e.g., `users`, `spaces`, `organizations`). Extracting `BackendError`, `digest`, `nameOf`, and `appOne`/`appAll` into leaf modules eliminates this cycle.
2. **`tasks.ts` ↔ `taskRetention.ts`:** `tasks.ts` imports `clearTaskRetentionRestores` and `rememberTaskRetentionRestores` from `./taskRetention`, while `taskRetention.ts` imports types (`BackendTaskFileEffects`, `BackendTasks`) from `./tasks`.
3. **`tasks.ts` ↔ `machines.ts`:** `tasks.ts` imports `BackendMachines` (for `assertChatOwner`, which `memory.ts` also imports from `tasks.ts`). `machines.ts` does not import `tasks.ts`.
4. **`authHttp.ts` → `tasks.ts`:** `BackendAuthHttp` instantiates `new BackendTasks(this.auth.store)` for `/auth/ai-members`.
5. **Runtime boundary (`client.ts` & `worker/`):** `client.ts` and `worker/*` run inside the execution daemon (`daemon.ts`, `commands/*`, `runs/*`, `http/*`) and talk to the backend over HTTP/WS; they must not pull in backend-only server/DB modules (`server.ts`, `store.ts`, `sqlite.ts`, `postgres/*`), except `worker/github.ts` and `worker/teamBase.ts` which currently import `BackendError` from `../store`.

## Relevant Files and Modules

- `.agents/skills/feature-sliced-design/SKILL.md` — FSD placement rules (group by concrete domain/operation, no `utils/`/`helpers/` buckets, no empty layers).
- `apps/daemon/src/backend/store.ts` — Current hub mixing primitives, DB opening, auth, orgs, spaces, and audit.
- `apps/daemon/src/backend/tasks.ts` — Largest domain module with 12+ sub-domains.
- `apps/daemon/src/backend/server.ts` — Transport composition root mixing guards, WS hubs, and 70+ route handlers.
