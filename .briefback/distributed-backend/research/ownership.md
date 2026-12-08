# Current data model and cross-boundary coupling

## Where data lives

`apps/daemon/src/daemon.ts:startDaemon` opens <dataDir>/clowdy.db. `db/connection.ts:openDatabase` uses Bun SQLite with WAL, foreign keys, transactional schema migrations and pre-upgrade database backups. Schema `db/migrations.ts` includes projects, folders, tasks/statuses/dependencies/labels/comments, chat and run task links, chats, runs, stream_items, artifacts, attachments/tool images, events, commands, mailbox, engine pauses, workspaces, task locations, app settings, workflow runs/calls/logs, thread notices and delegation snapshots.

The task board is not just a UI list. Task IDs, statuses, graph edges and unique numbers are issued against that database. `domain/tasks.ts:requireStartableTask` checks active runs locally and refuses an already assigned task unless a force option is given. The invariant has no cross-machine enforcement today. Task archive and run cancellation are coupled (`commands/task.ts`). Task key lookup is scoped to a project; generated ULID-like IDs in `ids.ts:newId` are highly suitable as import identifiers but project/task-prefix and number collisions still need a migration rule. `Actor` in `packages/protocol/src/domain.ts` permits a generic user, run ID or provider, not an identified member of an organization.

`domain/snapshots.ts:rootSnapshot/projectSnapshot` reads project summaries, chats, tasks, statuses, labels, run links and cursor in one transaction. `Store.tx` synchronously writes domain rows and emits event rows in the same SQLite transaction, supports nested transactions and schedules local delivery/process launch after commit. `Store.emit` compacts certain prior keyed events, so this is a UI-reconstruction log, not a guaranteed immutable cross-machine journal. Do not treat its cursor as a global replay sequence. Durable outbox/inbox and new stable message IDs are needed.

Chat history here means rendered transcript, stored stream items with sequence and provider references and persisted chat/run metadata. It differs from the provider's native conversation state, installed CLIs, credentials, tools, local filesystem and ACP process. `db/runs.ts` records provider sessionId, cwd, next_prompt, PID/PGID/process time and related recovery fields. Moving transcript bytes does not move an interactive session, tool approvals or provider rewind capability. Provider-native session data may live in that provider's own local directories. Image attachments and terminal logs have host-local bytes, and the database is not a complete filesystem backup. Server README's backup command is a consistent database copy, not blanket workspace or provider backup.

## Hidden couplings when extracting tasks

- `commands/task.ts:task.start` validates a task/project and installed agent, creates a chat and run, links the task, records the first user stream item, launches driver. This is a single-daemon write path. It cannot atomically start work across separately owned databases without a new acceptance protocol.
- `runs/task-tools.ts` directly imports task DB/domain functions, including statuses, labels, comments, task reference resolution, archive and assignment. The agent's MCP/CLI task actions must target the same backend as the human; simply modifying the task panel creates two authorities. Lookup, task creation, comment, dependency and archive operations need a task service boundary. Local task tool and UI command paths should use that boundary. 
- `domain/taskLocations.ts` validates a location's chat belongs to the task's project and absolute path is valid on the local OS. A location needs a worker/machine namespace and execution identity, plus separate portable PR URL or artifact reference. Server must not interpret Windows paths using Linux path rules. `domain/taskReferences.ts` already models references as logical folder ID + normalized relative path, a useful seam; the existing folder IDs and workspace resolution are nevertheless local.
- `domain/snapshots.ts:taskDetail` reads local chat IDs, run IDs and artifact links. A shared task needs these as externally addressable references or central metadata; a foreign key to an unavailable worker's live database is impossible.
- `daemon.ts` wires ChatQueue, ThreadNotices, Autopilot, ChatCompletions, WorkflowService and RunDriver together. A stopped child wakes its parent and autopilot sees task status. Central task errors must be reported honestly (for example, offline status not completed) and avoid indefinite self-restart loops.
- `db/appSettings.ts` persists source-control attribution, delegation settings and browser preferences in the daemon. The single daemon is authority for clients of that daemon, not for other machines. Settings need different scopes, not blind synchronization.
- `packages/protocol/src/domain.ts` exposes a project with physical folders and workspaces. A logical team project must not carry another developer's absolute root paths or require matching Git origins.

## Suggested scope table

| Category | Backend | Worker or desktop |
|---|---|---|
| Organization, member, project, roles, task numbering and board | Canonical | Cached projections only |
| Task details, statuses, dependencies, labels, comments, external refs, portable docs | Canonical | Agent reads/writes through scoped client |
| Project folder definitions | Logical ID, optional repository reference, display name | Actual path, checkout, credentials, local overrides |
| Chat/run identity, task links, routing, activity | Canonical shared index; privacy policy | Local execution record and durable status producer |
| Renderable history | Optional shareable projection, eventual consistency | Native transcript and resumable provider references |
| Provider session, queue, process, rate limits, model/provider discovery | Advertised capabilities and status, not secrets or process control by DB | Authoritative local runtime |
| Git worktrees, file search/watch, terminals, shell, previews, browser control | Route by worker, only authorized access | Local filesystem/processes; desktop-native UI/browser when applicable |
| Settings | Member defaults, team defaults/policies, shared project settings | Worker capacity, OS-local paths and credentials; desktop theme/geometry/drafts |
| Attachments and artifacts | Metadata; optional explicitly shared object storage | Private local data until shared |
| Audit and task conflicts | Canonical identity and revisions | Local logs/recovery retained |

The backend could eventually hold the shared product transcript while the worker keeps cached transcript plus private provider references. It must not silently upload secrets, full repositories, all terminal output, private chats or provider tokens.
