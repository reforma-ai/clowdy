# Existing notes, documents and storage patterns worth reusing

## Closest analogues

| Existing | Where | What it gives a memory note | What does not fit |
| --- | --- | --- | --- |
| Task comments | table `task_comments (id, taskId, author JSON, body, createdAt)` and `task_comment_edits` in `apps/daemon/src/backend/taskSchema.ts`; service `TaskService.comment`, `editComment` in `tasks.ts` | Markdown body up to `MAX_TEXT` 100000, author as an actor `{ kind: 'user' }` or `{ kind: 'agent', machineId, ownerUserId, chatId, runId }`, only the author edits, author or admin deletes | Always under a task; no title or type |
| Task references | `task_references (taskId, position, folderId, path)` | Pointer to a file, not content | Points to files on machines |
| Task attachments | `task_attachments` plus files in `<backendDir>/task-attachments/<id>/<name>` | Binary payloads on disk, upload/read/delete routes | Notes are text; a second storage dir buys nothing, and Postgres import (`importSqlite.ts`) notes "payload files are verified during deployment rehearsal" so file storage costs extra migration care |
| AI members | `space_ai_members (spaceId, id, name, role, instructions TEXT, archived)` | A small per-Space text record with stable id, upsert, archive flag; `GET/POST /v1/spaces/:space/ai-members` | Admin-only writes |
| Scoped settings | `scoped_settings` (see `identity-and-personal-scope.md`) | Per-user and per-space documents, revision compare-and-set, `409 conflict` | One JSON blob per scope; whole-document replace is wrong for many notes edited by agents and users at once |
| Space folders | `space_folders` and sync from the desktop | Space-level metadata synced from client | n/a |
| Project documents | `apps/daemon/src/docs/`: listing of `.briefback`, `.clowdy/docs` etc. per project folder for `@` mentions | Files in the repo, read by agents with ordinary tools | Per checkout; not shared across machines or worktrees unless committed; not per user. This is what the briefback research notes already use, and is deliberately not the memory |

## What a memory table would inherit by following tasks

- Access: `store.spaceFor(tx, principal, spaceId)` and `assertSpaceWritable` give Space access checks for client and worker principals, honoring selected-Space membership and archived Spaces (`apps/daemon/src/backend/store.ts`, `access.ts`). Worker acts as the chat owner via `actorOf` and `x-clowdy-chat-owner`.
- Concurrency: tasks use per-row `revision` and `expectedRevision` (409 `conflict` "Task changed since revision N", `tasks.ts` ~lines 823 to 827); `UPDATE tasks SET ... revision=revision+1`. Comments are append or author-only edit. Two writers (user in the app, agent on a machine, an agent on another machine) editing the same note body would otherwise be last write wins; a per-note `revision` with compare-and-set is the existing idiom. Whole-index maintenance (`MEMORY.md`) by agents is the likely conflict hot spot: if the index is derived by the backend from the notes (name, description, type, id), agents have nothing to keep current and nothing to conflict on. Claude Code's own scheme has the agent edit the index file; this is a design point for the Grill.
- Realtime: Space `revision` counter bumped by `TaskService.write`; the app polls `GET /v1/spaces/:space/revision`. Memory has no realtime path of its own; a separate counter (or reuse of the same one, which would make every memory write refresh the task board) must be chosen.
- Provenance: author actor and timestamps (`createdAt`, `editedAt`) come with the task comment model; useful for showing "written by the agent in chat X" in the Memory page, and to let a user delete what an agent wrote.
- Size limits and validation: `text(body, label, MAX_TEXT)` helper in `tasks.ts`; HTTP body cap 256 KB (`MAX_JSON_BODY` in `server.ts`). Body, name and description limits for notes must stay under these, and the per-Space note count needs a cap (`MAX_LIST = 100` exists for lists).
- Import path: `migrateSpaceToBackend` (client side) and the backend import in `tasks.ts` (atomic import "preserving prefix, nextNumber, statuses, comments, ..."). Memory notes need to be part of both.
- Archive/retention: tasks have manual archive of closed subtrees; archived Spaces keep their data (README "Shared Space lifecycle"). Memory should follow the Space: deleted when the Space is deleted (see the cascade list in `tasks.ts` around the delete helpers) and kept when archived.
- Postgres: any new table must exist in `postgres/schema.ts` and `postgres/sqliteSchema.ts` and pass `apps/daemon/test/backend-postgres-import.test.ts`; SQL in the services is written once with `$1` placeholders and shared (see `settings.ts`).

## Not reusable

The daemon's local SQLite (`clowdy.db`) is per machine and `docs/` is per checkout. Neither survives "shared across machines". A local fallback for unlinked projects would be a second implementation.
