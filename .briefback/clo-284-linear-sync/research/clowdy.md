# Clowdy task ownership and mapping

Snapshot: 2026-11-28, source revision `cf5c9466837683199efe4debc862dfe2e98d6f4d`.

## Current path

`packages/protocol/src/domain.ts` defines `Task`, `TaskExternalRef`, task categories and the explicit internal-source-of-truth assumption. A task has a local ID and per-space number/key, title, description, status, parent and dependencies, actor, local timestamps and optional external `{provider, externalId, url}`. There is no task label field, external organization identifier, remote revision or sync status in that interface. The external reference alone cannot uniquely scope a connection or ensure one local row per remote issue.

`apps/daemon/src/commands/task.ts` sends person-created task commands directly to domain functions. `apps/daemon/src/runs/task-tools.ts` also calls `createTask` and `updateTask` for agents: covering the UI alone would leave another write path. `apps/daemon/src/domain/tasks.ts` creates local IDs and numbers, validates local status and graph relationships, writes within `store.tx`, and emits `task.upserted`. `updateTask` changes local fields and timestamps; its patch does not send anything to a provider. `apps/daemon/src/db/tasks.ts` stores external reference as JSON and upserts by local ID, not remote identity. The original schema in `apps/daemon/src/db/migrations.ts` uniquely constrains only `(project_id, number)`; no external-reference uniqueness index appears in the migrations searched. `packages/protocol/src/events.ts` and `apps/daemon/src/http/routes.ts` provide local snapshot/event delivery, not remote synchronization.

## Consequences for a cache

- Preserve a local task ID/key for references; separately key the remote mapping by connection/workspace and immutable Linear issue UUID, storing the human identifier and URL as display data. Decide whether the same issue may be linked to more than one Clowdy space. Enforce the chosen uniqueness in storage, including concurrent import and reconnect.
- Title and description exist on both sides. The local status is a space-specific ID in one of six categories, while Linear has team workflow states. Store the exact remote state identity and explicit team mapping; category alone cannot reconstruct which state to write. Validate mapping and avoid making an ambiguous transition silently.
- Linear labels have no task field or local editing contract today. Parent, dependencies, local comments, task/run/chat links, archive timestamps and run state need an explicit local-only or mirrored decision. Clowdy dependency readiness treats done and canceled as closed, so a bad mapping can start work unexpectedly.
- `deleteTask` removes links and comments, removes dependent edges and reparents children. `archiveTask` has separate cancellation and active-run rules (`apps/daemon/src/domain/taskArchive.ts`; confirm exact implementation before changes). Do not equate a remote removal, a filtered-out issue, inaccessible issue and a local delete without product policy. A retained tombstone can preserve local history and distinguish those cases.
- Local `updatedAt` is wall-clock time set by Clowdy and cannot represent a remote version. Store remote observation metadata separately. `updateTask` refuses reopening an archived local task: reconciliation must address that condition explicitly rather than retry indefinitely.
- Agents and UI must receive the same authority, conflict and failure behavior. Direct local updates currently return success without remote acknowledgement. Local optimistic UI or queued writes would require an explicit pending/error contract and recovery.

## Ingress and secrets

`apps/daemon/src/http/server.ts` binds `127.0.0.1`, checks origin and token, and the desktop resolves its address in `apps/desktop/src/main/daemon.ts`. A Linear webhook cannot reach this listener as documented. Exposing it directly would change its security boundary. `apps/daemon/src/process/env.ts` and `apps/daemon/src/engine/acp/env.ts` show existing secret-scrubbing concerns; they are not evidence of an OAuth credential vault. Credential storage and lifecycle were not fully audited.

## Checks for later work

Test duplicate imports and concurrent reconnect; duplicate external references across spaces; status mapping for multiple states and unknown states; all UI and agent writes; local archive followed by remote reopen; deletion with task comments, dependency links, children and active runs; daemon restart during transaction; and event/snapshot convergence. No code or behavior was run for this research.
