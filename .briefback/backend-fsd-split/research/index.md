# Backend FSD Split & Zod Validation — Research Index

## Question & Scope

**Question:** How is `apps/daemon/src/backend/` structured today, and what boundaries, dependencies, storage constraints, and external contracts govern splitting its oversized modules (`tasks.ts` 3,141 lines, `server.ts` 2,394 lines, `store.ts` 1,169 lines, `machines.ts` 1,128 lines) into feature-sliced modules with `zod` request validation?

**Scope:** All 63 files under `apps/daemon/src/backend/` (24,584 total lines across root, `postgres/`, `worker/`, and `workspace/`), plus all consumers and test/bundle entrypoints across `apps/daemon/`, `apps/desktop/`, `apps/web/`, and `packages/`. Research only; no source edits or tracker tasks created.

## Summary

`apps/daemon/src/backend/` is a self-contained Bun service supporting dual SQLite (`bun:sqlite`) and PostgreSQL (`Bun.SQL`) storage, bundled into `backend.js`, `backend-admin.js`, and `machine.js` by `apps/daemon/scripts/bundle.ts` and `server-bundle.ts`. Today, three core files act as multi-domain monoliths: `server.ts` mixes HTTP/WebSocket transport guards, rate limiting, and a 70+ entry regex route table with inline body checks; `tasks.ts` bundles 12 distinct task-domain responsibilities (boards, CRUD/tree, AI members, claims, locations, archive, retention hooks, attachments, comments, labels, machine chats, folders, and Space import); and `store.ts` combines `BackendError`/`digest`/`nameOf` primitives, DB opening, credentials, users, organizations/memberships, spaces/icons, revocation, and audit logging.

Splitting into feature-sliced domain folders is feasible without breaking Bun bundling or storage invariants, provided that: (1) shared primitives (`BackendError`, `digest`, `nameOf`) are extracted out of `store.ts` to break the hub dependency; (2) all DB operations continue to accept caller-owned `tx: BackendTransaction` without nested transactions; (3) `zod` (`^4.6.7` in `apps/daemon/package.json`) preserves streaming byte limits, empty-body `{}` semantics, unknown-key rejection, and `BackendError` response shapes; and (4) existing entrypoints (`main.ts`, `admin.ts`, `worker/cli.ts`) and test-imported facades (`BackendStore`, `BackendTasks`, `BackendMachines`, `startBackend`) are preserved or migrated cleanly.

## Topic Pages

- [Inventory and Boundaries](inventory-and-boundaries.md) — Full 63-file inventory with line counts, subfolder roles, internal dependency graph, and circular-import risks.
- [HTTP Routing and Zod Validation](http-and-validation.md) — Analysis of `server.ts` and `authHttp.ts` (guards, rate limits, WebSockets, lifecycle, `zod` migration constraints).
- [Tasks, Store, Machines, and Storage](tasks-and-store.md) — Responsibility breakdown of `tasks.ts`, `store.ts`, and `machines.ts`, plus transaction/lock boundaries and SQLite/PostgreSQL coupling.
- [Consumers, Bundling, and Verification](consumers-and-verification.md) — External callers, bundle entrypoints, 58+ backend test files, and `bun test` execution rules.

## Key Files

- `apps/daemon/src/backend/server.ts` (2,394 lines) — HTTP/WS server, `WorkerHub`, `dispatch`, `startBackend`.
- `apps/daemon/src/backend/tasks.ts` (3,141 lines) — `BackendTasks`, `BackendTaskFileEffects`, `NeedsSpaceInitError`, `assertChatOwner`.
- `apps/daemon/src/backend/store.ts` (1,169 lines) — `BackendStore`, `BackendError`, `digest`, `nameOf`, orgs/spaces/users/audit.
- `apps/daemon/src/backend/machines.ts` (1,128 lines) — `BackendMachines` (pairing, grants, workspace auth, request queue).
- `apps/daemon/src/backend/authHttp.ts` (689 lines) — `BackendAuthHttp` (`/auth/*` browser session/CSRF boundary) and `BackendAuthRateLimiter`.
- `apps/daemon/src/backend/database.ts` (199 lines) — `SqliteBackendDatabase` and `PostgresBackendDatabase` transaction adapters.
- `apps/daemon/scripts/bundle.ts` & `apps/daemon/scripts/server-bundle.ts` — Production bundle entrypoints.

## Open Questions for Grill

1. **Folder naming under `src/backend/`:** Should slices be grouped by domain folders (`tasks/`, `spaces/`, `machines/`, `auth/`, `http/`, `storage/`) or flat domain-prefixed files, and where should shared primitives (`BackendError`, `digest`, `nameOf`) live?
2. **Scope of split:** Should `machines.ts` (1,128 lines), `workspace/tunnel.ts` (846 lines), `sqlite.ts` (708 lines), `authHttp.ts` (689 lines), and `publicAccounts.ts` (599 lines) be split in the same plan or deferred to follow-up stages?
3. **Target file size:** What soft line-count ceiling should govern the split (e.g., ~300–500 lines), and should `postgres/sqliteSchema.ts` (2,631 lines) remain a single baseline file?
4. **Facade & test migration strategy:** Keep thin facade classes/re-exports at `store.ts`, `tasks.ts`, `machines.ts`, and `server.ts` so the 58 `backend-*.test.ts` files and `apps/desktop/scripts/check-transport-baseline.ts` stay untouched, or update test imports to the new slice paths?
5. **Zod strictness & error contract:** Should `zod` schemas use `.strict()` (matching current `Object.keys(body).some(...)` rejection) and map all validation failures to `BackendError('invalid', ...)` without adding an `issues` field, or standardize on `http/body.ts`-style structured issues?

## Coverage Limits

- Line counts, import graphs, and consumer lists were gathered statically via `wc -l`, `rg`, and file reads; no tests or bundlers were executed during this research pass.
- `postgres/sqliteSchema.ts` (2,631 lines) and `worker/` internals were inventoried by line count and imports rather than read line-by-line.
