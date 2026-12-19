# PostgreSQL for Clowdy Cloud

> Keep the outcomes, verification, and commits current as work lands.

**Goal:** Run the existing Cloud backend on PostgreSQL with its data and client contracts intact.

**Approach:** Build the PostgreSQL baseline and import tool, then move the collaboration services to an asynchronous database boundary. Rehearse a snapshot import and exercise a packaged backend before switching the existing test service.

**Tasks:** `CLO-805`

## Decisions

- Switch the single Cloud backend on `max.reforma.dev` in a maintenance window. Pause writes and take a final snapshot before importing.
- Keep existing account and backend identities, credentials, Spaces, tasks, attachments, devices, and access rules. The current server has SQLite schema 29 and 59 application tables.
- Make PostgreSQL an explicit hosted-backend configuration. Continue using SQLite by default for Desktop, execution daemons, and self-hosted backends.
- Use the Bun PostgreSQL driver if it passes the repository's runtime and package checks. Preserve storage and authorization invariants at the shared service boundary and use checked SQL for dialect differences.
- Keep one backend process for the first rollout because worker connections, interactive sessions, and routing state live in process memory.
- Keep `CLO-804` as its existing separately delivered change. When its Cloud activity journal is integrated, its storage must use the Cloud PostgreSQL path.

## Stage 1 — PostgreSQL schema and snapshot import

**Depends on:** None.

**Tasks:** `CLO-807`

Build a versioned PostgreSQL baseline for the current SQLite schema and a repeatable offline import. Verify all application tables, relationships, relevant triggers, exact value preservation, and identity sequence continuation on a disposable database.

- [x] Complete
  - [x] Baseline initializes on real PostgreSQL and matches fresh and upgraded SQLite snapshots.
  - [x] Focused checks cover snapshot validation, atomic import, and value preservation.
  - [x] Preserve SQLite insertion order for attachments, dependencies, locations, and comments. The existing task API uses row IDs to order them.
  - [x] Independent review and integration.

**Read**

- `apps/daemon/src/backend/store.ts` and `apps/daemon/src/backend/*Schema.ts` describe the canonical current schema and historic migrations.
- `apps/daemon/src/backend/README.md` describes the backend and its integrity rules.

**Files**

- `apps/daemon/src/backend/postgres/schema.ts` and `apps/daemon/src/backend/postgres/importSqlite.ts` will hold the database-specific baseline and import. `BackendStore` currently opens and upgrades SQLite.
- `apps/daemon/test/backend-postgres-import.test.ts` will cover importing a seeded SQLite snapshot into PostgreSQL and rejection cases.

**Done when:** A test snapshot imports with matching rows and identity continuation, and rejected or failed imports leave no partial data. Attachment metadata travels in the database. The payload files are verified during the deployment rehearsal.

**Verify:** Run `bun test test/backend-postgres-import.test.ts --timeout 20000` from `apps/daemon` against a disposable PostgreSQL instance and run focused type and lint checks.

**Commits:** `e544fac3f` adds the PostgreSQL schema and importer. Bun 1.4.4 and PostgreSQL 15 passed 25 focused tests, including rollback after a destination-side write error. Daemon typecheck and scoped Biome passed. The catalog comparison covered 59 application tables, 296 columns, 59 primary keys, 78 foreign keys, 39 indexes, 19 checks, and four trigger definitions. The working server's SQLite metadata matched the importer's manifest. The deployed data itself remains to be rehearsed in Stage 3.

## Stage 2 — PostgreSQL-backed collaboration service

**Depends on:** Stage 1 for the integrated runtime check.

**Tasks:** `CLO-806`

Preserve the existing route and worker protocol while using PostgreSQL for hosted persistence. Keep transactions scoped to one connection, make authorization and task revision checks atomic where required, and preserve worker notifications after the database acknowledges writes.

Use an asynchronous database interface with explicit read and write transactions. A transaction owns its connection and exposes parameterized single-row, multi-row, and affected-row operations. Share queries where semantics match and keep dialect differences in the service that owns the query. Serialize SQLite transactions on their connection. For the initial PostgreSQL deployment, serialize collaboration write transactions with an advisory lock before reading the authorization and state involved in each write. Release the lock before external calls.

- [x] Complete
  - [x] Prove the asynchronous SQLite and PostgreSQL transaction boundary on isolated fixtures and preserve the existing SQLite upgrade and backup path.
  - [x] Server startup and administrative commands select the same backend database and fail closed on PostgreSQL startup or configuration errors.
  - [x] The same server flows pass on SQLite and PostgreSQL, including concurrent writes and credential and access revocation.

**Read**

- `apps/daemon/src/backend/server.ts` wires the collaboration services and worker sockets.
- `apps/daemon/src/backend/main.ts` and `apps/daemon/src/backend/admin.ts` are the server and administration entry points.
- `apps/daemon/src/backend/store.ts` is the storage boundary today. `apps/daemon/src/backend/tasks.ts`, `apps/daemon/src/backend/machines.ts`, `apps/daemon/src/backend/auth.ts`, and their callers carry the database invariants.

**Files**

- `apps/daemon/src/backend/` will share the database boundary across collaboration services. SQLite-specific migrations stay with the SQLite store.
- `apps/daemon/src/backend/database.ts` will own the transaction boundary. `apps/daemon/src/backend/sqlite.ts` will hold the existing SQLite open, backup, and upgrade code currently in `store.ts`.
- `apps/daemon/test/` will exercise the PostgreSQL runtime and the existing SQLite behavior through their normal entry points.

**Done when:** A packaged backend runs with the imported PostgreSQL data, and both database choices pass the focused collaboration and concurrency checks.

**Verify:** Run the affected backend suites, daemon typecheck, Biome on the changed files, and a packaged server smoke test for both database choices.

**Commits:** `5a251a9db` ports the service and server tooling. The focused dual-engine and migration gate passed 111 tests, daemon typecheck passed, and Biome checked 67 changed TypeScript files. PostgreSQL prepared 383 static and expanded SQL statements. The packaged Linux x64 backend passed startup and restart, concurrent task creation, attachment cleanup, settings conflicts, and committed worker results and revocation on SQLite and PostgreSQL 17. The server command suites passed 87 tests with one platform-specific skip. A final scoped test verified backup and rollback when the caller environment conflicts with the PostgreSQL service configuration. Independent review findings on queue bounds and the operator guard were fixed and tested.

## Stage 3 — Rehearse and switch the Cloud test service

**Depends on:** Stages 1 and 2.

**Tasks:** `CLO-805`

Rehearse the import and runtime with a protected snapshot. Prepare a private PostgreSQL deployment and a reversible switch for the `clowdy` user's backend service. Preserve and verify the `task-attachments` directory alongside database metadata. Save an untouched SQLite snapshot and the previous release and configuration before cutover. Keep external traffic gated until the imported backend passes checks. Once Cloud accepts writes in PostgreSQL, a rollback must account for those writes before restoring SQLite.

Read-only inspection confirmed that the deployed backend bundles Bun 1.4.4 and serves the existing loopback endpoint behind the socket proxy. The host runs Docker, has no listener on PostgreSQL's default port, and keeps the SQLite database and attachment payloads in the `clowdy` account's dedicated data directory. Keep the rehearsal snapshot and its scratch PostgreSQL instance on the host.

The tested deployment candidate is `clowdy-server-531.97-linux-x64.tar.gz` in `/tmp/clowdy-pg-linux-package.UtaxquY7/` with SHA-256 `5fead311790910268db5dddd58e8c6da17e28004ef08a3ff97955b70b32d19cb`. The packaged runtime files match the Linux smoke-tested build. The final rehearsal needs a working SSH signing agent. The host accepts the configured public key and Secretive stopped with an agent communication error before running the remote rehearsal. The committed importer and the prepared isolated import and restore script can be used once SSH works.

- [ ] Complete
  - [ ] Rehearsal records counts, content checks, identity checks, service health, and elapsed time.
  - [ ] The switched test endpoint passes health and authenticated read checks and an enrolled worker reconnects.
  - [ ] The running release survives a backend restart with PostgreSQL data intact. PostgreSQL backup and restore have been checked.

**Read**

- `apps/daemon/server/README.md` describes the packaged services and SQLite upgrade workflow.
- `apps/daemon/server/clowdy-server.sh` controls service restarts, backup, and rollback. The Cloud PostgreSQL path must use a PostgreSQL backup and restore procedure.

**Files**

- `apps/daemon/server/README.md` will document the database selection, migration, and recovery steps.

**Done when:** The existing test address serves the same backend identity, users, tasks, and machines from PostgreSQL and the recovery procedure has been exercised in rehearsal.

**Verify:** Record the deployed revision and release, snapshot integrity and destination equality checks, service restart, authenticated API reads, and worker reconnection evidence.

**Commits:** None yet.
