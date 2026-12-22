# Consumers, Bundling, and Verification

## Summary

Moving or splitting files in `apps/daemon/src/backend/` affects four groups of consumers: (1) bundle entrypoints in `scripts/bundle.ts` and `scripts/server-bundle.ts`; (2) execution-daemon callers in `apps/daemon/src/` (almost exclusively `client.ts`, `taskStart.ts`, and `worker/*`); (3) external workspace references in `apps/desktop/`, `apps/web/`, and `packages/app/`; and (4) 58 `backend-*.test.ts` files (plus 4 other daemon tests) that import backend classes directly by file path.

## Bundle & Server Entrypoints

`apps/daemon/scripts/bundle.ts` and `apps/daemon/scripts/server-bundle.ts` build standalone Bun bundles (`target: 'bun'`):
- `src/backend/main.ts` → `backend.js` (desktop local backend & Linux server `backend` role)
- `src/backend/admin.ts` → `backend-admin.js` (Linux server admin CLI)
- `src/backend/worker/cli.ts` → `machine.js` (Linux server `clowdy-server pair` / machine CLI)

Because `Bun.build` bundles from these entrypoints, internal file reorganization under `src/backend/` will not break `bundle.ts` or `server-bundle.ts` as long as `main.ts`, `admin.ts`, and `worker/cli.ts` remain at their exact paths.

## Consumers Outside `apps/daemon/src/backend/`

### In `apps/daemon/src/` (Execution Daemon)
The execution daemon only imports `backend/client`, `backend/taskStart`, and `backend/worker/*`:
- `src/daemon.ts` → `client.ts`, `worker/chatActivity.ts`, `worker/github.ts`, `worker/ops.ts`, `worker/settings.ts`, `worker/spaceEnsure.ts`, `worker/tunnel.ts`, `worker/worker.ts`
- `src/commands/chat.ts` → `client.ts`, `taskStart.ts`, `worker/settings.ts`, `worker/store.ts`
- `src/commands/{index,project,task,workspace}.ts` → `client.ts`, `worker/settings.ts`
- `src/domain/snapshots.ts` → `worker/store.ts` (type)
- `src/http/routes.ts` → `client.ts`, `worker/store.ts`
- `src/http/backendWorker.ts` → `client.ts`, `worker/pair.ts`
- `src/runs/{autopilot,threads,backend-task-tools}.ts` → `client.ts`, `worker/settings.ts`

None of these import `server.ts`, `tasks.ts`, `store.ts`, or `machines.ts`.

### Outside `apps/daemon/`
- `apps/desktop/scripts/check-transport-baseline.ts` — Imports `startBackend` (`server.ts`), `BackendStore` (`store.ts`), and `BackendTasks` (`tasks.ts`).
- `apps/desktop/src/main/backends/localBackend.test.ts` — Asserts path `apps/daemon/src/backend/main.ts`.
- `packages/app/src/features/backends/backendsView.ts` (+ `.test.ts`) — Displays `bun src/backend/worker/cli.ts pair` in CLI instructions.
- `apps/web/vite.config.ts` — Comment reference to `apps/daemon/src/backend/web.ts`.

## Tests & Direct Symbol Imports

There are 58 `apps/daemon/test/backend-*.test.ts` files plus `autopilot.test.ts`, `memory-tools.test.ts`, `stage-c1-survivors.test.ts`, and `worktree-removal-journal.test.ts`.
- **Direct class/helper imports:** Tests do not only hit HTTP endpoints; many construct services directly inside `store.db.read`/`store.db.write`:
  - `BackendStore`, `digest`, `MAX_SPACE_ICON_BYTES` from `../src/backend/store`
  - `startBackend`, `BackendServeOptions` from `../src/backend/server`
  - `BackendTasks`, `BackendTaskFileEffects` from `../src/backend/tasks` (13 test files)
  - `BackendMachines` from `../src/backend/machines` (25 test files)
  - `BackendAuth`, `BackendGitHub`, `BackendInvitations`, `BackendClientTrust`, `BackendSettingsService`, `PostgresBackendDatabase`, `migratePostgres`, `WorkerStore`, `workerStoreFor`
- Keeping thin facade exports at `store.ts`, `tasks.ts`, `machines.ts`, and `server.ts` preserves all 62 test files and `check-transport-baseline.ts` without mass import churn.

## How `bun test` Runs Backend Tests

Per `apps/daemon/AGENTS.md` and `apps/daemon/bunfig.toml`:
- `apps/daemon` tests require Bun's runtime (`bun:sqlite`), never Vitest/Node.
- Full suite: `bun run test` (runs `bun scripts/test-reruns.ts record` with 2 isolated worker processes and `--timeout 20000`, recording unresolved files in `.daemon-test-reruns/`).
- Focused runs during refactoring: `bun test ./test/backend-tasks.test.ts --timeout 20000` (must pass `--timeout 20000` because `bunfig.toml` preload applies the 20s timeout only to the first file in multi-file `bun test` runs).
- Typecheck & lint: `bun run typecheck` (`tsc --noEmit`) and `bun run lint` (`biome check`, enforcing 4-space indent, 120 cols, single quotes, import order).
- PostgreSQL tests (e.g., `backend-postgres-import.test.ts`, `backend-memory.test.ts` Postgres dialect, `backend-store-runtime.test.ts`) require `CLOWDY_TEST_POSTGRES_URL` pointing to a local PostgreSQL instance.

## Relevant Files and Modules

- `apps/daemon/scripts/bundle.ts` & `apps/daemon/scripts/server-bundle.ts` — Bundle entrypoints.
- `apps/desktop/scripts/check-transport-baseline.ts` — External consumer of `server.ts`, `store.ts`, `tasks.ts`.
- `apps/daemon/bunfig.toml` & `apps/daemon/package.json` — Test preload and scripts.
