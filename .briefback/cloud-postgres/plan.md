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

Release `531.98` was built for Linux x64 from clean revision `5a251a9db` because the host already used `531.97` for a different revision. The package SHA-256 was `46937ca23575e50a2c94bc115cddbd80f4d44158bf6dd2dba3d6bbd6fc0fa90b` and matched after transfer. The bundled backend and machine programs matched the tested runtime after accounting for the version string and build-path comments.

- [x] Complete
  - [x] Rehearsal records counts, content checks, identity checks, service health, and elapsed time.
  - [x] The switched test endpoint passes health and authenticated read checks and all three enrolled machines reconnect.
  - [x] Both the PostgreSQL container and the backend service restart with data intact. The retained PostgreSQL backup restores to a separate instance.

The rehearsal used an isolated PostgreSQL 17.12 container on the host. It verified the SQLite snapshot and one attachment payload, imported the snapshot, and matched the contents of all 60 tables including the schema marker and six sequences after restoring a PostgreSQL dump. The rehearsal took about 17 seconds. The private scratch container was stopped afterward.

The final import ran while the backend and its proxy were stopped. It preserved 3 accounts, 3 Organizations, 2 Spaces, 807 tasks, 1 attachment and 3 machines. The original backend identity and both its local client and administrative credentials worked after restart. The proxy reopened after a four-second interruption. The HTTPS web root returned 200, the API rejected a request without a credential, and the existing machines all reconnected. A task comment written through the normal CLI appeared in the PostgreSQL `task_comments` table. Browser rendering was not checked.

The PostgreSQL container uses a dedicated persistent volume and a loopback-only listener at `127.0.0.1:25432`. The connection is configured in the existing private `backend.env` and uses a role without cluster administration privileges. The cutover backup contains the final standalone SQLite snapshot, the attachment directory, private service credentials and configuration, and a PostgreSQL custom-format dump. The operator-side copy is under `/var/backups/clowdy-cloud-postgres/` on the host. Keep the pre-cutover SQLite copy for recovery and use PostgreSQL backups to preserve changes accepted after reopening traffic.

**Read**

- `apps/daemon/server/README.md` describes the packaged services and SQLite upgrade workflow.
- `apps/daemon/server/clowdy-server.sh` controls service restarts, backup, and rollback. The Cloud PostgreSQL path must use a PostgreSQL backup and restore procedure.

**Files**

- `apps/daemon/server/README.md` will document the database selection, migration, and recovery steps.

**Done when:** The existing test address serves the same backend identity, users, tasks, and machines from PostgreSQL and the recovery procedure has been exercised in rehearsal.

**Verify:** Record the deployed revision and release, snapshot integrity and destination equality checks, service restart, authenticated API reads, and worker reconnection evidence.

**Deployed:** `5a251a9db`, server release `531.98`. The previous `531.97` release remains installed, and its SQLite configuration is in the cutover backup.
