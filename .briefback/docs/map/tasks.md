# Tasks

**Status:** verified 2026-12-30 @ fc03143dc

The collaboration backend owns the Space's board, task details, and archive.
The execution daemon owns chat execution and talks to the backend on behalf
of a chat. Linking a task to a chat, claiming it, and declaring a checkout
location are separate operations.

## Owners

| Area | Source |
| --- | --- |
| HTTP and storage | [Task routes](../../../apps/daemon/src/backend/http/routes/tasks.ts), [BackendTasks](../../../apps/daemon/src/backend/tasks.ts), [task schema](../../../apps/daemon/src/backend/taskSchema.ts), [PostgreSQL schema](../../../apps/daemon/src/backend/postgres/schema.ts) |
| Agent tools | [Backend task tools](../../../apps/daemon/src/runs/backend-task-tools.ts), exposed through the session CLI or MCP |
| UI board and details | [BackendTaskSource](../../../packages/app/src/features/backends/taskSource.ts), [task mapping](../../../packages/app/src/features/backends/taskMapping.ts), [task timeline](../../../packages/app/src/features/tasks/taskTimeline.ts) |
| Archive and uploaded files | [Archived tasks](../../../apps/daemon/src/backend/tasks/archive.ts), [attachment storage](../../../apps/daemon/src/backend/tasks/attachments.ts), [server storage settings](../../../apps/daemon/server/README.md#task-attachment-storage) |

## Data boundaries

- Outputs use the ordered `TaskReference` union in the
  [protocol](../../../packages/protocol/src/domain.ts). A file or folder
  stores a Space folder ID and a relative path. A link stores an HTTP(S) URL
  and an optional title. Existing file references may omit the kind.
  Uploads and checkout locations have their own records and lifecycle.
- The [timeline builder](../../../packages/app/src/features/tasks/taskTimeline.ts)
  combines task events, run lifecycle entries, and comments in time order. It
  synthesizes a creation event for earlier tasks that lack a durable one.
- The client's [cache](../../../packages/app/src/features/backends/backendCache.ts)
  and [outbox](../../../packages/app/src/features/backends/backendOutbox.ts) serve
  the signed-in UI. Agent requests use the execution daemon's separate
  [worker cache and optimistic mutations](../../../apps/daemon/src/backend/worker/cache.ts).
  Both paths reconcile with the backend. Attachment uploads require a connection.
- Older execution-daemon databases can contain legacy task tables. Changes to
  current task persistence belong in the collaboration backend. Check SQLite,
  PostgreSQL, and the backend's import path when changing persisted task fields.

See [Work on a task with an agent](../../../docs/tasks.md) for the user flow.
