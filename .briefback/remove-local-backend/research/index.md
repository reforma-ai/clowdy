# Remove Local Backend & Add Offline Cache/Outbox — Research Index

**Question and scope:** Analyze and execute removing the embedded local collaboration backend (`CLOWDY_BACKEND_LOCAL=1`, Electron local backend launcher, reverse SSH `-R` relay, dual-backend UI/store branching, Space/memory migration, and the daemon's duplicate unlinked SQLite task engine) while keeping direct SSH machine tunnels, adding a fullscreen browser-auth login gate on Desktop, auto-ensuring the Personal Space, and adding a persistent read cache + optimistic outbox for unstable/unreachable Cloud connections—preparing the codebase cleanly for migrating the Cloud backend to NestJS.

**Feature task:** `CLO-898` (Stages: `CLO-899`, `CLO-900`, `CLO-901`, `CLO-902`, `CLO-903`)

## Summary

Today Clowdy maintains three state layers for workspaces and tasks:
1. **Execution daemon** (`apps/daemon`): owns local workspaces, git worktrees, chats, runs, streams, terminals, file access, MCPs, skills, plus a legacy unlinked SQLite task engine (`orchestratorTaskTools` / `apps/daemon/src/domain/tasks.ts`) used by ~38 daemon tests.
2. **Embedded local collaboration backend** (`CLOWDY_BACKEND_LOCAL=1` via `apps/desktop/src/main/backends/localBackend.ts`): a separate detached Bun process running `backend.js` against `backend.sqlite`, auto-paired with the local daemon and SSH daemons (via `-R` reverse tunnel).
3. **Cloud / remote collaboration backend** (`apps/daemon/src/backend/`): hosted SQLite/Postgres backend storing Organizations, Spaces, canonical tasks, comments, labels, attachments, AI members, scoped settings, agent memory, and machine pairings.

Removing the embedded local backend eliminates `localBackend.ts`, `backend.js` desktop bundling, `CLOWDY_BACKEND_LOCAL=1`, `network.json`, reverse SSH `-R` port forwarding, `LOCAL_BACKEND_CONNECTION_ID` branching across `RootStore`/`BackendService`/`BackendsPage`/`SpaceBackendSection`, and the multi-step `migrateSpaceToBackend` / `#moveLocalNotes` pipelines. Direct SSH machine connections (`RemoteService` + `WorkspaceConnection.resolveDirect`) remain intact because SSH daemons already enroll into the signed-in Cloud/remote backend (`enrollSshDaemon`) and route workspace traffic over the direct `-L` SSH tunnel whenever available.

## Topic Pages

- [Local Backend & Desktop Auth](file:///Users/bionic/Clowdy/workspaces/clowdy/5Y83GH13/clowdy/.briefback/remove-local-backend/research/desktop-and-auth.md)
- [Daemon Tasks, Worker Cache & Outbox](file:///Users/bionic/Clowdy/workspaces/clowdy/5Y83GH13/clowdy/.briefback/remove-local-backend/research/daemon-and-cache.md)

## Key Files & Modules

- `apps/desktop/src/main/backends/localBackend.ts` — embedded local backend launcher, probe, and pairing (to remove).
- `apps/desktop/src/main/backends/service.ts` — `BackendService` managing connections, sign-in, SSH enrollment, and `WorkspaceConnection` routing.
- `apps/desktop/src/main/remote/connection.ts` & `apps/desktop/src/main/remote/service.ts` — SSH `-L`/`-R` tunnels and `RemoteService`.
- `apps/daemon/scripts/bundle.ts` — bundles `backend.js` alongside `main.js` (remove `backend.js` from desktop bundle).
- `apps/daemon/src/backend/main.ts`, `server.ts`, `machines.ts`, `publicAuthConfig.ts`, `network.ts` — hosted backend server (remove `local` mode flags while keeping standalone/hosted server intact until NestJS).
- `apps/daemon/src/backend/worker/store.ts`, `memory.ts`, `settings.ts`, `client.ts` — `backend-worker.sqlite`, in-memory `lastGood` memory/settings caches, and `BackendTaskClient`.
- `apps/daemon/src/runs/tools.ts`, `runs/backend-task-tools.ts`, `runs/task-tools.ts`, `commands/task.ts`, `domain/tasks.ts` — dual task tools & daemon task engine.
- `packages/app/src/stores/RootStore.ts`, `packages/app/src/features/backends/taskSource.ts`, `sharedSpaceDirectory.ts`, `backendActions.ts`, `packages/app/src/features/memory/memoryDelivery.ts` — frontend space directory, task sync, and migration flows.
- `apps/web/src/AuthCard.tsx`, `AuthPresentation.tsx`, `packages/components` (`AuthPresentation`), `packages/styles` (`auth-layout`) — existing split-screen auth shell and terracotta mosaic pattern.

## Verification

- Protocol & backend tests: `bun test` in `apps/daemon` (`apps/daemon/test/backend-*.test.ts` and full daemon suite).
- Desktop main/preload & App renderer tests: `bun run test`, `bun run typecheck`, `bun run lint` in `apps/desktop` and `packages/app`.
- Root monorepo build/check: `bunx turbo run build lint typecheck test --affected --concurrency=1`.

## Assumptions & Coverage Limits

- `apps/daemon/src/backend/` must continue running as the hosted/Linux backend server until the separate NestJS backend migration begins.
- Chat histories, runs, and worktrees remain stored per-machine in `clowdy.db` (the collaboration backend stores only lightweight `machine_chats` metadata).
- Existing users' local-backend SQLite data does not need an automated migration wizard (settled by user).
