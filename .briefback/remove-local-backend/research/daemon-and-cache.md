# Daemon Tasks, Worker Cache & Outbox Research

## Summary

Today `apps/daemon` maintains two task systems (`orchestratorTaskTools` backed by SQLite `tasks` tables in `clowdy.db`, and `backendTaskTools` backed by `BackendTaskClient` HTTP calls to `/v1/spaces/:space/...`) and only caches limited worker state in memory (`memory.ts` `lastGood`, `settings.ts` `branchPrefixes`/`retentions`) plus `task_cache` in `backend-worker.sqlite`. Meanwhile, `packages/app` caches `sharedReads` only in memory and `BackendTaskSource` blocks all mutations when the backend is unreachable or slow.

## Key Findings

1. **Idempotency gaps on backend routes:**
   - `packages/protocol/src/backend.ts` and `apps/daemon/src/backend/tasks/` use `expectedRevision` for `PATCH` updates and `requestId` for machine requests, while `POST /tasks`, `POST /comments`, `POST /labels`, and `POST /memory` do not yet accept a client `idempotencyKey` (or client-supplied UUID).
   - Adding optional `idempotencyKey` (stored/checked per scope or idempotency table in `BackendStore`) ensures outbox retries after network timeouts never create duplicate tasks, comments, labels, or notes—and gives the upcoming NestJS API contract safe retry semantics.
2. **UI Persistent Cache + Optimistic Outbox (`packages/app` + Electron bridge):**
   - `RootStore` (`sharedSpaceDirectory.ts`) and `BackendTaskSource` (`packages/app/src/features/backends/taskSource.ts`) already maintain reactive MobX state.
   - If Desktop Main exposes a simple per-account file cache (`readCache`/`writeCache` under `<userData>/backends/cache/`), `packages/app` can hydrate Organizations, Spaces, task boards/labels/assignees/folders/details, Space settings, and memory summaries immediately on startup even when Cloud is unreachable (`status: 'unreachable'`).
   - An optimistic **Outbox** in `packages/app` (persisted alongside the cache) applies task/comment/label/memory/settings mutations immediately in memory + persisted cache, returns immediately to the caller (zero UI lag on slow networks), and flushes operations sequentially per Space in the background with exponential backoff and `409` conflict reconciliation.
3. **Daemon Worker Cache + Outbox (`apps/daemon/src/backend/worker/`):**
   - `WorkerStore` (`backend-worker.sqlite`) already exists in the daemon data directory and stores `memberships`, `project_links`, `folder_links`, `local_task_chats`, `task_cache`, and `receipts`.
   - Extending `WorkerStore` with persistent `task_board_cache`, `memory_cache`, `settings_cache`, and `worker_outbox` lets agent tools (`clowdy task`, `clowdy memory`, `spaceBranchPrefix`, `SpaceSettingsPolicies`) read cached data and queue idempotent agent mutations during transient Cloud instability or outages.
4. **Retiring the Daemon's Unlinked Local SQLite Task Engine:**
   - Currently ~38 test files in `apps/daemon/test/` call `task.create` / `orchestratorTaskTools` directly against `clowdy.db`.
   - Once the daemon assumes every Space is linked to a backend (or uses a `BackendTaskClient` / in-memory test backend stub in daemon tests), `apps/daemon/src/commands/task.ts`, `apps/daemon/src/runs/task-tools.ts`, `apps/daemon/src/domain/tasks.ts`, `taskArchive.ts`, `taskComments.ts`, `taskLabels.ts`, `taskLocations.ts`, `taskAttachments.ts`, and the local task HTTP handlers can be retired cleanly, leaving one canonical task model for NestJS.
