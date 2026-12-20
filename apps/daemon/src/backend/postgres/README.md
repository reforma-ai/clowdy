# PostgreSQL snapshot baseline

This directory defines the PostgreSQL baseline and the offline schema 33
importer. The baseline contains the application
tables initialized by `BackendStore` and `BackendGitHub`, plus a PostgreSQL version
marker. SQLite integers map to PostgreSQL `bigint`; clients must use Bun SQL with
`bigint: true` and convert application numbers deliberately.

Stop source writes and export a consistent standalone SQLite snapshot. Keep the
original and its backups. Do not pass a live database file or a file with WAL,
shared-memory, or journal sidecars. The importer opens the snapshot read-only,
checks integrity, foreign keys and the canonical schema, and checks its file hash
again before committing.

Create a dedicated, empty PostgreSQL database and stop all other clients. Supply
its connection configuration through `CLOWDY_BACKEND_POSTGRES_URL`, then run from
the repository root:

```sh
bun apps/daemon/src/backend/postgres/importSqlite.ts /absolute/path/snapshot.sqlite
```

The importer refuses existing objects and other connected sessions. Keep clients
stopped throughout: the session check does not prevent a new external client from
connecting afterwards. Schema creation, data copying, foreign-key validation,
content hash comparison, and identity sequence restarts share one transaction.
Failure rolls back all destination changes. The importer creates its own
baseline in an empty database. After import, `migratePostgres` verifies the
version and required tables when reopening the database. Repeating a successful
import requires a new empty database. Operator diagnostics omit credentials,
connection URLs, and row contents.

Unsupported storage classes, invalid UTF-8, NUL text, null primary keys, and
exhausted identity sequences fail closed. Exact integer values, text, row
multiplicity, and deleted AUTOINCREMENT high-water marks are verified/preserved.
Verification reads one table and its row hashes into memory; size the operator
process for the largest table and the snapshot hash read.

Task attachment payloads are external files under `task-attachments`; SQLite only
contains their metadata and the queue of files awaiting deletion. Copy and verify that directory separately during the
maintenance window. Avatars are text in this schema and are copied exactly.
There are no SQLite BLOB columns in this baseline.

PostgreSQL text comparisons use the C collation. Label uniqueness folds only
ASCII A–Z through an expression index. Future service queries must apply the
same ASCII folding when replacing SQLite `COLLATE NOCASE` comparisons.

The integration suite requires an explicit local PostgreSQL instance and a role
allowed to create databases. Each test creates and drops its own database.

```sh
CLOWDY_TEST_POSTGRES_URL="$SCRATCH_POSTGRES_URL" bun --cwd apps/daemon test test/backend-postgres-import.test.ts --timeout 20000
```

Task dependencies, locations, comments, and attachments retain SQLite rowids in a
private quoted `insertionOrder` bigint identity column. The importer hashes this
column with the original row content and restarts each sequence above the maximum
imported rowid (at least 1 when all imported rowids are negative). Future writes
must use explicit column lists; read queries must order by this column wherever
SQLite used rowid, including createdAt tie breakers. Protocol response projections
must omit this private field. Stage 2 owns those runtime query changes.
