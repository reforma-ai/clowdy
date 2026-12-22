# Tasks, Store, Machines, and Storage

## Summary

`tasks.ts` (3,141 lines), `store.ts` (1,169 lines), and `machines.ts` (1,128 lines) pack multiple distinct sub-domains into single classes. All three share a strict caller-owned transaction model (`BackendTransaction` in `database.ts`) and dual SQLite/PostgreSQL SQL compatibility. Splitting them cleanly requires separating leaf primitives (`BackendError`, `digest`, `nameOf`, `appOne`/`appAll`) from domain slices while keeping transaction boundaries and dialect branches intact.

## `tasks.ts` (3,141 lines) — Distinct Responsibilities

`tasks.ts` exports `NeedsSpaceInitError`, `BackendExecution`, `assertChatOwner`, `BackendTaskFileEffects`, and `BackendTasks`. Inside `BackendTasks`, there are 12 cohesive responsibility groups:

1. **Space init, actor resolution & write wrapper (~120 lines):** `authenticateActor`, `actorOf`, `ensureSpace`, `write` (asserts Space writable, bumps `task_spaces.revision`), `prefix`, `statuses`, `labels`, `row`, `resolveRows`.
2. **Task hydration & read views (~340 lines):** `hydrateTasks` (chunked bulk loading of deps, blocks, labels, claims, locations, comments, attachments), `spaces`, `board`, `detail`, `revision`, `startable`, `initializeSpaceFor`, `prepare`.
3. **Task CRUD, tree, dependencies & references (~430 lines):** `create`, `update`, `apply`, `assignee`, `dependencies` (cycle check), `parent` (`MAX_TASK_DEPTH` = 8), `references` (`relativePath`), `remove`, `removeTask`.
4. **AI members & assignees (~55 lines):** `aiMembers`, `saveAiMember` (uses `aiMemberSchema` from `@clowdy/protocol`), `assignees`, `currentAssignee`.
5. **Claims & locations (~200 lines):** `claim`, `insertClaim`, `settleClaim`, `addLocation`, `updateLocation`, `removeLocation`.
6. **Archive & retention hooks (~370 lines):** `archiveTargets` (BFS descendant expansion + live-claim/open-status checks), `archive`, `archiveBatch`, `unarchive`, `archived`, `archiveForRetention`, `removeForRetention`.
7. **Attachments & file effects (~270 lines):** `BackendTaskFileEffects` (commit/rollback tracking for `task-attachments/`), `uploadAttachment`, `readAttachment`, `attachAttachment`, `detachAttachment`, `taskAttachments`.
8. **Comments (~120 lines):** `comment`, `editComment`, `deleteComment`, `authored`, `commentRow`.
9. **Labels (~115 lines):** `createLabel`, `updateLabel`, `deleteLabel`, `labelFields`.
10. **Machine chats & activity (~320 lines):** `linkable`, `requireOwnChat`, `registerMachineChat`, `upsertMachineChats`, `taskChats`, `recordLocalChat`, `chatTasks`, `linkedTasks`, `taskActivity`, `assertChatOwner`.
11. **Space folders (~110 lines):** `folders`, `createFolder`, `updateFolder`, `deleteFolder`.
12. **Space import (~380 lines):** `importSpace` (bulk import of tasks, statuses, labels, comments, locations, claims, folders).

## `store.ts` (1,169 lines) — Distinct Responsibilities

1. **Shared primitives & row helpers (~110 lines):** `digest`, `BackendError`, `BackendErrorCode`, `nameOf`, `MAX_SPACE_ICON_BYTES`, `normalizeIconMediaType`, `applicationRow`/`appOne`/`appAll`, `allocateOrganizationRoute`.
2. **DB opening & bootstrap (~80 lines):** `BackendStore.open`, `BackendStore.openSqlite`, `bootstrap`, `close`, `preferredLocale`.
3. **Credentials & principal auth (~75 lines):** `issue`, `authenticate`, `credentialId`, `isActiveUser`, `assertAdmin`, `assertTeamAdmin`, `assertTeam`, `isMember`.
4. **Users (~110 lines):** `createUser`, `setUserDisabled` (with `revokeSpaces` + `revokeWorkspaceGrants`), `resetCredential`, `users`, `userRow`, `userView`.
5. **Organizations (teams) & memberships (~220 lines):** `ensurePersonalOrganization`, `createTeam`, `createClientOrganization`, `browserOrganization`, `teams`, `memberships`, `setMembership`.
6. **Spaces & icons (~270 lines):** `spaceFor`, `spaces`, `createSpace` (including personal Space & transfer idempotency), `assertSpaceWritable`, `updateSpace` (rename, archive, org move), `spaceIcon`, `setSpaceIcon`, `clearSpaceIcon`, `space`.
7. **Workspace revocation & audit log (~95 lines):** `revokeWorkspaceGrants`, `revokeSpaces`, `revokeClientTrust`, `audit`, `auditEvents`.

## `machines.ts` (1,128 lines) — Distinct Responsibilities

`BackendMachines` has 4 clear sub-areas:
1. **Workspace authorization & grants (~210 lines):** `authorizeWorkspace`, `grantWorkspace`, `revokeWorkspace`.
2. **Pairing & controller pairings (~200 lines):** `createPairing`, `pair`, `createControllerPairing`, `redeemControllerPairing`, `revokeController`.
3. **Machine lifecycle & Space grants (~210 lines):** `list`, `get`, `update` (sharing/restricting), `revoke`, `setSpaceGrant`, `hello`, `seen`.
4. **Durable request queue (~200 lines):** `expire`, `createRequest`, `getRequest`, `outgoing`, `withdraw`, `delivered`, `ack`, `result`.

## Transaction, Lock & Dual-Storage Coupling

- **No nested transactions:** `database.ts` tracks active transactions in `AsyncLocalStorage` (`scope`) and throws `Nested database transaction` if `db.read`/`db.write` is called inside an active transaction. `SqliteBackendDatabase` serializes writes via an in-process promise queue (`BEGIN IMMEDIATE`); `PostgresBackendDatabase` acquires `SELECT pg_advisory_xact_lock(806, 1)` on every write transaction. Every extracted slice method must take `tx: BackendTransaction` and never open its own transaction.
- **File effects outside `tx`:** `BackendTaskFileEffects` and `AfterBackendCommit` defer filesystem/socket side effects until after `store.db.write` resolves.
- **SQLite vs PostgreSQL coupling:**
  - `databaseNumber(value)` converts `bigint` (SQLite `safeIntegers: true` and PostgreSQL `bigint: true`) to safe JS `number`.
  - Dialect branches (`tx.dialect === 'postgres'`) appear in `store.ts` (`resetCredential`, `auditEvents`, `updateSpace`), `tasks.ts` (`taskAttachments` ordering by `"insertionOrder"` vs `rowid`, `importSpace`), and `postgres/schema.ts` (which translates `CLIENT_TRUST_SCHEMA` and `postgres/sqliteSchema.ts` into `POSTGRES_BASELINE`).
  - Note: `sqlite.ts` is at `SCHEMA_VERSION = 35`, while `postgres/README.md` documents the PostgreSQL baseline at schema 33 (with `postgres/schema.ts` still maintaining PostgreSQL DDL). Any SQL changes in split modules must preserve `$1, $2, ...` bindings, quoted camelCase identifiers (`"spaceId"`), and dialect branches.

## Relevant Files and Modules

- `apps/daemon/src/backend/tasks.ts` — `BackendTasks`, `BackendTaskFileEffects`, `assertChatOwner`, `NeedsSpaceInitError`.
- `apps/daemon/src/backend/store.ts` — `BackendStore`, `BackendError`, `digest`, `nameOf`.
- `apps/daemon/src/backend/machines.ts` — `BackendMachines`.
- `apps/daemon/src/backend/database.ts` — `BackendDatabase`, `BackendTransaction`, `SqliteBackendDatabase`, `PostgresBackendDatabase`.
- `apps/daemon/src/backend/sqlite.ts` & `apps/daemon/src/backend/postgres/schema.ts` — Dual-storage schemas.
