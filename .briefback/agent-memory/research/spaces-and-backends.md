# Spaces, backends and where data lives

Question: what is a local Space versus a synced one, where does each keep its data, and how does the daemon reach it? This is the model memory should follow.

## Every Space is a backend Space now

Plan [original Space migration plan](https://github.com/reforma-ai/clowdy/blob/fc03143dc71fe79c340ac93d1f6fe9e43432e03d/.briefback/canonical-spaces/plan.md) (stages 1 to 3 checked) set out to remove the "unlinked local Space" mode. Caution: its startup migration (`apps/desktop/src/main/backends/localMigration.ts`) was added in `f0389386e` and removed again in `ac1698951` ("remove startup local migration"), and the daemon still has the legacy task code path (`apps/daemon/src/db/tasks.ts`, `orchestratorTaskTools`). New Spaces are created linked to a backend (the local one by default: `root.addProject` in `packages/app/src/stores/RootStore.ts`, `AddProjectForm.tsx`), but a project can still be unlinked in a daemon with legacy data. I did not run the app to see how many such projects exist. So there are two kinds of Space, both backed by the same backend code:

| Kind | Backend | Database | Reached by |
| --- | --- | --- | --- |
| Local ("This computer") | The local backend, `kind: 'local'`, started detached by Electron main (`apps/desktop/src/main/backends/localBackend.ts`: `ensureLocalBackend`, `findRunningBackend`). Loopback HTTP, endpoint in `endpoint.json`, member credential in `local-credentials.json` | SQLite (`apps/daemon/src/backend/sqlite.ts`, `SCHEMA_VERSION = 31`) | Daemon: worker membership with URL `http://127.0.0.1:<port>`. App: main-process client call |
| Synced / shared | `activeRemote`: Clowdy Cloud (connection id `cloud`) or one self-hosted backend (`packages/app/src/features/backends/backendsStore.ts`, getter `activeRemote`) | SQLite by default, PostgreSQL for the hosted Cloud (`apps/daemon/src/backend/postgres/`, plan [Cloud PostgreSQL delivery plan](https://github.com/reforma-ai/clowdy/blob/fc03143dc71fe79c340ac93d1f6fe9e43432e03d/.briefback/cloud-postgres/plan.md), Stage 1 and 2 checked) | Same two doors, with HTTPS and the pinned CA |

"Sync" is a per-Space action in Settings > Spaces: `SpaceSyncRow` in `packages/app/src/features/backends/SpaceBackendSection.tsx` calls `migrateSpaceToBackend` in `backendActions.ts`. It is a client-side copy: it reads the source board, archive, per-task detail, AI members and folders over the source connection, creates a Space on the target (a `personal: true` Space merges into the user's canonical Personal Space), pairs this computer, grants the machine, imports, then switches the daemon's `project_links`. Whatever the copy does not list does not move. **Memory would have to be added to this list or a synced Space starts with empty memory.** `AddProjectForm.tsx` (`syncToCloud`) does the same at creation time.

## Daemon side

- `apps/daemon/src/backend/worker/store.ts` `WorkerStore` (file `backend-worker.sqlite`, mode 0600 in the daemon data folder): `memberships` (one row per backend: `backendId`, `url`, `machineId`, worker `token`, optional `ca`), `project_links (projectId -> backendId, spaceId)`, `folder_links`, `local_task_chats`, plus receipts for the request/result protocol.
- `apps/daemon/src/backend/client.ts`: `workerStoreFor(dataDir)`, `backendLinkOf(dataDir, projectId)` returns `{ url, token, spaceId, ca }` or undefined, and `BackendTaskClient` sends `fetch(<url>/v1/spaces/<space><path>)` with `Authorization: Bearer <worker token>`, `x-clowdy-backend-protocol`, and the execution headers `x-clowdy-chat`, `x-clowdy-run`, `x-clowdy-chat-owner`. 15 s timeout, 8 MB response cap, `redirect: 'error'`. Failures become `CommandError('unavailable')`; a timeout may follow a committed write.
- One daemon can hold several memberships (local backend plus Cloud plus a self-hosted one) and each project links to exactly one. There is no "all backends" call: a run talks to the backend its project is linked to. A daemon with no membership at all is an unlinked project: `runs/tools.ts` `allTools` falls back to `orchestratorTaskTools` (the legacy local task tools). That path still exists for a bare run or when the local backend is unavailable.
- Settings for a run follow the same link: `apps/daemon/src/backend/worker/settings.ts` `settingsForProject` calls `GET /v1/spaces/:space/settings/resolved` on every call, caches branch prefix and archive retention in process maps, falls back to the cache on failure ("Failure never falls back to local app_settings").
- A remote execution machine (SSH or paired) runs its own daemon with its own `backend-worker.sqlite`; its links come from `POST /v1/machines/:id/spaces/:space/ensure` (`apps/daemon/src/backend/worker/spaceEnsure.ts`). The chat transcript stays in that daemon's `clowdy.db`; the backend keeps only `machine_chats` metadata.

## Desktop side

- Main owns the list of connections and every client credential (`packages/app/src/bridge/backends.ts`, `BackendsBridge`; implementation `apps/desktop/src/main/backends/service.ts` `BackendService`). The renderer never sees a credential: `backends.request(connectionId, method, '/v1/...')` in `backendsStore.ts` forwards through main, which adds the bearer. The web app (`apps/web`, "cloudOnly") does the same through `features/backends/webBackends.ts` with a session.
- Several connections are live at once (README: "all at once"), but only one remote is the *active* one. Account model is per backend: "Each backend keeps its own accounts" (README, hosted-backend paragraph). The local backend's user and the Cloud user are different `BackendUser` ids.

## Tasks as the precedent for a shared store

Tasks of a Space live only on its backend (`apps/daemon/src/backend/tasks.ts`, `taskSchema.ts`). Agents use `clowdy task` which is `apps/daemon/src/runs/backend-task-tools.ts` over `BackendTaskClient`; the daemon refuses its local `task.*` commands for a linked project, "so there is one writable store". The renderer reads the same routes through `packages/app/src/features/backends/taskSource.ts` (`BackendTaskSource`). Realtime is polling: `GET /v1/spaces/:space/revision` every `POLL_INTERVAL_MS` while the window is visible; "The backend has no push stream" (comment in `taskSource.ts`). Every task write goes through `TaskService.write` and bumps `task_spaces.revision` (`tasks.ts`, around line 275).

## Consequences for memory

1. Space memory belongs in the backend of the Space, next to tasks, and is reached exactly like tasks. "Local-only Space keeps memory locally" is automatically true: its backend is the local one. No second storage path is needed.
2. A Space moved by Sync leaves the local backend; its memory must be copied by `migrateSpaceToBackend`, and the old copy left or cleaned like old tasks.
3. A run of an unlinked project has no backend. Decide whether memory is simply off there.
4. Schema changes mean three places: `sqlite.ts` (migration plus bump of `SCHEMA_VERSION`, backup of the old version before upgrade per README), `postgres/schema.ts` and `postgres/sqliteSchema.ts` (catalog snapshot the Postgres import test compares), and the README. Tables are created with plain `CREATE TABLE IF NOT EXISTS` strings inside the schema modules (`taskSchema.ts`).
